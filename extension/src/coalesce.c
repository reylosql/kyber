/*
 * Coalesced writes: a table with a loss window can also be coalesced, and its writes are then held
 * and written once per window, the newest row for each key of its primary key.
 *
 *   kyber.loss_window(regclass, interval, coalesced => true)
 *
 * The executor hook here takes a coalesced table's INSERT or DELETE before it writes anything: an
 * INSERT's rows, as its plan builds them, and the key a DELETE names, go into the transaction's
 * memory, and the statement reports them as its rows. A transaction that holds such writes writes
 * nothing else. At its commit they join its database's queue in shared memory, and the database's
 * sweeper (sweep.c) writes them, those to each owner's tables once the oldest of them has waited its
 * table's window: each key's newest row as an upsert, or a delete by the key, as the role that wrote it
 * under the settings it had, in one transaction for the owner that waits for its flush, or in more where
 * they take longer than its turn. Live queries read each commit as they read any other. A write its
 * table cannot take yet, as one another session's lock holds, waits, and holds up no other key's.
 *
 * A foreign key's action, COPY and TRUNCATE write a coalesced table at once, as any other table.
 */
#include "postgres.h"

#include "access/detoast.h"
#include "access/genam.h"
#include "access/htup_details.h"
#include "access/parallel.h"
#include "access/table.h"
#include "access/xact.h"
#include "catalog/pg_database.h"
#include "catalog/pg_index.h"
#include "catalog/pg_operator.h"
#include "catalog/namespace.h"
#include "common/hashfn.h"
#include "executor/executor.h"
#include "executor/spi.h"
#include "fmgr.h"
#include "miscadmin.h"
#include "nodes/nodeFuncs.h"
#include "optimizer/clauses.h"
#include "optimizer/optimizer.h"
#include "optimizer/planner.h"
#include "parser/parse_coerce.h"
#include "parser/parsetree.h"
#include "storage/ipc.h"
#include "storage/latch.h"
#include "storage/lmgr.h"
#include "storage/lwlock.h"
#include "storage/proc.h"
#include "storage/shmem.h"
#include "storage/spin.h"
#include "tcop/utility.h"
#include "utils/acl.h"
#include "utils/builtins.h"
#include "utils/dsa.h"
#include "utils/guc.h"
#include "utils/guc_tables.h"
#include "utils/hsearch.h"
#include "utils/lsyscache.h"
#include "utils/memutils.h"
#include "utils/rel.h"
#include "utils/snapmgr.h"
#include "utils/syscache.h"
#include "utils/timestamp.h"
#include "utils/typcache.h"

#include "kyber.h"

/* How many committed transactions of coalesced writes may wait for their window across the server. */
#define COALESCE_UNITS 8192
/*
 * How long a write its table could not take waits before it is tried again: from RETRY_MS, twice as long
 * after each of DOUBLING_TRIES, and then RETRY_MAX_MS. One a foreign key refuses is tried KEY_TRIES
 * times more, as the row it needs may be one that waits too.
 */
#define RETRY_MS 100
#define RETRY_MAX_MS 60000
#define DOUBLING_TRIES 9
#define KEY_TRIES 4
/* How long one waits for another session's lock. */
#define APPLY_LOCK_MS 10
/* For how long the sweeper writes into one subtransaction, which a write that fails takes back. */
#define SLICE_MS 100
/* The most writes an owner's turn reads: more than one writes, most often, and few enough to read in little of it. */
#define READ_MAX 20000

/* The databases and roles that may have coalesced writes waiting at once, each counted for what it holds (tenant_has_room). */
#define COALESCE_TENANTS 1024

/* One committed transaction's writes, waiting in its database's queue. */
typedef struct CoalesceUnit
{
	int			next;			/* the next in its queue, or on the free list; -1 for none */
	Oid			role;			/* the role that wrote it, with dboid its tenant's */
	dsa_pointer data;			/* its records, as the transaction held them */
	Size		bytes;			/* counted against kyber.coalesce_memory */
	TimestampTz due;			/* its commit plus the shortest window it wrote */
	Oid			dboid;
	Size		tenant_bytes;	/* counted against its tenant, from when the unit was taken */
} CoalesceUnit;

/* A database and role with units taken: how many, and their bytes. */
typedef struct CoalesceTenant
{
	Oid			dboid;
	Oid			role;
	int			units;
	Size		bytes;
} CoalesceTenant;

/* A database's queue: its units in the order they committed. */
typedef struct CoalesceQueue
{
	Oid			dboid;			/* InvalidOid: free */
	int			head;
	int			tail;
	int			reserved;		/* units taken at pre-commit, not yet queued or given back */
	TimestampTz due;			/* the earliest any queued unit is due; 0 for none */
	Latch	   *ticker;			/* its sweeper's, while one runs */
} CoalesceQueue;

typedef struct KyberCoalesce
{
	slock_t		mutex;			/* the queues, the units' links and the free list */
	LWLock		area_lock;
	int			tranche;
	bool		area_ready;
	dsa_handle	area_handle;
	int			free;
	pg_atomic_uint64 bytes;
	pg_atomic_uint64 applied;
	pg_atomic_uint64 dropped;
	CoalesceUnit units[COALESCE_UNITS];
	int			ntenants;
	CoalesceTenant tenants[COALESCE_TENANTS];	/* the first ntenants, under the mutex */
	CoalesceQueue queues[FLEXIBLE_ARRAY_MEMBER];	/* kyber.max_databases of them */
} KyberCoalesce;

#define KYBER_COALESCE_SIZE() add_size(offsetof(KyberCoalesce, queues), mul_size(kyber_max_databases, sizeof(CoalesceQueue)))

static KyberCoalesce *co = NULL;
static dsa_area *area = NULL;

static int	kyber_coalesce_memory = 64;

/* Set by the sweeper, whose own writes to a coalesced table, its upserts and expiry's deletes, are written at once. */
bool		kyber_in_sweeper = false;

/*
 * A record of what a transaction holds, followed by its data: for a write, the row as a
 * MinimalTuple (for a delete, the key's columns and nulls); for settings, names and values, each
 * ending in a zero byte. Records are MAXALIGNed, and a write names the settings it was made under by
 * their record's place from the start, so a unit's copy of them reads the same.
 */
typedef struct HeldRecord
{
	uint32		len;			/* the whole record's */
	uint8		kind;
	uint16		tries;			/* how many times the sweeper tried it and kept it */
	Oid			relid;
	Oid			userid;
	uint32		shape;			/* of the table as the row was written (table_shape); a settings record's length */
	uint32		settings;
} HeldRecord;

#define HELD_HEADER MAXALIGN(sizeof(HeldRecord))
#define HELD_UPSERT 1
#define HELD_DELETE 2
#define HELD_SETTINGS 3
#define HELD_DONE 4				/* a write the sweeper has written, dropped or seen replaced */

/* This transaction's records, in TopTransactionContext, and what reading them needs. */
static StringInfo held = NULL;
static int	held_count = 0;		/* writes among them */
static Oid	held_first = InvalidOid;	/* the first table written, for an error */
static int64 held_window = 0;	/* the shortest window among the tables written */
static uint64 held_cuts = 0;	/* how many times a rolled-back subtransaction took records back */
static int	last_settings = -1;

/* Where each subtransaction's records start: a rolled-back one takes back every record from its own start. */
typedef struct HeldMark
{
	SubTransactionId subid;
	int			offset;
	int			count;
} HeldMark;

static HeldMark *marks = NULL;
static int	nmarks = 0;
static int	marks_cap = 0;

/*
 * What else the transaction wrote, one for each subtransaction that did: a rolled-back one takes its
 * own back, and a committed one passes it to its parent. In TopTransactionContext.
 */
typedef struct OtherWrite
{
	SubTransactionId subid;
	Oid			relid;			/* the table written, or whose rows were locked; none for a utility statement */
	const char *what;			/* "wrote", "locked rows of", or the utility statement's command */
} OtherWrite;

static OtherWrite *others = NULL;
static int	nothers = 0;
static int	others_cap = 0;

/* Taken at pre-commit, queued at commit. */
static int	pending_unit = -1;
static int	pending_queue = -1;

/* A statement whose writes are held: found by the ModifyTable it took. */
typedef struct CoalesceStmt
{
	struct CoalesceStmt *next;
	PlanState  *ps;
	Relation	rel;
	Oid			userid;
	uint32		shape;
	int64		window;
	bool		is_delete;
	bool		done;
	int			nkeys;
	AttrNumber *keyatts;
	Oid		   *opfamilies;
	Oid		   *opcintypes;
	Oid			pkindex;
	List	  **keyexprs;		/* a DELETE's key: for each column of the primary key, the values it is equal to */
	FmgrInfo   *keyeq;			/* each key column's equality, to hold two values of one column against each other */
	Oid		   *keycoll;
	int			settings;
	uint64		settings_cuts;
	MemoryContext rowcxt;
	Datum	   *values;
	bool	   *isnull;
} CoalesceStmt;

static CoalesceStmt *stmts = NULL;

static ExecutorStart_hook_type prev_ExecutorStart = NULL;
static planner_hook_type prev_planner = NULL;
static ProcessUtility_hook_type prev_process_utility = NULL;
#if PG_VERSION_NUM >= 150000
static shmem_request_hook_type prev_shmem_request = NULL;
#endif
static shmem_startup_hook_type prev_shmem_startup = NULL;

/* ---------- shared memory */

#if PG_VERSION_NUM >= 150000
static void
coalesce_shmem_request(void)
{
	if (prev_shmem_request)
		prev_shmem_request();
	RequestAddinShmemSpace(MAXALIGN(KYBER_COALESCE_SIZE()));
}
#endif

static void
coalesce_shmem_startup(void)
{
	bool		found;
	int			i;

	if (prev_shmem_startup)
		prev_shmem_startup();
	LWLockAcquire(AddinShmemInitLock, LW_EXCLUSIVE);
	co = ShmemInitStruct("kyber coalesced writes", KYBER_COALESCE_SIZE(), &found);
	if (!found)
	{
		memset(co, 0, KYBER_COALESCE_SIZE());
		SpinLockInit(&co->mutex);
#if PG_VERSION_NUM >= 190000
		co->tranche = LWLockNewTrancheId("kyber coalesce");
#else
		co->tranche = LWLockNewTrancheId();
#endif
		LWLockInitialize(&co->area_lock, co->tranche);
		pg_atomic_init_u64(&co->bytes, 0);
		pg_atomic_init_u64(&co->applied, 0);
		pg_atomic_init_u64(&co->dropped, 0);
		for (i = 0; i < COALESCE_UNITS; i++)
		{
			co->units[i].next = i + 1 < COALESCE_UNITS ? i + 1 : -1;
			co->units[i].data = InvalidDsaPointer;
		}
		co->free = 0;
		for (i = 0; i < kyber_max_databases; i++)
		{
			co->queues[i].head = -1;
			co->queues[i].tail = -1;
		}
	}
#if PG_VERSION_NUM < 190000
	LWLockRegisterTranche(co->tranche, "kyber coalesce");
#endif
	LWLockRelease(AddinShmemInitLock);
}

static Size
memory_limit(void)
{
	return (Size) kyber_coalesce_memory * 1024 * 1024;
}

/* The area that holds queued units, made by the first process that needs it and kept for the server's life; each process maps it once. */
static void
attach_area(void)
{
	MemoryContext old;

	if (area != NULL)
		return;
	old = MemoryContextSwitchTo(TopMemoryContext);
	LWLockAcquire(&co->area_lock, LW_EXCLUSIVE);
	if (co->area_ready)
		area = dsa_attach(co->area_handle);
	else
	{
		area = dsa_create(co->tranche);
		dsa_pin(area);
		co->area_handle = dsa_get_handle(area);
		co->area_ready = true;
	}
	dsa_pin_mapping(area);
	LWLockRelease(&co->area_lock);
	MemoryContextSwitchTo(old);
}

/* Memory from the area, or invalid (kyber_area_allocate). */
static dsa_pointer
try_allocate(Size size)
{
	static Size limit = 0;

	/* Twice the budget, as kyber.delivery_memory's area: its segments grow by doubling. */
	if (limit != memory_limit() * 2)
	{
		limit = memory_limit() * 2;
		dsa_set_size_limit(area, limit);
	}
	return kyber_area_allocate(area, size, "the shared memory of coalesced writes");
}

/* A database's queue, or -1. Under the mutex. */
static int
find_queue(Oid dboid, bool claim)
{
	int			i;

	for (i = 0; i < kyber_max_databases; i++)
		if (co->queues[i].dboid == dboid)
			return i;
	if (!claim)
		return -1;
	for (i = 0; i < kyber_max_databases; i++)
		if (co->queues[i].dboid == InvalidOid)
		{
			CoalesceQueue *q = &co->queues[i];

			q->dboid = dboid;
			q->head = -1;
			q->tail = -1;
			q->reserved = 0;
			q->due = 0;
			q->ticker = NULL;
			return i;
		}
	return -1;
}

/* A database and role's count, or NULL: claimed, it is made where there is room. Under the mutex. */
static CoalesceTenant *
find_tenant(Oid dboid, Oid role, bool claim)
{
	int			i;
	CoalesceTenant *t;

	for (i = 0; i < co->ntenants; i++)
		if (co->tenants[i].dboid == dboid && co->tenants[i].role == role)
			return &co->tenants[i];
	if (!claim || co->ntenants == COALESCE_TENANTS)
		return NULL;
	t = &co->tenants[co->ntenants++];
	t->dboid = dboid;
	t->role = role;
	t->units = 0;
	t->bytes = 0;
	return t;
}

/* Lets a count go once it holds nothing; the last takes its place. Under the mutex. */
static void
release_tenant(CoalesceTenant *t)
{
	if (t->units > 0)
		return;
	*t = co->tenants[--co->ntenants];
}

/*
 * Whether a database and role may take another unit, of `bytes`. Each unit waits up to its window, and
 * none can be written early or taken back once its transaction has committed: so no database and role
 * holds more than three quarters of the units or of kyber.coalesce_memory, nor more than half while
 * another's are taken too, and one's writes leave room for every other's, which would otherwise fail
 * across the server until its windows passed. One transaction's are held to the same memory: the first
 * of a role that held none could else take all of it. Under the mutex.
 */
static bool
tenant_has_room(CoalesceTenant *t, Size bytes)
{
	bool		others = co->ntenants > 1;
	int			units = others ? COALESCE_UNITS / 2 : COALESCE_UNITS / 4 * 3;
	Size		limit = others ? memory_limit() / 2 : memory_limit() / 4 * 3;

	return t->units < units && t->bytes + bytes <= limit;
}

/* What units being let go counted against one tenant. */
typedef struct TenantCount
{
	Oid			dboid;
	Oid			role;
	int			units;
	Size		bytes;
} TenantCount;

/* Takes back what units counted against their tenants. Under the mutex. */
static void
uncount_tenants(TenantCount *counts, int n)
{
	int			i;

	for (i = 0; i < n; i++)
	{
		CoalesceTenant *t = find_tenant(counts[i].dboid, counts[i].role, false);

		if (t == NULL)
			continue;
		t->units -= counts[i].units;
		t->bytes -= Min(t->bytes, counts[i].bytes);
		release_tenant(t);
	}
}

/* Lets a queue go once nothing is in it, on its way to it, or reading it. Under the mutex. */
static void
release_queue(CoalesceQueue *q)
{
	if (q->head < 0 && q->reserved == 0 && q->ticker == NULL)
	{
		q->dboid = InvalidOid;
		q->due = 0;
	}
}

/* ---------- what a transaction holds */

static void
note_subtransaction(void)
{
	SubTransactionId sub = GetCurrentSubTransactionId();

	if (nmarks > 0 && marks[nmarks - 1].subid == sub)
		return;
	if (nmarks == marks_cap)
	{
		marks_cap = Max(8, marks_cap * 2);
		marks = marks ? repalloc(marks, sizeof(HeldMark) * marks_cap) : MemoryContextAlloc(TopTransactionContext, sizeof(HeldMark) * marks_cap);
	}
	marks[nmarks].subid = sub;
	marks[nmarks].offset = held->len;
	marks[nmarks].count = held_count;
	nmarks++;
}

static int
append_record(uint8 kind, Oid relid, Oid userid, uint32 shape, int settings, const void *data, uint32 datalen)
{
	uint32		len = MAXALIGN(HELD_HEADER + datalen);
	int			offset = held->len;
	HeldRecord *r;

	/* Refused as it passes what every transaction's together may take, not grown to Postgres's limit first. */
	if ((Size) held->len + len > memory_limit())
		ereport(ERROR,
				(errcode(ERRCODE_CONFIGURATION_LIMIT_EXCEEDED),
				 errmsg("kyber has no room for this transaction's coalesced writes"),
				 errdetail("Coalesced writes waiting for their window may take kyber.coalesce_memory (%d MB) across the server, and this transaction's alone pass it.", kyber_coalesce_memory),
				 errhint("Raise kyber.coalesce_memory, or write these rows in smaller transactions.")));
	enlargeStringInfo(held, len);
	r = (HeldRecord *) (held->data + offset);
	memset(held->data + offset, 0, len);
	r->len = len;
	r->kind = kind;
	r->relid = relid;
	r->userid = userid;
	r->shape = shape;
	r->settings = settings;
	memcpy(held->data + offset + HELD_HEADER, data, datalen);
	held->len += len;
	held->data[held->len] = '\0';
	return offset;
}

/* A custom setting and its value, as a write is applied under it. */
typedef struct CustomSetting
{
	const char *name;
	const char *value;
} CustomSetting;

static int
custom_setting_cmp(const void *a, const void *b)
{
	return strcmp(((const CustomSetting *) a)->name, ((const CustomSetting *) b)->name);
}

/*
 * The custom settings that have a value: the placeholders Postgres keeps for names no extension
 * defines, such as request.jwt.claims, that are not at their default. A parallel worker gets the
 * same from its leader. One at its default, which no one has set in its scope, reads as the empty
 * string in the writer's session and is not there in the sweeper's.
 */
static int
sorted_custom_settings(CustomSetting **out)
{
	CustomSetting *found;
	int			n;
	int			count = 0;
	int			i;
#if PG_VERSION_NUM >= 160000
	struct config_generic **vars = get_guc_variables(&n);
#else
	struct config_generic **vars = get_guc_variables();

	n = GetNumConfigOptions();
#endif
	found = palloc(sizeof(CustomSetting) * Max(n, 1));
	for (i = 0; i < n; i++)
		if ((vars[i]->flags & GUC_CUSTOM_PLACEHOLDER) && vars[i]->source != PGC_S_DEFAULT)
		{
			found[count].name = vars[i]->name;
			found[count].value = GetConfigOption(vars[i]->name, true, false);
			count++;
		}
#if PG_VERSION_NUM >= 160000
	pfree(vars);
#endif
	*out = found;
	return count;
}

#if PG_VERSION_NUM >= 160000
/*
 * From 16, listing every setting sorts all of them, which took 27 us a write on 18. Only
 * SerializeGUCState walks the list of those not at their default, writing the copy a parallel worker
 * restores, so they are read from it: a name, its value and its file, each ending in a zero byte;
 * the file's line where there is a file; then the source, context and role. That layout is the same
 * from 15 to 19. Each name read must be a setting, and each read must end inside the copy, or the
 * sorted list is the answer.
 */
static int
custom_settings(CustomSetting **out, char **storage)
{
	Size		size = EstimateGUCStateSpace();
	char	   *copy = palloc(size);
	Size		actual;
	char	   *p;
	char	   *stop;
	CustomSetting *found = palloc(sizeof(CustomSetting) * 8);
	int			count = 0;
	int			cap = 8;

	SerializeGUCState(size, copy);
	memcpy(&actual, copy, sizeof(actual));
	if (actual > size - sizeof(actual))
		goto sorted;
	p = copy + sizeof(actual);
	stop = p + actual;
	while (p < stop)
	{
		const char *name = p;
		const char *value;
		const char *file;
		Size		len;
		struct config_generic *gconf;

		len = strnlen(p, stop - p);
		if (len == (Size) (stop - p))
			goto sorted;
		p += len + 1;
		value = p;
		len = strnlen(p, stop - p);
		if (len == (Size) (stop - p))
			goto sorted;
		p += len + 1;
		file = p;
		len = strnlen(p, stop - p);
		if (len == (Size) (stop - p))
			goto sorted;
		p += len + 1;
		if (file[0])
			p += sizeof(int);
		p += sizeof(GucSource) + sizeof(GucContext) + sizeof(Oid);
		if (p > stop)
			goto sorted;
		gconf = find_option(name, false, true, DEBUG1);
		if (gconf == NULL)
			goto sorted;
		if (!(gconf->flags & GUC_CUSTOM_PLACEHOLDER))
			continue;
		if (count == cap)
		{
			cap *= 2;
			found = repalloc(found, sizeof(CustomSetting) * cap);
		}
		found[count].name = name;
		found[count].value = value;
		count++;
	}
	*out = found;
	*storage = copy;
	return count;

sorted:
	pfree(found);
	pfree(copy);
	*storage = NULL;
	return sorted_custom_settings(out);
}
#else
/* Before 16, Postgres keeps its settings in an array, sorted once, which is cheap to walk. */
static int
custom_settings(CustomSetting **out, char **storage)
{
	*storage = NULL;
	return sorted_custom_settings(out);
}
#endif

static void
add_setting(StringInfo s, const char *name, const char *value)
{
	appendBinaryStringInfo(s, name, strlen(name) + 1);
	appendBinaryStringInfo(s, value ? value : "", strlen(value ? value : "") + 1);
}

/*
 * The settings a write is applied under, as a record: search_path, kyber.connection and every custom
 * setting, with their values now, but kybersql's own. The last record is used again where they are the same.
 * They say who wrote, with the role, so that a write stands in only for its own writer's (chain_writes):
 * kybersql leaves a token of its own in the session at every reset of a pooled connection, and as each
 * live query starts, which say nothing of who wrote and would keep the same writer's writes apart.
 */
static int
capture_settings(void)
{
	StringInfoData s;
	const char *connection = GetConfigOption("kyber.connection", true, false);
	CustomSetting *custom;
	char	   *storage;
	int			n;
	int			i;
	int			offset;

	initStringInfo(&s);
	add_setting(&s, "search_path", namespace_search_path);
	if (connection && connection[0])
		add_setting(&s, "kyber.connection", connection);
	/* In one order, so that writes under the same settings share a record and a group. */
	n = custom_settings(&custom, &storage);
	qsort(custom, n, sizeof(CustomSetting), custom_setting_cmp);
	for (i = 0; i < n; i++)
		if (strncmp(custom[i].name, "kybersql.", 9) != 0)
			add_setting(&s, custom[i].name, custom[i].value);
	pfree(custom);
	if (storage)
		pfree(storage);
	if (last_settings >= 0 && last_settings < held->len)
	{
		HeldRecord *r = (HeldRecord *) (held->data + last_settings);

		if (r->shape == (uint32) s.len && memcmp(held->data + last_settings + HELD_HEADER, s.data, s.len) == 0)
		{
			pfree(s.data);
			return last_settings;
		}
	}
	/* A settings record's shape is its length. */
	offset = append_record(HELD_SETTINGS, InvalidOid, InvalidOid, (uint32) s.len, 0, s.data, s.len);
	last_settings = offset;
	pfree(s.data);
	return offset;
}

static MinimalTuple
form_minimal(TupleDesc desc, Datum *values, bool *isnull)
{
#if PG_VERSION_NUM >= 180000
	return heap_form_minimal_tuple(desc, values, isnull, 0);
#else
	return heap_form_minimal_tuple(desc, values, isnull);
#endif
}

/* Holds a statement's write: its row, or its key among nulls. */
static void
hold(CoalesceStmt *cs, uint8 kind, MinimalTuple tuple)
{
	Oid			relid = RelationGetRelid(cs->rel);

	if (held == NULL)
	{
		MemoryContext old = MemoryContextSwitchTo(TopTransactionContext);

		held = makeStringInfo();
		MemoryContextSwitchTo(old);
	}
	note_subtransaction();
	if (cs->settings < 0 || cs->settings_cuts != held_cuts)
	{
		cs->settings = capture_settings();
		cs->settings_cuts = held_cuts;
	}
	(void) append_record(kind, relid, cs->userid, cs->shape, cs->settings, tuple, tuple->t_len);
	held_count++;
	if (!OidIsValid(held_first))
		held_first = relid;
	if (held_window == 0 || cs->window < held_window)
		held_window = cs->window;
}

static void
reset_held(void)
{
	held = NULL;
	held_count = 0;
	held_first = InvalidOid;
	held_window = 0;
	last_settings = -1;
	marks = NULL;
	nmarks = 0;
	marks_cap = 0;
	pending_unit = -1;
	pending_queue = -1;
	stmts = NULL;
	others = NULL;
	nothers = 0;
	others_cap = 0;
}

/* Notes a write of anything but a coalesced table's held rows, which a transaction holding them may not make. */
static void
note_other_write(Oid relid, const char *what)
{
	SubTransactionId sub = GetCurrentSubTransactionId();

	if (nothers > 0 && others[nothers - 1].subid == sub)
		return;
	if (nothers == others_cap)
	{
		others_cap = Max(4, others_cap * 2);
		others = others ? repalloc(others, sizeof(OtherWrite) * others_cap) : MemoryContextAlloc(TopTransactionContext, sizeof(OtherWrite) * others_cap);
	}
	others[nothers].subid = sub;
	others[nothers].relid = relid;
	others[nothers].what = what;
	nothers++;
}

/* Whether a utility statement can write: all but those that read, set, lock, or run their statements through the executor, which notes their writes itself. */
static bool
utility_writes(Node *n)
{
	switch (nodeTag(n))
	{
		case T_TransactionStmt:
		case T_VariableSetStmt:
		case T_VariableShowStmt:
		case T_PrepareStmt:
		case T_ExecuteStmt:
		case T_DeallocateStmt:
		case T_DeclareCursorStmt:
		case T_FetchStmt:
		case T_ClosePortalStmt:
		case T_ExplainStmt:
		case T_LockStmt:
		case T_ListenStmt:
		case T_UnlistenStmt:
		case T_NotifyStmt:
		case T_DiscardStmt:
		case T_CallStmt:
		case T_DoStmt:
		case T_LoadStmt:
		case T_ConstraintsSetStmt:
		case T_CheckPointStmt:
		case T_VacuumStmt:
			return false;
		case T_CopyStmt:
			return ((CopyStmt *) n)->is_from;
		default:
			return true;
	}
}

static void
coalesce_process_utility(PlannedStmt *pstmt, const char *queryString, bool readOnlyTree, ProcessUtilityContext context, ParamListInfo params, QueryEnvironment *queryEnv, DestReceiver *dest, QueryCompletion *qc)
{
	if (co != NULL && !kyber_in_sweeper && !IsParallelWorker() && utility_writes(pstmt->utilityStmt))
		note_other_write(InvalidOid, CreateCommandName(pstmt->utilityStmt));
	if (prev_process_utility)
		prev_process_utility(pstmt, queryString, readOnlyTree, context, params, queryEnv, dest, qc);
	else
		standard_ProcessUtility(pstmt, queryString, readOnlyTree, context, params, queryEnv, dest, qc);
}

/* ---------- the statement */

/* What a row's columns and a table's primary key were, so that a row is written only to the table it was read for. */
static uint32
table_shape(Relation rel, int nkeys, const AttrNumber *keyatts)
{
	TupleDesc	desc = RelationGetDescr(rel);
	uint32		h = hash_uint32((uint32) desc->natts);
	int			i;

	for (i = 0; i < desc->natts; i++)
	{
		Form_pg_attribute att = TupleDescAttr(desc, i);

		h = hash_combine(h, hash_uint32(att->attisdropped ? InvalidOid : att->atttypid));
		h = hash_combine(h, hash_uint32((uint32) att->atttypmod));
		h = hash_combine(h, hash_uint32((uint32) ((att->attgenerated << 8) | att->attidentity)));
	}
	for (i = 0; i < nkeys; i++)
		h = hash_combine(h, hash_uint32((uint32) keyatts[i]));
	return h;
}

/* The primary key's columns, each one's operator family and its input type; false for a table with none. */
static bool
primary_key(Relation rel, Oid *pkindex, int *nkeys, AttrNumber **keyatts, Oid **opfamilies, Oid **opcintypes)
{
	Relation	index;
	int			i;

	list_free(RelationGetIndexList(rel));
	*pkindex = rel->rd_pkindex;
	if (!OidIsValid(*pkindex))
		return false;
	index = index_open(*pkindex, AccessShareLock);
	*nkeys = index->rd_index->indnkeyatts;
	*keyatts = palloc(sizeof(AttrNumber) * *nkeys);
	*opfamilies = palloc(sizeof(Oid) * *nkeys);
	*opcintypes = palloc(sizeof(Oid) * *nkeys);
	for (i = 0; i < *nkeys; i++)
	{
		(*keyatts)[i] = index->rd_index->indkey.values[i];
		(*opfamilies)[i] = index->rd_opfamily[i];
		(*opcintypes)[i] = index->rd_opcintype[i];
	}
	index_close(index, AccessShareLock);
	return true;
}

static int
key_position(CoalesceStmt *cs, AttrNumber attno)
{
	int			i;

	for (i = 0; i < cs->nkeys; i++)
		if (cs->keyatts[i] == attno)
			return i;
	return -1;
}

static void
refuse_statement(const char *name, const char *msg, const char *detail, const char *hint)
{
	ereport(ERROR,
			(errcode(ERRCODE_FEATURE_NOT_SUPPORTED),
			 errmsg("\"%s\" is coalesced, so %s", name, msg),
			 detail ? errdetail("%s", detail) : 0,
			 hint ? errhint("%s", hint) : 0));
}

static void
refuse_delete(const char *name)
{
	refuse_statement(name, "a DELETE names one row by every column of its primary key",
					 "A delete is held until the table's window passes, by the key it names, so its WHERE is one equality for each column of the primary key and nothing else.",
					 "End its coalescing to delete by anything else: SELECT kyber.loss_window(<table>, <window>).");
}

/* An INSERT's rows are the plan's, column for column (ExecInitInsertProjection), and ON CONFLICT replaces the whole row of the same primary key. */
static void
check_insert(ModifyTable *node, CoalesceStmt *cs, const char *name)
{
	TupleDesc	desc = RelationGetDescr(cs->rel);
	int			ncols = 0;
	ListCell   *lc;
	ListCell   *lcol;
	Bitmapset  *set = NULL;
	int			i;

	foreach(lc, outerPlan(node)->targetlist)
		if (!((TargetEntry *) lfirst(lc))->resjunk)
			ncols++;
	if (ncols != desc->natts || ncols != list_length(outerPlan(node)->targetlist))
		elog(ERROR, "kyber: an INSERT's plan for \"%s\" does not give its columns", name);
	if (node->onConflictAction == ONCONFLICT_NONE)
		return;
	if (node->onConflictAction == ONCONFLICT_NOTHING || node->onConflictWhere != NULL || !list_member_oid(node->arbiterIndexes, cs->pkindex))
		refuse_statement(name, "an INSERT's ON CONFLICT is on its primary key, and sets every column from EXCLUDED",
						 "Its writes are held until its window passes, and the newest row for a key then replaces the row there.",
						 "INSERT … ON CONFLICT (<primary key>) DO UPDATE SET <each column> = EXCLUDED.<column>, or a plain INSERT, which does the same.");
	forboth(lc, node->onConflictSet, lcol, node->onConflictCols)
	{
		Node	   *expr = (Node *) ((TargetEntry *) lfirst(lc))->expr;
		AttrNumber	attno = (AttrNumber) lfirst_int(lcol);

		if (IsA(expr, Var) && (((Var *) expr)->varno == INNER_VAR || ((Var *) expr)->varno == node->exclRelRTI) && ((Var *) expr)->varattno == attno)
			set = bms_add_member(set, attno);
	}
	for (i = 0; i < desc->natts; i++)
	{
		Form_pg_attribute att = TupleDescAttr(desc, i);

		if (att->attisdropped || att->attgenerated || att->attidentity == ATTRIBUTE_IDENTITY_ALWAYS || key_position(cs, att->attnum) >= 0)
			continue;
		if (!bms_is_member(att->attnum, set))
			refuse_statement(name, "an INSERT's ON CONFLICT is on its primary key, and sets every column from EXCLUDED",
							 psprintf("Its writes are held until its window passes, and the newest row for a key then replaces the row there, so \"%s\" must be set to EXCLUDED.%s.",
									  NameStr(att->attname), quote_identifier(NameStr(att->attname))),
							 NULL);
	}
}

static bool
exec_param_walker(Node *node, void *context)
{
	if (node == NULL)
		return false;
	if (IsA(node, Param) && ((Param *) node)->paramkind != PARAM_EXTERN)
		return true;
	return expression_tree_walker(node, exec_param_walker, context);
}

/* Whether a condition is an equality of a key column with a value the statement fixes: its column's place in the key, or -1. */
static int
key_equality(Node *qual, Index rti, int nkeys, const AttrNumber *keyatts, const Oid *opfamilies, Node **value)
{
	OpExpr	   *op = (OpExpr *) qual;
	Node	   *left;
	Node	   *right;
	Var		   *var;
	Node	   *other;
	int			k;

	if (!IsA(qual, OpExpr) || list_length(op->args) != 2)
		return -1;
	left = linitial(op->args);
	right = lsecond(op->args);
	while (IsA(left, RelabelType))
		left = (Node *) ((RelabelType *) left)->arg;
	while (IsA(right, RelabelType))
		right = (Node *) ((RelabelType *) right)->arg;
	if (IsA(left, Var) && ((Var *) left)->varno == rti && ((Var *) left)->varlevelsup == 0)
	{
		var = (Var *) left;
		other = lsecond(op->args);
	}
	else if (IsA(right, Var) && ((Var *) right)->varno == rti && ((Var *) right)->varlevelsup == 0)
	{
		var = (Var *) right;
		other = linitial(op->args);
	}
	else
		return -1;
	for (k = 0; k < nkeys && keyatts[k] != var->varattno; k++)
		;
	if (k == nkeys || get_op_opfamily_strategy(op->opno, opfamilies[k]) != BTEqualStrategyNumber)
		return -1;
	if (contain_var_clause(other) || contain_volatile_functions(other) || contain_subplans(other) || exec_param_walker(other, NULL))
		return -1;
	*value = other;
	return k;
}

static void
flatten_and(Node *node, List **out)
{
	if (node != NULL && is_andclause(node))
	{
		ListCell   *lc;

		foreach(lc, ((BoolExpr *) node)->args)
			flatten_and(lfirst(lc), out);
	}
	else if (node != NULL)
		*out = lappend(*out, node);
}

/*
 * A DELETE of a coalesced table, as written: its WHERE is one equality for each column of the
 * primary key, against a value the statement fixes, and nothing else. Checked as it is planned,
 * before row-level security adds its policies' conditions, which the plan does not tell apart.
 */
static void
check_delete_query(Query *parse, Oid relid)
{
	Relation	rel = table_open(relid, NoLock);
	const char *name = pstrdup(RelationGetRelationName(rel));
	Oid			pkindex;
	int			nkeys;
	AttrNumber *keyatts;
	Oid		   *opfamilies;
	Oid		   *opcintypes;
	bool	   *seen;
	List	   *quals = NIL;
	ListCell   *lc;
	int			k;

	if (!primary_key(rel, &pkindex, &nkeys, &keyatts, &opfamilies, &opcintypes))
	{
		table_close(rel, NoLock);
		return;
	}
	table_close(rel, NoLock);
	if (list_length(parse->jointree->fromlist) != 1 || !IsA(linitial(parse->jointree->fromlist), RangeTblRef) ||
		((RangeTblRef *) linitial(parse->jointree->fromlist))->rtindex != parse->resultRelation)
		refuse_delete(name);
	flatten_and(parse->jointree->quals, &quals);
	seen = palloc0(sizeof(bool) * nkeys);
	foreach(lc, quals)
	{
		Node	   *value;

		k = key_equality(lfirst(lc), parse->resultRelation, nkeys, keyatts, opfamilies, &value);
		if (k < 0 || seen[k])
			refuse_delete(name);
		seen[k] = true;
	}
	for (k = 0; k < nkeys; k++)
		if (!seen[k])
			refuse_delete(name);
}

/*
 * A DELETE's key, from its plan: each column's equalities with values the statement fixes. Its WHERE
 * was checked as it was planned (check_delete_query); any other condition in the plan is a policy's,
 * which the sweeper's delete meets again as the role that wrote it.
 */
static void
check_delete(ModifyTable *node, ModifyTableState *mt, CoalesceStmt *cs, const char *name)
{
	Plan	   *sub = outerPlan(node);
	Index		rti = linitial_int(node->resultRelations);
	TupleDesc	desc = RelationGetDescr(cs->rel);
	bool		policies = cs->rel->rd_rel->relrowsecurity;
	List	   *quals;
	ListCell   *lc;
	int			i;

	quals = NIL;
	switch (nodeTag(sub))
	{
		case T_SeqScan:
			quals = sub->qual;
			break;
		case T_IndexScan:
			quals = list_concat_copy(((IndexScan *) sub)->indexqualorig, sub->qual);
			break;
		case T_BitmapHeapScan:
			quals = list_concat_copy(((BitmapHeapScan *) sub)->bitmapqualorig, sub->qual);
			break;
		default:
			refuse_delete(name);
			return;
	}
	if (((Scan *) sub)->scanrelid != rti)
		refuse_delete(name);
	cs->keyexprs = palloc0(sizeof(List *) * cs->nkeys);
	foreach(lc, quals)
	{
		Node	   *value;
		int			k = key_equality(lfirst(lc), rti, cs->nkeys, cs->keyatts, cs->opfamilies, &value);
		Oid			type;

		if (k < 0)
		{
			if (!policies)
				refuse_delete(name);
			continue;
		}
		/* The value as the column's type, which the operator's family compares it with as it is. */
		type = TupleDescAttr(desc, cs->keyatts[k] - 1)->atttypid;
		if (exprType(value) != type)
			value = coerce_to_target_type(NULL, value, exprType(value), type, -1, COERCION_IMPLICIT, COERCE_IMPLICIT_CAST, -1);
		if (value == NULL)
			refuse_statement(name, "a DELETE's key is of its columns' types",
							 psprintf("The value given for \"%s\" is not of its type, %s, and has no implicit cast to it.",
									  NameStr(TupleDescAttr(desc, cs->keyatts[k] - 1)->attname), format_type_be(type)),
							 NULL);
		cs->keyexprs[k] = lappend(cs->keyexprs[k], ExecInitExpr((Expr *) value, &mt->ps));
	}
	for (i = 0; i < cs->nkeys; i++)
		if (cs->keyexprs[i] == NIL)
			refuse_delete(name);
	cs->is_delete = true;
}

/*
 * An INSERT replaces the row of its key, as INSERT … ON CONFLICT DO UPDATE does, and the sweeper
 * writes it so: the role needs what that needs, SELECT on the key and UPDATE on every other column.
 */
static void
check_upsert_privileges(CoalesceStmt *cs, const char *name)
{
	TupleDesc	desc = RelationGetDescr(cs->rel);
	Oid			relid = RelationGetRelid(cs->rel);
	bool		select_all = pg_class_aclcheck(relid, cs->userid, ACL_SELECT) == ACLCHECK_OK;
	bool		update_all = pg_class_aclcheck(relid, cs->userid, ACL_UPDATE) == ACLCHECK_OK;
	int			i;

	if (select_all && update_all)
		return;
	for (i = 0; i < desc->natts; i++)
	{
		Form_pg_attribute att = TupleDescAttr(desc, i);
		bool		key = key_position(cs, att->attnum) >= 0;
		AclMode		mode = key ? ACL_SELECT : ACL_UPDATE;

		if (att->attisdropped || att->attgenerated || (!key && att->attidentity == ATTRIBUTE_IDENTITY_ALWAYS))
			continue;
		if ((key ? select_all : update_all) || pg_attribute_aclcheck(relid, att->attnum, cs->userid, mode) == ACLCHECK_OK)
			continue;
		ereport(ERROR,
				(errcode(ERRCODE_INSUFFICIENT_PRIVILEGE),
				 errmsg("\"%s\" is coalesced, so an INSERT on it needs %s on \"%s\"", name, key ? "SELECT" : "UPDATE", NameStr(att->attname)),
				 errdetail("Its newest row for a key replaces the row there, as INSERT … ON CONFLICT DO UPDATE does, which needs SELECT on the primary key and UPDATE on every other column.")));
	}
}

static void
forget_stmt(void *arg)
{
	CoalesceStmt **p;

	for (p = &stmts; *p != NULL; p = &(*p)->next)
		if (*p == arg)
		{
			*p = ((CoalesceStmt *) arg)->next;
			return;
		}
}

static void
hold_row(CoalesceStmt *cs, TupleTableSlot *slot)
{
	TupleDesc	desc = RelationGetDescr(cs->rel);
	MemoryContext old = MemoryContextSwitchTo(cs->rowcxt);
	MinimalTuple tuple;
	int			i;

	slot_getallattrs(slot);
	for (i = 0; i < desc->natts; i++)
	{
		cs->values[i] = slot->tts_values[i];
		cs->isnull[i] = slot->tts_isnull[i];
		/* A value stored elsewhere, which can be gone by the time the row is written, is copied in. */
		if (!cs->isnull[i] && TupleDescAttr(desc, i)->attlen == -1 &&
			VARATT_IS_EXTERNAL(DatumGetPointer(cs->values[i])) && !VARATT_IS_EXTERNAL_EXPANDED(DatumGetPointer(cs->values[i])))
			cs->values[i] = PointerGetDatum(detoast_external_attr((struct varlena *) DatumGetPointer(cs->values[i])));
	}
	tuple = form_minimal(desc, cs->values, cs->isnull);
	hold(cs, HELD_UPSERT, tuple);
	MemoryContextSwitchTo(old);
	MemoryContextReset(cs->rowcxt);
}

/* Whether two values of a key column are equal, by its operator family's equality. */
static bool
key_values_equal(CoalesceStmt *cs, int k, Datum a, Datum b)
{
	if (cs->keyeq == NULL)
	{
		cs->keyeq = MemoryContextAllocZero(GetMemoryChunkContext(cs), sizeof(FmgrInfo) * cs->nkeys);
		cs->keycoll = MemoryContextAllocZero(GetMemoryChunkContext(cs), sizeof(Oid) * cs->nkeys);
	}
	if (!OidIsValid(cs->keyeq[k].fn_oid))
	{
		Form_pg_attribute att = TupleDescAttr(RelationGetDescr(cs->rel), cs->keyatts[k] - 1);
		Oid			opno = get_opfamily_member(cs->opfamilies[k], cs->opcintypes[k], cs->opcintypes[k], BTEqualStrategyNumber);

		if (!OidIsValid(opno))
			elog(ERROR, "kyber: no equality operator in family %u for type %u", cs->opfamilies[k], cs->opcintypes[k]);
		fmgr_info_cxt(get_opcode(opno), &cs->keyeq[k], GetMemoryChunkContext(cs));
		cs->keycoll[k] = att->attcollation;
	}
	return DatumGetBool(FunctionCall2Coll(&cs->keyeq[k], cs->keycoll[k], a, b));
}

/* A DELETE's key, held as the key's columns among nulls. Where two of a column's equalities give different values, it names no row. */
static void
hold_key(CoalesceStmt *cs, EState *estate)
{
	TupleDesc	desc = RelationGetDescr(cs->rel);
	ExprContext *econtext = GetPerTupleExprContext(estate);
	MemoryContext old;
	MinimalTuple tuple;
	int			i;

	for (i = 0; i < desc->natts; i++)
		cs->isnull[i] = true;
	for (i = 0; i < cs->nkeys; i++)
	{
		AttrNumber	attno = cs->keyatts[i];
		ListCell   *lc;
		bool		first = true;

		foreach(lc, cs->keyexprs[i])
		{
			bool		isnull;
			Datum		value = ExecEvalExprSwitchContext(lfirst(lc), econtext, &isnull);

			/* An equality with null holds for no row, and so do two that disagree. */
			if (isnull || (!first && !key_values_equal(cs, i, cs->values[attno - 1], value)))
			{
				ResetExprContext(econtext);
				return;
			}
			if (first)
				cs->values[attno - 1] = value;
			first = false;
		}
		cs->isnull[attno - 1] = false;
	}
	old = MemoryContextSwitchTo(cs->rowcxt);
	for (i = 0; i < cs->nkeys; i++)
	{
		AttrNumber	attno = cs->keyatts[i];

		if (TupleDescAttr(desc, attno - 1)->attlen == -1 && VARATT_IS_EXTERNAL(DatumGetPointer(cs->values[attno - 1])) &&
			!VARATT_IS_EXTERNAL_EXPANDED(DatumGetPointer(cs->values[attno - 1])))
			cs->values[attno - 1] = PointerGetDatum(detoast_external_attr((struct varlena *) DatumGetPointer(cs->values[attno - 1])));
	}
	tuple = form_minimal(desc, cs->values, cs->isnull);
	hold(cs, HELD_DELETE, tuple);
	MemoryContextSwitchTo(old);
	MemoryContextReset(cs->rowcxt);
	ResetExprContext(econtext);
	estate->es_processed++;
}

/* The ModifyTable of a statement whose writes are held: it reads its rows, or its key, and writes nothing. */
static TupleTableSlot *
coalesce_exec(PlanState *pstate)
{
	CoalesceStmt *cs;

	for (cs = stmts; cs != NULL && cs->ps != pstate; cs = cs->next)
		;
	if (cs == NULL)
		elog(ERROR, "kyber: a coalesced write's statement is lost");
	if (cs->done)
		return NULL;
	cs->done = true;
	if (cs->is_delete)
		hold_key(cs, pstate->state);
	else
	{
		PlanState  *sub = outerPlanState(pstate);

		for (;;)
		{
			TupleTableSlot *slot;

			CHECK_FOR_INTERRUPTS();
			slot = ExecProcNode(sub);
			if (TupIsNull(slot))
				break;
			hold_row(cs, slot);
			pstate->state->es_processed++;
		}
	}
	return NULL;
}

/* Takes a statement that writes a coalesced table, or refuses it. */
static void
take_statement(QueryDesc *queryDesc, Oid relid, int64 window, int nresults)
{
	PlannedStmt *stmt = queryDesc->plannedstmt;
	const char *name = get_rel_name(relid);
	ModifyTable *node;
	ModifyTableState *mt;
	CoalesceStmt *cs;
	MemoryContextCallback *callback;
	MemoryContext old;

	if (nresults != 1 || stmt->hasModifyingCTE || !IsA(stmt->planTree, ModifyTable) || queryDesc->planstate == NULL || !IsA(queryDesc->planstate, ModifyTableState))
		refuse_statement(name, "a statement that writes it writes nothing else",
						 "Its writes are held until its window passes, and written then in a transaction of their own.",
						 NULL);
	node = (ModifyTable *) stmt->planTree;
	mt = (ModifyTableState *) queryDesc->planstate;
	if (node->operation != CMD_INSERT && node->operation != CMD_DELETE)
		refuse_statement(name, node->operation == CMD_UPDATE ? "it takes no UPDATE" : "it takes no MERGE",
						 "Its writes are held until its window passes, so a statement that reads its rows to change them would read values a newer write has replaced.",
						 "Write the whole row: INSERT … ON CONFLICT (<primary key>) DO UPDATE SET <each column> = EXCLUDED.<column>.");
	if (node->returningLists != NIL)
		refuse_statement(name, "a write to it returns no rows",
						 "Its writes are held until its window passes, after this statement ends.",
						 NULL);
	old = MemoryContextSwitchTo(queryDesc->estate->es_query_cxt);
	cs = palloc0(sizeof(CoalesceStmt));
	cs->rel = mt->resultRelInfo->ri_RelationDesc;
	if (!primary_key(cs->rel, &cs->pkindex, &cs->nkeys, &cs->keyatts, &cs->opfamilies, &cs->opcintypes))
		ereport(ERROR,
				(errcode(ERRCODE_OBJECT_NOT_IN_PREREQUISITE_STATE),
				 errmsg("\"%s\" is coalesced, and has no primary key to keep its rows by", name),
				 errhint("Add one, or end its coalescing: SELECT kyber.loss_window(<table>, <window>).")));
	if (cs->rel->rd_rules != NULL)
		refuse_statement(name, "it takes no writes while it has rules",
						 "Its writes are written with INSERT … ON CONFLICT when its window passes, which a table with rules does not take.",
						 "Drop its rules, or end its coalescing: SELECT kyber.loss_window(<table>, <window>).");
	cs->userid = GetUserId();
	cs->shape = table_shape(cs->rel, cs->nkeys, cs->keyatts);
	cs->window = window;
	cs->settings = -1;
	if (node->operation == CMD_INSERT)
	{
		check_insert(node, cs, name);
		check_upsert_privileges(cs, name);
	}
	else
		check_delete(node, mt, cs, name);
	cs->values = palloc(sizeof(Datum) * RelationGetDescr(cs->rel)->natts);
	cs->isnull = palloc(sizeof(bool) * RelationGetDescr(cs->rel)->natts);
	cs->rowcxt = AllocSetContextCreate(queryDesc->estate->es_query_cxt, "kyber coalesced row", ALLOCSET_SMALL_SIZES);
	cs->ps = &mt->ps;
	cs->next = stmts;
	stmts = cs;
	callback = palloc(sizeof(MemoryContextCallback));
	callback->func = forget_stmt;
	callback->arg = cs;
	MemoryContextRegisterResetCallback(queryDesc->estate->es_query_cxt, callback);
	ExecSetExecProcNode(&mt->ps, coalesce_exec);
	MemoryContextSwitchTo(old);
}

static void
coalesce_ExecutorStart(QueryDesc *queryDesc, int eflags)
{
	PlannedStmt *stmt = queryDesc->plannedstmt;
	Oid			relid = InvalidOid;
	int64		window = 0;
	int			nresults = 0;
	ListCell   *mark;
#if PG_VERSION_NUM < 190000
	ListCell   *lc;
#endif

	if (prev_ExecutorStart)
		prev_ExecutorStart(queryDesc, eflags);
	else
		standard_ExecutorStart(queryDesc, eflags);
	if ((eflags & EXEC_FLAG_EXPLAIN_ONLY) || kyber_in_sweeper || IsParallelWorker() || co == NULL)
		return;
	/* A row lock writes the row: noted, for a transaction that holds coalesced writes, as any other write is. */
	foreach(mark, stmt->rowMarks)
	{
		PlanRowMark *rc = (PlanRowMark *) lfirst(mark);

		if (RowMarkRequiresRowShareLock(rc->markType))
		{
			note_other_write(rt_fetch(rc->rti, stmt->rtable)->relid, "locked rows of");
			break;
		}
	}
	if ((stmt->commandType == CMD_SELECT && !stmt->hasModifyingCTE) || stmt->commandType == CMD_UTILITY)
		return;
#if PG_VERSION_NUM >= 190000
	{
		int			rti = -1;

		while ((rti = bms_next_member(stmt->resultRelationRelids, rti)) >= 0)
		{
			Oid			r = rt_fetch(rti, stmt->rtable)->relid;
			int64		w = OidIsValid(r) ? kyber_table_coalesced(r) : 0;

			nresults++;
			if (w == 0)
				note_other_write(r, "wrote");
			else if (!OidIsValid(relid))
			{
				relid = r;
				window = w;
			}
		}
	}
#else
	foreach(lc, stmt->resultRelations)
	{
		Oid			r = rt_fetch(lfirst_int(lc), stmt->rtable)->relid;
		int64		w = OidIsValid(r) ? kyber_table_coalesced(r) : 0;

		nresults++;
		if (w == 0)
			note_other_write(r, "wrote");
		else if (!OidIsValid(relid))
		{
			relid = r;
			window = w;
		}
	}
#endif
	if (!OidIsValid(relid))
		return;
	/* A foreign key's action, which ri_triggers.c alone runs so, writes at once, as on any table. */
	if (InNoForceRLSOperation())
		return;
	take_statement(queryDesc, relid, window, nresults);
}

/* Checks a DELETE of a coalesced table as written, before row-level security adds to it. */
static PlannedStmt *
#if PG_VERSION_NUM >= 190000
coalesce_planner(Query *parse, const char *query_string, int cursor_options, ParamListInfo bound_params, ExplainState *es)
#else
coalesce_planner(Query *parse, const char *query_string, int cursor_options, ParamListInfo bound_params)
#endif
{
	if (parse->commandType == CMD_DELETE && parse->resultRelation > 0 && co != NULL && !kyber_in_sweeper && !IsParallelWorker() && !InNoForceRLSOperation())
	{
		RangeTblEntry *rte = rt_fetch(parse->resultRelation, parse->rtable);

		if (rte->rtekind == RTE_RELATION && kyber_table_coalesced(rte->relid) > 0)
			check_delete_query(parse, rte->relid);
	}
#if PG_VERSION_NUM >= 190000
	return prev_planner ? prev_planner(parse, query_string, cursor_options, bound_params, es) : standard_planner(parse, query_string, cursor_options, bound_params, es);
#else
	return prev_planner ? prev_planner(parse, query_string, cursor_options, bound_params) : standard_planner(parse, query_string, cursor_options, bound_params);
#endif
}

/* ---------- the transaction */

static void
take_room(void)
{
	Size		bytes = held->len;
	CoalesceUnit *u = NULL;
	HeapTuple	db;
	bool		template;
	int			q;
	int			unit;
	int			units_waiting = 0;
	dsa_pointer p;
	Oid			role = GetUserId();
	CoalesceTenant *t = NULL;
	bool		crowded = false;
	int			held_units = 0;
	Size		held_bytes = 0;

	if (nothers > 0)
	{
		const char *other = OidIsValid(others[0].relid) ? get_rel_name(others[0].relid) : NULL;

		ereport(ERROR,
				(errcode(ERRCODE_FEATURE_NOT_SUPPORTED),
				 errmsg("a transaction that writes the coalesced table \"%s\" writes nothing else", get_rel_name(held_first)),
				 OidIsValid(others[0].relid) ?
				 errdetail("It also %s \"%s\". Its coalesced writes are held until their window passes, and written then in a transaction of their own, so its other writes would commit without them.",
						   others[0].what, other ? other : "a table it dropped") :
				 errdetail("It also ran %s. Its coalesced writes are held until their window passes, and written then in a transaction of their own, so its other writes would commit without them.",
						   others[0].what),
				 errhint("Commit the other writes in a transaction of their own.")));
	}
	db = SearchSysCache1(DATABASEOID, ObjectIdGetDatum(MyDatabaseId));
	template = HeapTupleIsValid(db) && ((Form_pg_database) GETSTRUCT(db))->datistemplate;
	if (HeapTupleIsValid(db))
		ReleaseSysCache(db);
	if (template)
		ereport(ERROR,
				(errcode(ERRCODE_FEATURE_NOT_SUPPORTED),
				 errmsg("a template database takes no coalesced writes"),
				 errdetail("CREATE DATABASE copies a template only with no session in it, so no sweeper runs there to write them.")));
	SpinLockAcquire(&co->mutex);
	q = find_queue(MyDatabaseId, true);
	if (q >= 0)
		t = find_tenant(MyDatabaseId, role, true);
	if (t != NULL && !tenant_has_room(t, bytes))
	{
		crowded = true;
		held_units = t->units;
		held_bytes = t->bytes;
	}
	unit = t != NULL && !crowded ? co->free : -1;
	if (unit >= 0)
	{
		co->free = co->units[unit].next;
		co->queues[q].reserved++;
		pending_queue = q;
		pending_unit = unit;
		u = &co->units[unit];
		u->next = -1;
		u->data = InvalidDsaPointer;
		u->bytes = 0;
		u->dboid = MyDatabaseId;
		u->role = role;
		u->tenant_bytes = bytes;
		t->units++;
		t->bytes += bytes;
	}
	else if (q >= 0)
	{
		units_waiting = COALESCE_UNITS;
		if (t != NULL)
			release_tenant(t);
		release_queue(&co->queues[q]);
	}
	SpinLockRelease(&co->mutex);
	if (q < 0)
		ereport(ERROR,
				(errcode(ERRCODE_CONFIGURATION_LIMIT_EXCEEDED),
				 errmsg("kyber has no room for this database's coalesced writes"),
				 errdetail("Each database with coalesced writes waiting takes one of kyber.max_databases (%d), and every one is taken.", kyber_max_databases)));
	if (t == NULL)
		ereport(ERROR,
				(errcode(ERRCODE_CONFIGURATION_LIMIT_EXCEEDED),
				 errmsg("kyber has no room for this role's coalesced writes"),
				 errdetail("%d databases and roles have coalesced writes waiting across the server, the most it counts.", COALESCE_TENANTS)));
	if (crowded && held_units == 0)
		ereport(ERROR,
				(errcode(ERRCODE_CONFIGURATION_LIMIT_EXCEEDED),
				 errmsg("kyber has no room for this transaction's coalesced writes"),
				 errdetail("They take %zu kB. One database and role may hold three quarters of kyber.coalesce_memory (%d MB), and half while another's wait too.",
						   bytes / 1024, kyber_coalesce_memory),
				 errhint("Write fewer rows in a transaction, or raise kyber.coalesce_memory.")));
	if (crowded)
		ereport(ERROR,
				(errcode(ERRCODE_CONFIGURATION_LIMIT_EXCEEDED),
				 errmsg("kyber has no room for another transaction of this role's coalesced writes in this database"),
				 errdetail("Its transactions waiting for their window hold %d of the server's %d, and %zu kB of kyber.coalesce_memory (%d MB). One database and role may hold three quarters of either, and half while another's wait too.",
						   held_units, COALESCE_UNITS, held_bytes / 1024, kyber_coalesce_memory),
				 errhint("Write fewer transactions within the window, or look for a sweeper that cannot keep up in kyber.server().")));
	if (unit < 0)
		ereport(ERROR,
				(errcode(ERRCODE_CONFIGURATION_LIMIT_EXCEEDED),
				 errmsg("kyber has no room for another transaction of coalesced writes"),
				 errdetail("%d transactions of them wait for their window across the server.", units_waiting),
				 errhint("Look for a sweeper that cannot keep up in kyber.server().")));
	if (pg_atomic_add_fetch_u64(&co->bytes, bytes) > memory_limit())
	{
		pg_atomic_sub_fetch_u64(&co->bytes, bytes);
		ereport(ERROR,
				(errcode(ERRCODE_CONFIGURATION_LIMIT_EXCEEDED),
				 errmsg("kyber has no room for this transaction's coalesced writes"),
				 errdetail("Coalesced writes waiting for their window may take kyber.coalesce_memory (%d MB) across the server.", kyber_coalesce_memory),
				 errhint("Raise kyber.coalesce_memory, or look for a sweeper that cannot keep up in kyber.server().")));
	}
	u->bytes = bytes;
	attach_area();
	p = try_allocate(bytes);
	if (!DsaPointerIsValid(p))
		ereport(ERROR,
				(errcode(ERRCODE_OUT_OF_MEMORY),
				 errmsg("kyber could not get shared memory for this transaction's coalesced writes")));
	memcpy(dsa_get_address(area, p), held->data, bytes);
	u->data = p;
}

/* At commit, which may not fail: the unit joins its queue, and its sweeper is told, or asked for. */
static void
queue_unit(void)
{
	CoalesceUnit *u = &co->units[pending_unit];
	CoalesceQueue *q = &co->queues[pending_queue];
	Latch	   *wake = NULL;
	bool		running;

	u->due = GetCurrentTimestamp() + held_window;
	u->next = -1;
	SpinLockAcquire(&co->mutex);
	if (q->tail >= 0)
		co->units[q->tail].next = pending_unit;
	else
		q->head = pending_unit;
	q->tail = pending_unit;
	q->reserved--;
	if (q->due == 0 || u->due < q->due)
	{
		q->due = u->due;
		wake = q->ticker;
	}
	running = q->ticker != NULL;
	SpinLockRelease(&co->mutex);
	if (wake)
		SetLatch(wake);
	if (!running)
		kyber_want_sweeper(MyDatabaseId);
}

static void
give_back(void)
{
	CoalesceUnit *u = &co->units[pending_unit];

	if (DsaPointerIsValid(u->data))
		dsa_free(area, u->data);
	if (u->bytes > 0)
		pg_atomic_sub_fetch_u64(&co->bytes, u->bytes);
	u->data = InvalidDsaPointer;
	u->bytes = 0;
	SpinLockAcquire(&co->mutex);
	{
		TenantCount count = {u->dboid, u->role, 1, u->tenant_bytes};

		uncount_tenants(&count, 1);
	}
	u->tenant_bytes = 0;
	u->next = co->free;
	co->free = pending_unit;
	co->queues[pending_queue].reserved--;
	release_queue(&co->queues[pending_queue]);
	SpinLockRelease(&co->mutex);
}

static void
coalesce_xact_callback(XactEvent event, void *arg)
{
	switch (event)
	{
		case XACT_EVENT_PRE_COMMIT:
			if (held_count > 0)
				take_room();
			break;
		case XACT_EVENT_PRE_PREPARE:
			if (held_count > 0)
				ereport(ERROR,
						(errcode(ERRCODE_FEATURE_NOT_SUPPORTED),
						 errmsg("a transaction that writes the coalesced table \"%s\" cannot be prepared", get_rel_name(held_first)),
						 errdetail("Its writes are held in this server's memory until its window passes.")));
			break;
		case XACT_EVENT_COMMIT:
			if (pending_unit >= 0)
				queue_unit();
			reset_held();
			break;
		case XACT_EVENT_ABORT:
			if (pending_unit >= 0)
				give_back();
			reset_held();
			break;
		case XACT_EVENT_PREPARE:
			reset_held();
			break;
		default:
			break;
	}
}

/* A rolled-back subtransaction takes back what it held, and what its own subtransactions did. */
static void
coalesce_subxact_callback(SubXactEvent event, SubTransactionId mySubid, SubTransactionId parentSubid, void *arg)
{
	int			i;

	for (i = 0; i < nothers && others[i].subid < mySubid; i++)
		;
	if (i < nothers && event == SUBXACT_EVENT_ABORT_SUB)
		nothers = i;
	else if (i < nothers && event == SUBXACT_EVENT_COMMIT_SUB)
	{
		/* Its parent's now: one for the parent is enough. */
		others[i].subid = parentSubid;
		nothers = i > 0 && others[i - 1].subid == parentSubid ? i : i + 1;
	}
	if (event != SUBXACT_EVENT_ABORT_SUB || held == NULL)
		return;
	for (i = 0; i < nmarks; i++)
		if (marks[i].subid >= mySubid)
		{
			held->len = marks[i].offset;
			held->data[held->len] = '\0';
			held_count = marks[i].count;
			nmarks = i;
			held_cuts++;
			if (last_settings >= held->len)
				last_settings = -1;
			return;
		}
}

/* Preloaded only, and with the sweeper (sweep.c), which writes what is held. */
void
kyber_coalesce_init(void)
{
	DefineCustomIntVariable("kyber.coalesce_memory",
							"The most coalesced writes waiting for their window may hold in shared memory, across the server.",
							"It grows on use, from nothing. A transaction whose writes would pass it fails at its commit.",
							&kyber_coalesce_memory, 64, 1, MAX_KILOBYTES / 1024, PGC_SIGHUP, GUC_UNIT_MB, NULL, NULL, NULL);
	if (!process_shared_preload_libraries_in_progress || IsBinaryUpgrade)
		return;
	prev_ExecutorStart = ExecutorStart_hook;
	ExecutorStart_hook = coalesce_ExecutorStart;
	prev_planner = planner_hook;
	planner_hook = coalesce_planner;
	prev_process_utility = ProcessUtility_hook;
	ProcessUtility_hook = coalesce_process_utility;
	RegisterXactCallback(coalesce_xact_callback, NULL);
	RegisterSubXactCallback(coalesce_subxact_callback, NULL);
#if PG_VERSION_NUM >= 150000
	prev_shmem_request = shmem_request_hook;
	shmem_request_hook = coalesce_shmem_request;
#else
	RequestAddinShmemSpace(MAXALIGN(KYBER_COALESCE_SIZE()));
#endif
	prev_shmem_startup = shmem_startup_hook;
	shmem_startup_hook = coalesce_shmem_startup;
}

/* ---------- the sweeper's side */

static int	my_queue = -1;

/* The sweeper of a database starts reading its queue, or stops; stopping, whether anything is left for the next. */
bool
kyber_coalesce_ticker(Oid dboid, bool on)
{
	bool		waiting = false;

	if (co == NULL)
		return false;
	SpinLockAcquire(&co->mutex);
	if (on)
	{
		my_queue = find_queue(dboid, true);
		if (my_queue >= 0)
			co->queues[my_queue].ticker = MyLatch;
	}
	else if (my_queue >= 0)
	{
		CoalesceQueue *q = &co->queues[my_queue];

		q->ticker = NULL;
		waiting = q->head >= 0 || q->reserved > 0;
		release_queue(q);
		my_queue = -1;
	}
	SpinLockRelease(&co->mutex);
	return waiting;
}

/* When the sweeper's queue is next due, or 0 for nothing queued. */
TimestampTz
kyber_coalesce_due(void)
{
	TimestampTz due;

	if (co == NULL || my_queue < 0)
		return 0;
	SpinLockAcquire(&co->mutex);
	due = co->queues[my_queue].head >= 0 ? co->queues[my_queue].due : 0;
	SpinLockRelease(&co->mutex);
	return due;
}

/* Whether anything is queued for the sweeper's database, or on its way. */
bool
kyber_coalesce_waiting(void)
{
	bool		waiting;

	if (co == NULL || my_queue < 0)
		return false;
	SpinLockAcquire(&co->mutex);
	waiting = co->queues[my_queue].head >= 0 || co->queues[my_queue].reserved > 0;
	SpinLockRelease(&co->mutex);
	return waiting;
}

/* Frees a chain of units. Their tenants are counted down in a handful of runs, most often one: a chain is one database's, and its writers few. */
static void
free_units(int head)
{
	int			i;
	int			tail = -1;
	uint64		bytes = 0;
	TenantCount counts[16];
	int			ncounts = 0;

	for (i = head; i >= 0; i = co->units[i].next)
	{
		CoalesceUnit *u = &co->units[i];
		int			c;

		if (DsaPointerIsValid(u->data))
			dsa_free(area, u->data);
		bytes += u->bytes;
		u->data = InvalidDsaPointer;
		u->bytes = 0;
		for (c = 0; c < ncounts; c++)
			if (counts[c].dboid == u->dboid && counts[c].role == u->role)
				break;
		if (c == lengthof(counts))
		{
			SpinLockAcquire(&co->mutex);
			uncount_tenants(counts, ncounts);
			SpinLockRelease(&co->mutex);
			ncounts = c = 0;
		}
		if (c == ncounts)
			counts[ncounts++] = (TenantCount) {u->dboid, u->role, 0, 0};
		counts[c].units++;
		counts[c].bytes += u->tenant_bytes;
		u->tenant_bytes = 0;
		tail = i;
	}
	if (bytes > 0)
		pg_atomic_sub_fetch_u64(&co->bytes, bytes);
	if (tail < 0)
		return;
	SpinLockAcquire(&co->mutex);
	uncount_tenants(counts, ncounts);
	co->units[tail].next = co->free;
	co->free = head;
	SpinLockRelease(&co->mutex);
}

/* A dropped database's queue, which nothing will write. Its sweeper has ended by now. */
void
kyber_coalesce_discard(Oid dboid)
{
	int			q;
	int			head = -1;

	if (co == NULL)
		return;
	SpinLockAcquire(&co->mutex);
	q = find_queue(dboid, false);
	if (q >= 0)
	{
		head = co->queues[q].head;
		co->queues[q].head = -1;
		co->queues[q].tail = -1;
		co->queues[q].due = 0;
		release_queue(&co->queues[q]);
	}
	SpinLockRelease(&co->mutex);
	if (head >= 0)
	{
		attach_area();
		free_units(head);
	}
}

/*
 * A table as the sweeper writes it: its statements, prepared once and kept while its shape and name
 * hold. What an apply finds of it is put back at its end (end_tables).
 */
typedef struct ApplyTable
{
	Oid			relid;
	uint32		shape;
	char	   *name;
	int			nkeys;
	AttrNumber *keyatts;
	int16	   *keylen;
	bool	   *keybyval;
	Oid		   *keycoll;
	TypeCacheEntry **keytype;	/* whose hash is the same for any two values the key calls equal; NULL where none is known to be */
	int			ncols;
	AttrNumber *cols;			/* the upsert's columns, in parameter order */
	SPIPlanPtr	upsert;
	SPIPlanPtr	remove;
	uint64		used;			/* the last apply that read a write of it */
	/* In this apply: */
	Oid			owner;			/* InvalidOid where there is no such table */
	bool		opened;			/* looked at in its owner's transaction, where its writes are let in or not */
	Relation	rel;
	const char *gone;			/* why none of its writes can be written, each dropped */
	const char *busy;			/* why none can be yet, each kept: locked, or an error that passes */
	uint64		dropped;
	const char *why;			/* the first reason, for the log */
	uint64		kept;
	const char *kept_why;
} ApplyTable;

static HTAB *apply_tables = NULL;
static MemoryContext apply_cxt = NULL;
static uint64 applies = 0;

/* Writes settled by this process: written, dropped, or replaced by a newer. */
static uint64 settled = 0;

/* The sweeper ends after this apply, or after few more: every write is tried, those kept for a later try too. */
static bool last_apply = false;

/*
 * The units an apply has taken off its queue, which only this process can reach until they are freed or back in the
 * queue, and the write whose code runs: for the sweeper's exit (kyber_coalesce_abandon), which a write's code can bring
 * about inside the apply.
 */
static int	taken_head = -1;
static int	taken_tail = -1;
static HeldRecord *applying_rec = NULL;

/* What became of a write in an apply. */
typedef enum WriteState
{
	W_WAITS,					/* not yet tried, or its next try is later */
	W_WRITING,					/* written by the subtransaction under way */
	W_WRITTEN,
	W_SUPERSEDED,				/* a newer write of its key came after it */
	W_DROPPED,					/* its table refused it */
	W_KEPT,						/* its table could not take it yet: tried again at a later apply */
} WriteState;

/* One write of the queue, as read from its unit. */
typedef struct Applied
{
	HeldRecord *rec;
	const CoalesceUnit *unit;
	ApplyTable *table;
	const char *settings;
	uint32		settings_len;
	Datum	   *values;
	bool	   *isnull;
	int			prev;			/* the write of its key before it, by another writer, which goes first; -1 for none */
	uint16		tried;			/* how many times it was tried before this apply */
	bool		aside;			/* it failed beside others, and is tried alone */
	WriteState	state;
} Applied;

/* An owner's writes, in the order they committed. */
typedef struct ApplyOwner
{
	Oid			owner;
	int			n;
	TimestampTz due;			/* when the first of them is */
	bool		served;			/* its turn comes in this apply: only then are they listed */
	Applied    *writes;
	int			nread;			/* how many of them its turn read */
	bool		tried;			/* its turn came */
	bool		more;			/* and left some it did not get to */
} ApplyOwner;

typedef struct KeyId
{
	Oid			relid;
	uint64		hash;
} KeyId;

typedef struct KeyEntry
{
	KeyId		id;
	int			last;
	char	   *image;
	int			len;
} KeyEntry;

/*
 * When a write is next tried: first once its unit is due, and then, kept each time, after waits that
 * double from RETRY_MS up to a minute, counted from when its unit was due.
 */
static TimestampTz
next_try(const HeldRecord *rec, const CoalesceUnit *u)
{
	int			tries = rec->tries;
	int64		ms = tries <= DOUBLING_TRIES ? (int64) RETRY_MS * ((1 << tries) - 1) :
		(int64) RETRY_MS * ((1 << DOUBLING_TRIES) - 1) + (int64) (tries - DOUBLING_TRIES) * RETRY_MAX_MS;

	return u->due + ms * 1000;
}

static char *
equality_operator(Oid opfamily, Oid type)
{
	Oid			opno = get_opfamily_member(opfamily, type, type, BTEqualStrategyNumber);
	HeapTuple	tuple;
	Form_pg_operator form;
	char	   *name;

	if (!OidIsValid(opno))
		elog(ERROR, "kyber: no equality operator in family %u for type %u", opfamily, type);
	tuple = SearchSysCache1(OPEROID, ObjectIdGetDatum(opno));
	if (!HeapTupleIsValid(tuple))
		elog(ERROR, "cache lookup failed for operator %u", opno);
	form = (Form_pg_operator) GETSTRUCT(tuple);
	name = psprintf("OPERATOR(%s.%s)", quote_identifier(get_namespace_name(form->oprnamespace)), NameStr(form->oprname));
	ReleaseSysCache(tuple);
	return name;
}

/* The statements that write a table: an upsert of the whole row on its primary key, and a delete by it. */
static void
prepare_table(ApplyTable *t, Oid *opfamilies, Oid *opcintypes)
{
	TupleDesc	desc = RelationGetDescr(t->rel);
	StringInfoData sql;
	StringInfoData set;
	Oid		   *types = palloc(sizeof(Oid) * Max(desc->natts, 1));
	int			i;
	int			k;

	if (t->upsert)
		SPI_freeplan(t->upsert);
	if (t->remove)
		SPI_freeplan(t->remove);
	t->upsert = NULL;
	t->remove = NULL;
	if (t->cols)
		pfree(t->cols);
	t->cols = NULL;
	t->cols = MemoryContextAlloc(TopMemoryContext, sizeof(AttrNumber) * Max(desc->natts, 1));
	t->ncols = 0;
	initStringInfo(&sql);
	initStringInfo(&set);
	appendStringInfo(&sql, "INSERT INTO %s (", t->name);
	for (i = 0; i < desc->natts; i++)
	{
		Form_pg_attribute att = TupleDescAttr(desc, i);
		bool		key = false;

		if (att->attisdropped || att->attgenerated)
			continue;
		for (k = 0; k < t->nkeys; k++)
			key |= t->keyatts[k] == att->attnum;
		appendStringInfo(&sql, "%s%s", t->ncols > 0 ? ", " : "", quote_identifier(NameStr(att->attname)));
		/* As its base type, so that a domain's constraints are checked as the row is written, as they would be then. */
		types[t->ncols] = getBaseType(att->atttypid);
		t->cols[t->ncols++] = att->attnum;
		if (!key && att->attidentity != ATTRIBUTE_IDENTITY_ALWAYS)
			appendStringInfo(&set, "%s%s = EXCLUDED.%s", set.len > 0 ? ", " : "", quote_identifier(NameStr(att->attname)), quote_identifier(NameStr(att->attname)));
	}
	appendStringInfoString(&sql, ") OVERRIDING SYSTEM VALUE VALUES (");
	for (i = 0; i < t->ncols; i++)
		appendStringInfo(&sql, "%s$%d", i > 0 ? ", " : "", i + 1);
	appendStringInfoString(&sql, ") ON CONFLICT (");
	for (k = 0; k < t->nkeys; k++)
		appendStringInfo(&sql, "%s%s", k > 0 ? ", " : "", quote_identifier(NameStr(TupleDescAttr(desc, t->keyatts[k] - 1)->attname)));
	if (set.len > 0)
		appendStringInfo(&sql, ") DO UPDATE SET %s", set.data);
	else
		appendStringInfoString(&sql, ") DO NOTHING");
	t->upsert = SPI_prepare(sql.data, t->ncols, types);
	if (t->upsert == NULL)
		elog(ERROR, "kyber: could not prepare the coalesced writes of %s: %s", t->name, SPI_result_code_string(SPI_result));
	SPI_keepplan(t->upsert);
	resetStringInfo(&sql);
	appendStringInfo(&sql, "DELETE FROM ONLY %s WHERE ", t->name);
	for (k = 0; k < t->nkeys; k++)
	{
		Form_pg_attribute att = TupleDescAttr(desc, t->keyatts[k] - 1);

		appendStringInfo(&sql, "%s%s %s $%d", k > 0 ? " AND " : "", quote_identifier(NameStr(att->attname)),
						 equality_operator(opfamilies[k], opcintypes[k]), k + 1);
		types[k] = att->atttypid;
	}
	t->remove = SPI_prepare(sql.data, t->nkeys, types);
	if (t->remove == NULL)
		elog(ERROR, "kyber: could not prepare the coalesced deletes of %s: %s", t->name, SPI_result_code_string(SPI_result));
	SPI_keepplan(t->remove);
}

typedef struct PrepareCall
{
	ApplyTable *table;
	Oid		   *opfamilies;
	Oid		   *opcintypes;
} PrepareCall;

static void
prepare_call(void *arg)
{
	PrepareCall *c = arg;

	prepare_table(c->table, c->opfamilies, c->opcintypes);
}

/* Forgets a table's statements and what they were made for. Each is emptied before the next is, so that an error between them leaves nothing freed twice. */
static void
forget_statements(ApplyTable *t)
{
	void	  **kept[] = {(void **) &t->name, (void **) &t->keyatts, (void **) &t->keylen, (void **) &t->keybyval, (void **) &t->keycoll, (void **) &t->keytype, (void **) &t->cols};
	SPIPlanPtr	plans[] = {t->upsert, t->remove};
	int			i;

	t->upsert = NULL;
	t->remove = NULL;
	for (i = 0; i < lengthof(plans); i++)
		if (plans[i] != NULL)
			SPI_freeplan(plans[i]);
	for (i = 0; i < lengthof(kept); i++)
	{
		void	   *p = *kept[i];

		*kept[i] = NULL;
		if (p != NULL)
			pfree(p);
	}
}

/*
 * Looks at a table once in its owner's transaction, for the writes that name it: opens it, its
 * statements ready, or says why its writes are dropped or kept. A table another session holds a lock
 * on against writing it, or waits for one, is not waited for: a lock on one table holds back no
 * other's writes. A table can refuse the statements themselves, as one with rules does INSERT … ON
 * CONFLICT; they are then prepared again at the next apply.
 */
static void
open_table(ApplyTable *t)
{
	Relation	rel;
	Oid			pkindex;
	int			nkeys;
	AttrNumber *keyatts;
	Oid		   *opfamilies;
	Oid		   *opcintypes;
	uint32		shape;
	const char *name;
	PrepareCall c;
	ErrorData  *e;
	KyberBox	box;
	int			k;

	t->opened = true;
	if (!ConditionalLockRelationOid(t->relid, RowExclusiveLock))
	{
		t->busy = "another session holds or waits for a lock on it that writing it waits for";
		return;
	}
	rel = try_table_open(t->relid, NoLock);
	t->rel = rel;
	if (rel == NULL || rel->rd_rel->relkind != RELKIND_RELATION || !primary_key(rel, &pkindex, &nkeys, &keyatts, &opfamilies, &opcintypes))
	{
		t->gone = "the table is gone, or has no primary key";
		return;
	}
	shape = table_shape(rel, nkeys, keyatts);
	name = quote_qualified_identifier(get_namespace_name(RelationGetNamespace(rel)), RelationGetRelationName(rel));
	if (t->upsert != NULL && t->shape == shape && strcmp(t->name, name) == 0)
		return;
	forget_statements(t);
	t->name = MemoryContextStrdup(TopMemoryContext, name);
	t->shape = shape;
	t->nkeys = nkeys;
	t->keyatts = MemoryContextAlloc(TopMemoryContext, sizeof(AttrNumber) * nkeys);
	t->keylen = MemoryContextAlloc(TopMemoryContext, sizeof(int16) * nkeys);
	t->keybyval = MemoryContextAlloc(TopMemoryContext, sizeof(bool) * nkeys);
	t->keycoll = MemoryContextAlloc(TopMemoryContext, sizeof(Oid) * nkeys);
	t->keytype = MemoryContextAlloc(TopMemoryContext, sizeof(TypeCacheEntry *) * nkeys);
	for (k = 0; k < nkeys; k++)
	{
		Form_pg_attribute att = TupleDescAttr(RelationGetDescr(rel), keyatts[k] - 1);
		TypeCacheEntry *type = lookup_type_cache(att->atttypid, TYPECACHE_EQ_OPR | TYPECACHE_HASH_EXTENDED_PROC_FINFO);

		t->keyatts[k] = keyatts[k];
		t->keylen[k] = att->attlen;
		t->keybyval[k] = att->attbyval;
		t->keycoll[k] = att->attcollation;
		t->keytype[k] = OidIsValid(type->hash_extended_proc) && type->eq_opr == get_opfamily_member(opfamilies[k], opcintypes[k], opcintypes[k], BTEqualStrategyNumber) ? type : NULL;
	}
	c.table = t;
	c.opfamilies = opfamilies;
	c.opcintypes = opcintypes;
	box = kyber_box_run(t->name, prepare_call, &c, &e);
	if (box == KYBER_BOX_RAN)
		return;
	for (k = 0; k < 2; k++)
	{
		SPIPlanPtr	plan = k == 0 ? t->upsert : t->remove;

		if (plan != NULL)
			SPI_freeplan(plan);
	}
	t->upsert = NULL;
	t->remove = NULL;
	if (box == KYBER_BOX_FAILED && !kyber_error_passes(e))
		t->gone = MemoryContextStrdup(apply_cxt, e->message);
	else if (box == KYBER_BOX_FAILED || box == KYBER_BOX_SLOW)
		t->busy = MemoryContextStrdup(apply_cxt, e->message);
	else
		t->busy = "its owner's turn in the sweeper ended first";
}

/*
 * The bytes of a write's key, to tell it from another's, and a hash that is the same for any two keys
 * the table calls equal, whatever their bytes (1.0 and 1.00, or text under a collation that ignores
 * case): where a column's type has no such hash, it adds nothing.
 */
static uint64
key_image(ApplyTable *t, Applied *a, StringInfo buf)
{
	uint64		hash = 0;
	int			k;

	resetStringInfo(buf);
	for (k = 0; k < t->nkeys; k++)
	{
		int			i = t->keyatts[k] - 1;
		Datum		v = a->values[i];

		if (a->isnull[i])
		{
			appendStringInfoChar(buf, 'n');
			continue;
		}
		if (t->keybyval[k])
			appendBinaryStringInfo(buf, (const char *) &v, sizeof(Datum));
		else if (t->keylen[k] > 0)
			appendBinaryStringInfo(buf, DatumGetPointer(v), t->keylen[k]);
		else if (t->keylen[k] == -1)
		{
			struct varlena *p = pg_detoast_datum_packed((struct varlena *) DatumGetPointer(v));
			uint32		len = VARSIZE_ANY_EXHDR(p);

			appendBinaryStringInfo(buf, (const char *) &len, sizeof(len));
			appendBinaryStringInfo(buf, VARDATA_ANY(p), len);
		}
		else
			appendBinaryStringInfo(buf, DatumGetCString(v), strlen(DatumGetCString(v)) + 1);
		if (t->keytype[k] != NULL)
			hash = hash_combine64(hash, DatumGetUInt64(FunctionCall2Coll(&t->keytype[k]->hash_extended_proc_finfo, t->keycoll[k], v, UInt64GetDatum(0))));
	}
	return hash;
}

/* The table a write names, as this process knows it, looked up once in an apply: its owner, or that there is no such table. In a transaction. */
static ApplyTable *
note_table(Oid relid)
{
	ApplyTable *t;
	HeapTuple	tuple;
	bool		found;

	if (apply_tables == NULL)
	{
		HASHCTL		ctl;

		ctl.keysize = sizeof(Oid);
		ctl.entrysize = sizeof(ApplyTable);
		ctl.hcxt = TopMemoryContext;
		apply_tables = hash_create("kyber coalesced tables", 16, &ctl, HASH_ELEM | HASH_BLOBS | HASH_CONTEXT);
	}
	t = hash_search(apply_tables, &relid, HASH_ENTER, &found);
	if (!found)
		memset(((char *) t) + sizeof(Oid), 0, sizeof(ApplyTable) - sizeof(Oid));
	if (t->used == applies)
		return t;
	t->used = applies;
	tuple = SearchSysCache1(RELOID, ObjectIdGetDatum(relid));
	if (HeapTupleIsValid(tuple))
	{
		Form_pg_class form = (Form_pg_class) GETSTRUCT(tuple);

		t->owner = form->relowner;
		/* Named for the log, which comes after its transaction: one that is never opened. */
		if (t->name == NULL)
			t->name = MemoryContextStrdup(TopMemoryContext, quote_qualified_identifier(get_namespace_name(form->relnamespace), NameStr(form->relname)));
		ReleaseSysCache(tuple);
	}
	else
	{
		t->owner = InvalidOid;
		t->gone = "the table is gone, or has no primary key";
	}
	return t;
}

/* Whether an owner's turn comes in an apply (kyber_coalesce_apply). */
static bool
is_served(const ApplyOwner *o, KyberApply which, Oid late, TimestampTz now)
{
	/* Tables that are gone: their writes have nobody to wait for. */
	if (!OidIsValid(o->owner) || which == KYBER_APPLY_ALL)
		return true;
	if (o->due > now || kyber_owner_rests_until(o->owner) != 0)
		return false;
	return which == KYBER_APPLY_LATE ? o->owner == late : kyber_writes_late_until(o->owner) == 0;
}

/*
 * The owners of the tables that a chain of units writes, with the writes of those this apply serves, in
 * the order they committed and none read yet: in the apply's memory, so that an owner's long queue is
 * listed only in its own turns. An owner of InvalidOid has those of tables that are gone. Returns how
 * many owners there are.
 */
static int
index_writes(int head, KyberApply which, Oid late, ApplyOwner **owners)
{
	TimestampTz now = GetCurrentTimestamp();
	ApplyOwner *out = palloc(sizeof(ApplyOwner) * 8);
	ApplyTable *t = NULL;
	int			nowners = 0;
	int			cap = 8;
	int			o = 0;
	int			pass;
	int			i;

	StartTransactionCommand();
	attach_area();
	MemoryContextSwitchTo(apply_cxt);
	/* Counted, then listed. */
	for (pass = 0; pass < 2; pass++)
	{
		for (i = head; i >= 0; i = co->units[i].next)
		{
			const CoalesceUnit *u = &co->units[i];
			char	   *base = dsa_get_address(area, u->data);
			Size		offset = 0;

			while (offset < u->bytes)
			{
				HeldRecord *rec = (HeldRecord *) (base + offset);
				HeldRecord *settings;
				Applied    *a;

				offset += rec->len;
				if (rec->kind != HELD_UPSERT && rec->kind != HELD_DELETE)
					continue;
				if (t == NULL || t->relid != rec->relid)
				{
					t = note_table(rec->relid);
					for (o = 0; o < nowners && out[o].owner != t->owner; o++)
						;
				}
				if (pass == 0)
				{
					if (o == nowners)
					{
						if (nowners == cap)
						{
							cap *= 2;
							out = repalloc(out, sizeof(ApplyOwner) * cap);
						}
						memset(&out[nowners], 0, sizeof(ApplyOwner));
						out[nowners].due = DT_NOEND;
						out[nowners++].owner = t->owner;
					}
					out[o].n++;
					out[o].due = Min(out[o].due, next_try(rec, u));
					continue;
				}
				if (!out[o].served)
					continue;
				settings = (HeldRecord *) (base + rec->settings);
				a = &out[o].writes[out[o].n++];
				memset(a, 0, sizeof(Applied));
				a->rec = rec;
				a->unit = u;
				a->table = t;
				a->settings = (const char *) settings + HELD_HEADER;
				a->settings_len = settings->shape;
				a->prev = -1;
				a->tried = rec->tries;
				a->state = W_WAITS;
			}
		}
		for (i = 0; i < nowners && pass == 0; i++)
		{
			out[i].served = is_served(&out[i], which, late, now);
			if (!out[i].served)
				continue;
			out[i].writes = MemoryContextAllocHuge(apply_cxt, sizeof(Applied) * out[i].n);
			out[i].n = 0;
		}
	}
	CommitTransactionCommand();
	MemoryContextSwitchTo(apply_cxt);
	*owners = out;
	return nowners;
}

/* Drops a write, or keeps it for a later apply, its table's log given why. */
static void
drop_write(Applied *a, const char *why)
{
	a->state = W_DROPPED;
	if (a->table->why == NULL)
		a->table->why = why;
}

static void
keep_write(Applied *a, int tries, const char *why)
{
	a->state = W_KEPT;
	a->rec->tries = Min(tries, PG_UINT16_MAX);
	if (a->table->kept_why == NULL)
		a->table->kept_why = why;
}

/* Whether a write is to be tried in this apply: one not tried before, whichever of its owner's is due, and one kept once its own next try is, or at the sweeper's end. */
static bool
is_due(const Applied *a, TimestampTz now)
{
	return a->tried == 0 || last_apply || next_try(a->rec, a->unit) <= now;
}

/*
 * Reads an owner's writes, each against its table as it is now, up to READ_MAX that can be written: the
 * rest, all later than these, are the next apply's, so that a long queue does not take its turn to read.
 * Those of a table that cannot take them are dropped, or kept.
 */
static void
read_writes(ApplyOwner *o)
{
	TimestampTz now = GetCurrentTimestamp();
	int			taken = 0;
	int			i;

	for (i = 0; i < o->n && taken < READ_MAX; i++)
	{
		Applied    *a = &o->writes[i];
		ApplyTable *t = a->table;
		HeapTupleData tuple;
		MinimalTuple mt;
		TupleDesc	desc;

		if (!t->opened)
			open_table(t);
		if (t->busy != NULL)
		{
			keep_write(a, a->tried, t->busy);
			continue;
		}
		if (t->gone != NULL || t->shape != a->rec->shape)
		{
			drop_write(a, t->gone != NULL ? t->gone : "its columns or its primary key changed after the write");
			continue;
		}
		desc = RelationGetDescr(t->rel);
		mt = (MinimalTuple) ((char *) a->rec + HELD_HEADER);
		tuple.t_len = mt->t_len + MINIMAL_TUPLE_OFFSET;
		tuple.t_data = (HeapTupleHeader) ((char *) mt - MINIMAL_TUPLE_OFFSET);
		ItemPointerSetInvalid(&tuple.t_self);
		tuple.t_tableOid = t->relid;
		a->values = palloc(sizeof(Datum) * desc->natts);
		a->isnull = palloc(sizeof(bool) * desc->natts);
		heap_deform_tuple(&tuple, desc, a->values, a->isnull);
		taken += is_due(a, now);
	}
	o->nread = i;
	o->more = i < o->n;
}

/* Whether two writes were made by the same role under the same settings, so that one could stand in for the other. */
static bool
same_writer(const Applied *a, const Applied *b)
{
	return a->rec->userid == b->rec->userid && a->settings_len == b->settings_len &&
		memcmp(a->settings, b->settings, a->settings_len) == 0;
}

/*
 * Keeps the newest write of each key, of those one writer made one after another, and has every other
 * wait for the one before it of its key: a write that is kept would else be written over a newer one
 * when its turn came. A write is applied as its writer, and a row-level security policy can refuse one
 * writer's write to a key another's may take, so a later write by another role, or under other
 * settings, does not stand in for an earlier; nor does one whose key is equal in other bytes.
 */
static void
chain_writes(Applied *writes, int n)
{
	HASHCTL		ctl;
	HTAB	   *keys;
	StringInfoData buf;
	int			i;

	ctl.keysize = sizeof(KeyId);
	ctl.entrysize = sizeof(KeyEntry);
	ctl.hcxt = CurrentMemoryContext;
	keys = hash_create("kyber coalesced keys", Max(n, 16), &ctl, HASH_ELEM | HASH_BLOBS | HASH_CONTEXT);
	initStringInfo(&buf);
	for (i = 0; i < n; i++)
	{
		KeyId		key;
		KeyEntry   *e;
		bool		found;

		if (writes[i].state != W_WAITS)
			continue;
		memset(&key, 0, sizeof(key));
		key.relid = writes[i].rec->relid;
		key.hash = key_image(writes[i].table, &writes[i], &buf);
		e = hash_search(keys, &key, HASH_ENTER, &found);
		if (!found)
			e->len = -1;
		if (e->len == buf.len && memcmp(e->image, buf.data, buf.len) == 0)
		{
			if (same_writer(&writes[e->last], &writes[i]))
			{
				writes[i].prev = writes[e->last].prev;
				writes[e->last].state = W_SUPERSEDED;
			}
			else
				writes[i].prev = e->last;
		}
		else
		{
			if (found)
				writes[i].prev = e->last;
			e->image = palloc(buf.len);
			memcpy(e->image, buf.data, buf.len);
			e->len = buf.len;
		}
		e->last = i;
	}
	hash_destroy(keys);
	pfree(buf.data);
}

/* The role and settings writes are applied under, in a scope of that role's (kyber_role_scope_begin). */
typedef struct ApplyGroup
{
	bool		on;
	Oid			userid;
	const char *settings;
	uint32		settings_len;
	KyberRoleScope scope;
} ApplyGroup;

/* Its end puts back what the role's triggers set, for the session too: the next group is another role's, or another session's settings. */
static void
end_group(ApplyGroup *g)
{
	if (!g->on)
		return;
	kyber_role_scope_end(&g->scope);
	g->on = false;
}

/* As the role that wrote, which could have written it then, with its settings: no more than it could do itself. */
static void
start_group(ApplyGroup *g, Applied *a)
{
	const char *p;
	const char *end;

	if (g->on && g->userid == a->rec->userid && g->settings_len == a->settings_len && memcmp(g->settings, a->settings, a->settings_len) == 0)
		return;
	end_group(g);
	if (!SearchSysCacheExists1(AUTHOID, ObjectIdGetDatum(a->rec->userid)))
		ereport(ERROR,
				(errcode(ERRCODE_UNDEFINED_OBJECT),
				 errmsg("the role that wrote it, of OID %u, is gone", a->rec->userid)));
	kyber_role_scope_begin(&g->scope, a->rec->userid);
	g->on = true;
	g->userid = a->rec->userid;
	g->settings = a->settings;
	g->settings_len = a->settings_len;
	p = a->settings;
	end = a->settings + a->settings_len;
	while (p < end && *p != '\0')
	{
		const char *name = p;
		const char *value = name + strlen(name) + 1;

		/* One the role may not set, or that this server's setting refuses, is passed over. */
		(void) set_config_option(name, value, PGC_USERSET, PGC_S_SESSION, GUC_ACTION_SAVE, true, DEBUG1, false);
		p = value + strlen(value) + 1;
	}
}

static void
write_one(Applied *a)
{
	ApplyTable *t = a->table;
	/* Zeroed for GCC, which cannot tell that each plan reads only what its loop fills. */
	Datum		params[MaxHeapAttributeNumber] = {0};
	char		nulls[MaxHeapAttributeNumber] = {0};
	int			i;
	int			ret;

	if (a->rec->kind == HELD_UPSERT)
	{
		for (i = 0; i < t->ncols; i++)
		{
			params[i] = a->values[t->cols[i] - 1];
			nulls[i] = a->isnull[t->cols[i] - 1] ? 'n' : ' ';
		}
		ret = SPI_execute_plan(t->upsert, params, nulls, false, 0);
		if (ret != SPI_OK_INSERT)
			elog(ERROR, "kyber: writing a coalesced row of %s failed: %s", t->name, SPI_result_code_string(ret));
	}
	else
	{
		for (i = 0; i < t->nkeys; i++)
		{
			params[i] = a->values[t->keyatts[i] - 1];
			nulls[i] = a->isnull[t->keyatts[i] - 1] ? 'n' : ' ';
		}
		ret = SPI_execute_plan(t->remove, params, nulls, false, 0);
		if (ret != SPI_OK_DELETE)
			elog(ERROR, "kyber: deleting a coalesced row of %s failed: %s", t->name, SPI_result_code_string(ret));
	}
}

/* Whether the write of its key before this one, if any, is done with, so that this one can be. */
static bool
goes_next(const Applied *writes, int i)
{
	int			p = writes[i].prev;

	return p < 0 || writes[p].state == W_WRITING || writes[p].state == W_WRITTEN || writes[p].state == W_DROPPED;
}

/* Whether a write is one to write with others: not tried before. */
static bool
goes_together(const Applied *writes, int i)
{
	return writes[i].state == W_WAITS && writes[i].tried == 0 && !writes[i].aside && goes_next(writes, i);
}

/* What one subtransaction writes: of the writes from `from` up to stop, those that go together, until its time is up, or the one at `from` alone. */
typedef struct WriteCall
{
	Applied    *writes;
	int			from;
	int			stop;
	bool		alone;
	TimestampTz until;
	int			first;			/* the first it wrote, or -1 */
	int			at;				/* where it got to */
	bool		writing;		/* it was in the write there, so an error is that write's */
} WriteCall;

static void
write_call(void *arg)
{
	WriteCall  *c = arg;
	ApplyGroup	g = {0};

	c->first = -1;
	c->writing = false;
	for (c->at = c->from; c->at < c->stop; c->at++)
	{
		Applied    *a = &c->writes[c->at];

		if (!c->alone && !goes_together(c->writes, c->at))
			continue;
		if (c->first >= 0 && GetCurrentTimestamp() >= c->until)
			break;
		if (c->first < 0)
			c->first = c->at;
		c->writing = true;
		kyber_box_next(a->table->name);
		/* Kept until the box has closed, which is where code that took no notice of its cancel can end the sweeper. */
		applying_rec = a->rec;
		start_group(&g, a);
		write_one(a);
		c->writing = false;
		a->state = W_WRITING;
	}
	end_group(&g);
}

/* Runs it in the sweeper's box, and says what became of its writes; those of one that failed wait as they did. */
static KyberBox
write_boxed(WriteCall *c, ErrorData **e)
{
	KyberBox	box = kyber_box_run(c->writes[c->from].table->name, write_call, c, e);
	int			i;

	applying_rec = NULL;
	if (box == KYBER_BOX_NOT_RUN)
		return box;
	for (i = c->from; i < c->stop && i <= c->at; i++)
		if (c->writes[i].state == W_WRITING)
			c->writes[i].state = box == KYBER_BOX_RAN ? W_WRITTEN : W_WAITS;
	/* The rollback put back the writers' settings and role; not their session's advisory locks. */
	if (box != KYBER_BOX_RAN)
		kyber_role_leftovers();
	return box;
}

/*
 * What becomes of a write that failed with nothing before it in its subtransaction. It is dropped,
 * unless it can pass: it waited for another session's lock, when it is tried again at each apply; or it
 * ran past its box, or met an error that passes, or a foreign key, as the row it needs may be one that
 * waits too, when it is tried again later each time, and the last KEY_TRIES times more at most. None is
 * dropped for how long it has waited.
 */
static void
judge_write(Applied *a, KyberBox box, const ErrorData *e)
{
	const char *why = MemoryContextStrdup(apply_cxt, e->message);

	if (box == KYBER_BOX_FAILED && e->sqlerrcode == ERRCODE_LOCK_NOT_AVAILABLE)
		keep_write(a, Max(a->tried, 1), why);
	else if (box != KYBER_BOX_FAILED || kyber_error_passes(e) || (e->sqlerrcode == ERRCODE_FOREIGN_KEY_VIOLATION && a->tried < KEY_TRIES))
		keep_write(a, a->tried + 1, why);
	else
		drop_write(a, why);
}

/*
 * Writes an owner's writes while its turn lasts. First those not tried before, as many in one
 * subtransaction as SLICE_MS takes. One that fails there takes those written before it back, which are
 * written again up to it, none more than twice for it, and it is set aside. Then those set aside, and
 * those kept before whose next try is due, each alone, so that they hold up none of the others.
 */
static void
write_all(Applied *writes, int n)
{
	TimestampTz now = GetCurrentTimestamp();
	WriteCall	c;
	ErrorData  *e;
	KyberBox	box;
	int			stop = n;
	int			i;

	memset(&c, 0, sizeof(c));
	c.writes = writes;
	for (;;)
	{
		while (c.from < stop && !goes_together(writes, c.from))
			c.from++;
		if (c.from >= stop)
		{
			if (stop == n)
				break;
			stop = n;
			continue;
		}
		c.stop = stop;
		/* Short of the turn's end, so that the writes it has time for are not taken back by it. */
		c.until = TimestampTzPlusMilliseconds(GetCurrentTimestamp(), Min(SLICE_MS, Max(kyber_turn_left() - 2 * APPLY_LOCK_MS, 0)));
		box = write_boxed(&c, &e);
		if (box == KYBER_BOX_NOT_RUN)
			return;
		if (box == KYBER_BOX_RAN)
		{
			c.from = c.at;
			continue;
		}
		if (!c.writing)
		{
			/* Between two writes, or after the last: none of them is at fault. */
			if (box == KYBER_BOX_FAILED)
				ReThrowError(e);
			return;
		}
		if (box != KYBER_BOX_CUT && c.at == c.first)
			judge_write(&writes[c.at], box, e);
		else
		{
			/* Counted as tried already, so that the next turn tries it alone too where this one ends first. */
			writes[c.at].aside = true;
			writes[c.at].rec->tries = 1;
		}
		FreeErrorData(e);
		if (box == KYBER_BOX_CUT)
			return;
		stop = c.at > c.from ? c.at : n;
	}
	c.alone = true;
	for (i = 0; i < n; i++)
	{
		if (writes[i].state != W_WAITS || !goes_next(writes, i) || !is_due(&writes[i], now))
			continue;
		c.from = i;
		c.stop = i + 1;
		box = write_boxed(&c, &e);
		if (box == KYBER_BOX_NOT_RUN)
			return;
		if (box == KYBER_BOX_RAN)
			continue;
		if (box == KYBER_BOX_FAILED && !c.writing)
			ReThrowError(e);
		if (box != KYBER_BOX_CUT)
			judge_write(&writes[i], box, e);
		FreeErrorData(e);
		if (box == KYBER_BOX_CUT)
			return;
	}
}

/* When the sweeper last logged a table's dropped or kept writes: each at most once a minute. */
typedef struct Logged
{
	Oid			relid;
	bool		kept;
	TimestampTz at;
} Logged;

static Logged logged[16];

static bool
log_due(Oid relid, bool kept)
{
	TimestampTz now = GetCurrentTimestamp();
	int			oldest = 0;
	int			i;

	for (i = 0; i < lengthof(logged); i++)
	{
		if (logged[i].relid == relid && logged[i].kept == kept && logged[i].at != 0)
		{
			if (!TimestampDifferenceExceeds(logged[i].at, now, 60 * 1000))
				return false;
			logged[i].at = now;
			return true;
		}
		if (logged[i].at < logged[oldest].at)
			oldest = i;
	}
	logged[oldest].relid = relid;
	logged[oldest].kept = kept;
	logged[oldest].at = now;
	return true;
}

/* Closes the tables an owner's transaction opened; at its error, whose rollback has closed them, only forgets them. */
static void
close_tables(bool rolled_back)
{
	HASH_SEQ_STATUS status;
	ApplyTable *t;

	hash_seq_init(&status, apply_tables);
	while ((t = hash_seq_search(&status)) != NULL)
	{
		if (t->rel != NULL && !rolled_back)
			table_close(t->rel, NoLock);
		t->rel = NULL;
	}
}

/* At an apply's end: logs what became of each table's writes, and puts back what the apply found of it. */
static void
end_tables(void)
{
	HASH_SEQ_STATUS status;
	ApplyTable *t;

	if (apply_tables == NULL)
		return;
	hash_seq_init(&status, apply_tables);
	while ((t = hash_seq_search(&status)) != NULL)
	{
		const char *name = t->name ? t->name : psprintf("the table of OID %u", t->relid);

		if (t->dropped > 0 && log_due(t->relid, false))
			ereport(LOG,
					(errmsg("kyber's sweeper dropped " UINT64_FORMAT " coalesced writes to %s: %s", t->dropped, name, t->why ? t->why : "refused"),
					 errdetail("A coalesced write that its table refuses when it is written is dropped, and counted in kyber.server().")));
		if (t->kept > 0 && log_due(t->relid, true))
			ereport(LOG,
					(errmsg("kyber's sweeper kept " UINT64_FORMAT " coalesced writes to %s for its next try: %s", t->kept, name, t->kept_why ? t->kept_why : "not yet"),
					 errdetail("A coalesced write that its table cannot take yet waits, and holds back no other key's.")));
		/* One gone, or not written for a thousand applies, gives back its statements: made again if it is written. */
		if (t->gone != NULL || applies - t->used > 1000)
		{
			Oid			relid = t->relid;

			forget_statements(t);
			(void) hash_search(apply_tables, &relid, HASH_REMOVE, NULL);
			continue;
		}
		t->opened = false;
		t->rel = NULL;
		t->busy = NULL;
		t->dropped = 0;
		t->why = NULL;
		t->kept = 0;
		t->kept_why = NULL;
	}
}

/* Marks what became of an owner's writes in their units: a write done with is read by no later apply. */
static void
settle_writes(ApplyOwner *o)
{
	uint64		written = 0;
	uint64		dropped = 0;
	int			i;

	for (i = 0; i < o->nread; i++)
	{
		Applied    *a = &o->writes[i];

		a->table->kept += a->state == W_KEPT;
		if (a->state == W_WAITS || a->state == W_KEPT)
			continue;
		written += a->state == W_WRITTEN;
		dropped += a->state == W_DROPPED;
		a->table->dropped += a->state == W_DROPPED;
		a->rec->kind = HELD_DONE;
		settled++;
	}
	if (written > 0)
		pg_atomic_add_fetch_u64(&co->applied, written);
	if (dropped > 0)
		pg_atomic_add_fetch_u64(&co->dropped, dropped);
}

/*
 * Writes an owner's writes in its turn, in a transaction of their own that waits for its flush, so that
 * nothing its tables' code leaves in one (deferred constraints, a cursor), nor an error that ends it,
 * is another owner's. Where it fails, its writes wait.
 */
static void
apply_owner(ApplyOwner *o)
{
	static TimestampTz failed_logged = 0;
	int			interrupts = InterruptHoldoffCount;
	int			cancels = QueryCancelHoldoffCount;

	o->tried = true;
	/* The variable itself, not the setting: it is read at each wait. */
	LockTimeout = APPLY_LOCK_MS;
	PG_TRY();
	{
		SetCurrentStatementStartTimestamp();
		StartTransactionCommand();
		MemoryContextSwitchTo(apply_cxt);
		kyber_tick_wait_for_flush();
		PushActiveSnapshot(GetTransactionSnapshot());
		if (SPI_connect() != SPI_OK_CONNECT)
			elog(ERROR, "kyber: SPI_connect failed");
		read_writes(o);
		chain_writes(o->writes, o->nread);
		write_all(o->writes, o->nread);
		SPI_finish();
		PopActiveSnapshot();
		close_tables(false);
		kyber_sweeper_commit();
		/* Committed: marked before anything can end the sweeper, whose next would else write them twice. */
		HOLD_INTERRUPTS();
		settle_writes(o);
		RESUME_INTERRUPTS();
	}
	PG_CATCH();
	{
		ErrorData  *e;

		/* The error zeroed both. */
		InterruptHoldoffCount = interrupts;
		QueryCancelHoldoffCount = cancels;
		MemoryContextSwitchTo(apply_cxt);
		e = CopyErrorData();
		FlushErrorState();
		AbortCurrentTransaction();
		kyber_role_leftovers();
		close_tables(true);
		if (TimestampDifferenceExceeds(failed_logged, GetCurrentTimestamp(), 60 * 1000))
		{
			failed_logged = GetCurrentTimestamp();
			ereport(LOG,
					(errmsg("kyber's sweeper could not write the coalesced writes of the role of OID %u's tables: %s", o->owner, e->message),
					 errdetail("It tries again in %d ms.", RETRY_MS)));
		}
	}
	PG_END_TRY();
	MemoryContextSwitchTo(apply_cxt);
}

/* Whether a unit still holds a write to try. */
static bool
unit_waits(int u)
{
	char	   *base = dsa_get_address(area, co->units[u].data);
	Size		offset = 0;

	while (offset < co->units[u].bytes)
	{
		HeldRecord *rec = (HeldRecord *) (base + offset);

		if (rec->kind == HELD_UPSERT || rec->kind == HELD_DELETE)
			return true;
		offset += rec->len;
	}
	return false;
}

/* When an owner's writes that wait are next to be tried, by a turn of every owner's or, for a late one, of its own; DT_NOEND for none. */
static TimestampTz
owner_due(const ApplyOwner *o, TimestampTz now)
{
	TimestampTz due = o->due;
	TimestampTz rests = kyber_owner_rests_until(o->owner);
	TimestampTz late = kyber_writes_late_until(o->owner);
	int			i;

	if (o->tried)
	{
		due = o->more ? now : DT_NOEND;
		for (i = 0; i < o->n && !o->more; i++)
			if (o->writes[i].rec->kind != HELD_DONE)
				due = Min(due, Max(next_try(o->writes[i].rec, o->writes[i].unit), TimestampTzPlusMilliseconds(now, RETRY_MS)));
	}
	if (rests != 0 && due != DT_NOEND)
		return Max(due, rests);
	if (late == 0)
		return due;
	kyber_late_writes_due(o->owner, due);
	return due == DT_NOEND ? due : late;
}

/*
 * Writes the sweeper's queue, each owner of tables' writes in a turn of its own (apply_owner), once the
 * first of them is due: every owner's but those that are late with them (KYBER_APPLY_DUE), or one late
 * owner's, in the turn the sweeper began for it (KYBER_APPLY_LATE). An owner whose code ended a sweeper
 * has none until its rest ends. At the sweeper's end all that it can, due or not (KYBER_APPLY_ALL): the
 * late owners' after the others', then those of owners that rest, and no further owner's after `until`.
 * Returns whether any write waits.
 */
bool
kyber_coalesce_apply(KyberApply which, Oid late, TimestampTz until)
{
	static TimestampTz failed_logged = 0;
	TimestampTz now = GetCurrentTimestamp();
	TimestampTz due = DT_NOEND;
	CoalesceQueue *q;
	ApplyOwner *owners = NULL;
	volatile int nowners = -1;
	int			interrupts = InterruptHoldoffCount;
	int			cancels = QueryCancelHoldoffCount;
	MemoryContext old = CurrentMemoryContext;
	int			head;
	int			done_head = -1;
	int			done_tail = -1;
	int			back_head = -1;
	int			back_tail = -1;
	int			next;
	int			rank;
	int			i;

	if (co == NULL || my_queue < 0)
		return false;
	/* Made before the queue is taken, which nothing may then leave out of reach. */
	if (apply_cxt == NULL)
		apply_cxt = AllocSetContextCreate(TopMemoryContext, "kyber coalesced apply", ALLOCSET_DEFAULT_SIZES);
	last_apply = which == KYBER_APPLY_ALL;
	q = &co->queues[my_queue];
	SpinLockAcquire(&co->mutex);
	head = which == KYBER_APPLY_DUE && q->due > now ? -1 : q->head;
	if (head >= 0)
	{
		taken_head = head;
		taken_tail = q->tail;
		q->head = -1;
		q->tail = -1;
		q->due = 0;
	}
	SpinLockRelease(&co->mutex);
	if (head < 0)
		return false;
	/*
	 * From here until its units are freed or back in the queue, only this process can reach them: an
	 * error is caught, or else ends the sweeper, whose exit puts them back (kyber_coalesce_abandon).
	 */
	applies++;
	MemoryContextSwitchTo(apply_cxt);
	PG_TRY();
	{
		nowners = index_writes(head, which, late, &owners);
	}
	PG_CATCH();
	{
		ErrorData  *e;

		/* The error zeroed both. */
		InterruptHoldoffCount = interrupts;
		QueryCancelHoldoffCount = cancels;
		MemoryContextSwitchTo(apply_cxt);
		e = CopyErrorData();
		FlushErrorState();
		AbortCurrentTransaction();
		if (TimestampDifferenceExceeds(failed_logged, GetCurrentTimestamp(), 60 * 1000))
		{
			failed_logged = GetCurrentTimestamp();
			ereport(LOG,
					(errmsg("kyber's sweeper could not read this database's coalesced writes: %s", e->message),
					 errdetail("It tries again in %d ms.", RETRY_MS)));
		}
	}
	PG_END_TRY();
	MemoryContextSwitchTo(apply_cxt);
	for (rank = 0; rank < 3; rank++)
		for (i = 0; i < nowners; i++)
		{
			ApplyOwner *o = &owners[i];
			int			w;

			if (!o->served || o->tried || (which == KYBER_APPLY_ALL && GetCurrentTimestamp() >= until))
				continue;
			if (!OidIsValid(o->owner))
			{
				for (w = 0; w < o->n; w++)
					drop_write(&o->writes[w], o->writes[w].table->gone);
				o->nread = o->n;
				o->tried = true;
				settle_writes(o);
				continue;
			}
			if (rank < (kyber_owner_rests_until(o->owner) != 0 ? 2 : which != KYBER_APPLY_LATE && kyber_writes_late_until(o->owner) != 0 ? 1 : 0))
				continue;
			if (which != KYBER_APPLY_LATE)
				kyber_turn_begin(o->owner, which == KYBER_APPLY_ALL ? KYBER_BOX_MS : KYBER_OWNER_SHARE_MS);
			apply_owner(o);
			if (kyber_turn_over())
			{
				o->more = true;
				if (which == KYBER_APPLY_DUE)
					kyber_writes_made_late(o->owner);
			}
		}
	end_tables();
	now = GetCurrentTimestamp();
	for (i = 0; i < nowners; i++)
		due = Min(due, owner_due(&owners[i], now));
	if (nowners < 0)
		due = TimestampTzPlusMilliseconds(now, RETRY_MS);
	MemoryContextSwitchTo(old);
	MemoryContextReset(apply_cxt);
	/* A write done with leaves its unit: a unit with none left goes, and one that holds any goes back, at the head, ahead of what committed since. */
	for (i = head; i >= 0; i = next)
	{
		bool		waits = nowners < 0 || unit_waits(i);
		int		   *tail = waits ? &back_tail : &done_tail;

		next = co->units[i].next;
		co->units[i].next = -1;
		if (*tail >= 0)
			co->units[*tail].next = i;
		else if (waits)
			back_head = i;
		else
			done_head = i;
		*tail = i;
	}
	/* Nothing from here on raises. */
	taken_head = -1;
	if (back_head >= 0)
	{
		SpinLockAcquire(&co->mutex);
		co->units[back_tail].next = q->head;
		if (q->head < 0)
			q->tail = back_tail;
		q->head = back_head;
		if (q->due == 0 || due < q->due)
			q->due = due;
		SpinLockRelease(&co->mutex);
	}
	free_units(done_head);
	return back_head >= 0;
}

/* How many writes this process has settled: written, dropped, or replaced by a newer. */
uint64
kyber_coalesce_settled(void)
{
	return settled;
}

/*
 * At the sweeper's exit, after its transaction's abort: the units an apply had taken go back to the head of the
 * queue, for the next sweeper, which the launcher starts. Where drop_current is set, the write whose code ended the
 * sweeper is dropped first, and counted: it would end every sweeper that wrote it. Plain stores under the mutex, and
 * the area stays mapped until the process's last exit callbacks.
 */
void
kyber_coalesce_abandon(bool drop_current)
{
	CoalesceQueue *q;
	TimestampTz now = GetCurrentTimestamp();

	if (co == NULL || my_queue < 0 || taken_head < 0)
		return;
	if (drop_current && applying_rec != NULL)
	{
		applying_rec->kind = HELD_DONE;
		pg_atomic_add_fetch_u64(&co->dropped, 1);
	}
	q = &co->queues[my_queue];
	SpinLockAcquire(&co->mutex);
	co->units[taken_tail].next = q->head;
	if (q->head < 0)
		q->tail = taken_tail;
	q->head = taken_head;
	q->due = now;
	taken_head = -1;
	SpinLockRelease(&co->mutex);
}

/*
 * Whether the sweeper has kept so much for good that it should end, and the next start afresh: the
 * names of the custom settings its writers set, and the search paths they set, which Postgres
 * keeps for a process's life.
 */
bool
kyber_coalesce_recycle(void)
{
	static Size baseline = 0;
	Size		now = MemoryContextMemAllocated(TopMemoryContext, true);

	if (baseline == 0)
		baseline = now;
	return now > baseline + (Size) 64 * 1024 * 1024;
}

/* kyber.server()'s "coalesced": the bytes waiting, and the writes written and dropped since the server started. */
void
kyber_coalesce_json(StringInfo s)
{
	if (co == NULL)
		return;
	appendStringInfo(s, ",\"coalesced\":{\"waiting\":" UINT64_FORMAT ",\"written\":" UINT64_FORMAT ",\"dropped\":" UINT64_FORMAT "}",
					 pg_atomic_read_u64(&co->bytes), pg_atomic_read_u64(&co->applied), pg_atomic_read_u64(&co->dropped));
}
