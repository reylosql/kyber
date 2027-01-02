/*
 * Expiry by time, and the processes that keep it: a table's owner names a timestamptz column, and
 * kyber's sweeper for that database deletes each row once its time has passed. Connections as rows
 * ride on it: a proxy's row ends at its expires_at, which its renewals move on, and the deletes
 * cascade through its connections to the rows that reference them.
 *
 *   kyber.expiry(regclass, name) -> name    names the column; null ends it
 *   kyber.expiry(regclass, name, boolean)   the same of a table with rows past that time already, which go too
 *   kyber.connection_id() -> uuid           the connection kyber.connection's token names
 *
 * A launcher, one background worker for the server connected to no database, starts a sweeper for
 * each database with work: the first launcher after the server's start asks every database that takes
 * connections, and a commit that adds a row to kyber.expirations or kyber.proxies, or queues coalesced
 * writes (coalesce.c), asks for its own. It ends once no database has any, and the next commit that
 * brings some starts another. A sweeper deletes as each table's owner, every kyber.sweep_interval, each
 * table in a transaction of its own, writes its database's coalesced writes too, and ends once its
 * database has no work. No owner's tables, slow or locked, hold another's up for long. Its deletes are
 * ordinary commits, which live queries see as they see any other.
 *
 * There are places for kyber.max_databases sweepers, or as many as max_worker_processes leaves. Where
 * more databases have work, they take turns (give_places).
 */
#include "postgres.h"

#include "access/genam.h"
#include "access/heapam.h"
#include "access/htup_details.h"
#include "access/table.h"
#include "access/tableam.h"
#include "access/xact.h"
#include "access/xlog.h"
#include "catalog/catalog.h"
#include "catalog/dependency.h"
#include "catalog/index.h"
#include "catalog/namespace.h"
#include "catalog/pg_am.h"
#include "catalog/pg_class.h"
#include "catalog/pg_database.h"
#include "catalog/pg_index.h"
#include "catalog/pg_inherits.h"
#include "catalog/pg_type.h"
#include "commands/dbcommands.h"
#include "commands/defrem.h"
#include "commands/event_trigger.h"
#include "commands/extension.h"
#include "commands/trigger.h"
#include "common/cryptohash.h"
#include "common/sha2.h"
#include "executor/spi.h"
#include "fmgr.h"
#include "miscadmin.h"
#include "nodes/parsenodes.h"
#include "parser/parse_func.h"
#include "pgstat.h"
#include "postmaster/bgworker.h"
#include "postmaster/interrupt.h"
#include "storage/ipc.h"
#include "storage/latch.h"
#include "storage/lmgr.h"
/* LockReleaseSession: lmgr.h includes lock.h only before 19. */
#include "storage/lock.h"
#include "storage/lwlock.h"
#include "storage/proc.h"
#include "storage/shmem.h"
#include "storage/spin.h"
#include "tcop/tcopprot.h"
#include "tcop/utility.h"
#include "utils/acl.h"
#include "utils/array.h"
#include "utils/builtins.h"
#include "utils/fmgroids.h"
#include "utils/guc.h"
#include "utils/inval.h"
#include "utils/lsyscache.h"
#include "utils/memutils.h"
#include "utils/rel.h"
#include "utils/snapmgr.h"
#include "utils/syscache.h"
#include "utils/timeout.h"
#include "utils/timestamp.h"
#include "utils/uuid.h"

#include "kyber.h"

/* How long a sweeper the postmaster was asked for may take to connect before it is taken as failed. */
#define SWEEPER_START_MS 10000
/* How long after a sweeper that ended with work left the launcher starts the next: without a pause, one that kept ending cost a process every 5 ms. */
#define SWEEPER_AGAIN_MS 1000
/* How many rows in a row whose deletes meet another session's lock end a sweep's pass over a table. */
#define LOCKED_IN_A_ROW 10
/* How long a delete of many rows waits for a lock, in ms, and one of a few rows or a read. */
#define LOCK_WAIT_MS 100
#define LOCK_LOOK_MS 1
/* Where databases take turns: how often a sweeper is asked for its place, and how long they do before the launcher logs it. */
#define HAND_ON_MS 100
#define TURNS_LOG_MS 10000
/* How long after a launcher was asked for the next is, had it not come up; and after there was no worker for one. */
#define LAUNCHER_START_MS 10000
#define LAUNCHER_AGAIN_MS 1000
/*
 * How long after a server's start its first launcher asks every database for work from before it. That
 * takes a process in each, and the server may have started for a session that waits: with one processor
 * and 12 databases, asking at once made that session's first answer 40 ms later.
 */
#define FIRST_LOOK_MS 1000
/* How long after a sweeper that ended before it had connected the next starts, at most: the pause doubles from SWEEPER_AGAIN_MS. */
#define SWEEPER_AGAIN_MAX_MS 60000
/* How many sweepers in a row end before they connected for a database not known to have work to be let go. */
#define SWEEPER_TRIES 5
/* How often the launcher looks again at a database a statement needs to itself. */
#define HELD_LOOK_MS 100
/* How long a statement that needs its database empty holds sweepers off, at most, and waits for one to end. */
#define HOLD_MARK_MS 60000
#define HOLD_WAIT_MS 10000
/*
 * How long a sweeper that ends goes on writing the coalesced writes it holds: for a statement that
 * needs the database empty, after which they wait in shared memory for the next sweeper, and at a
 * SIGTERM, which may be the server's end, and theirs.
 */
#define LAST_HELD_MS 5000
#define LAST_TERM_MS 20000
/*
 * How many expired rows of a table a sweep reads at once at the least, the newest first, once a delete
 * of them all did not do; and how many deletes it spends on finding the rows that refuse, and on trying
 * again those due. The next sweep goes on from where it stopped.
 */
#define SWEEP_ROWS 1000
/* How long a delete of a block of them is to take, and the most rows in one. */
#define SWEEP_BLOCK_MS 100
#define SWEEP_BLOCK_MAX 16384
/* How long a row that refused waits before it is tried again, at most, in seconds: it doubles from one at each refusal. */
#define HELD_WAIT_MAX 60
/* How many rows that refused a table remembers, and the sweeper across its tables; one past either is found again at each sweep. */
#define HELD_TABLE_MAX 10000
#define HELD_MAX 100000

/*
 * What one role's code may take from the others. The sweeper is one process for every role of its
 * database, and its statements run their code: a table's triggers, the actions of the foreign keys
 * that reference its rows and their tables' triggers, a coalesced write's triggers.
 *
 * - One statement has KYBER_BOX_MS (kyber_box_run). Past it, it is canceled, and its code cannot catch
 *   that cancel and go on (resend_cancel). A row whose delete alone takes longer is deleted by a
 *   process of its own (LongRow), and a coalesced write that does is tried again, later each time
 *   (coalesce.c).
 * - An owner of tables has KYBER_OWNER_SHARE_MS of a round for the deletes of its expiring tables, and
 *   as much for its coalesced writes, however many it has. One that takes all of either is late with
 *   it for LATE_MS: late owners go after every other, one of them a round, for one box's time.
 *   kyber.proxies, whose rows are every role's, is never late, and has a box's time a round.
 * - Nothing that code sets ends the sweeper: neither exit_on_error nor transaction_timeout can be set
 *   in it (kyber_settings_may_end_session). Code in C, and PL/Tcl's `elog FATAL`, can end it still. The
 *   next sweeper then runs none of that owner's for OWNER_REST_MIN seconds, and for twice as long each
 *   time it happens again.
 */
/* How long after its cancel code that has not ended is ended with the sweeper: code in C can take no notice of one. */
#define SWEEP_GRACE_MS 1000
/* The least a statement is given: a turn with less left ends. */
#define SWEEP_BOX_MIN_MS 10
/* How many of a table's newest rows are tried alone once a delete of them all did not end in its time, as one of them may be what is slow. */
#define SWEEP_SEEK 100
#define LATE_MS 30000
/* How many are known as late at once; past it, the one that stops being late first gives way. */
#define LATE_MAX 64
#define OWNER_REST_MIN 60
#define OWNER_REST_MAX 3600
/* How many owners that rest a sweeper tells the next of; past it, the one due first gives way. */
#define OWNER_RESTS 32
/*
 * How long the process a slow row gets may take: the row's first LONG_ROW_MS, so that one whose delete
 * never ends keeps another owner's waiting no longer, and any later one LONG_ROW_MAX_MS. Before each
 * later one the row waits LONG_ROW_REST times as long as its last ran, LONG_WAIT_MAX seconds at most:
 * while one runs, its transaction keeps VACUUM from what was deleted since, in this database, and a
 * worker that starts in any from its replication slot. How often one starts, at most.
 */
#define LONG_ROW_MS 60000
#define LONG_ROW_MAX_MS 600000
#define LONG_ROW_REST 10
#define LONG_WAIT_MAX 3600
#define LONG_ROW_EVERY_MS 1000

/* How many databases commits may ask for between two looks of the launcher; past them it asks every one. */
#define ASKED_MAX 128
/* How many statements at once may hold databases' sweepers off (hold_sweeper). */
#define HOLDS_MAX 32
/* How many slow rows the server keeps count of (LongDelete). */
#define LONG_DELETES 32
/* How many tables part way through a pass a sweeper tells the next of. */
#define NOTED_CURSORS 8
/* And of how many things it logged, the last ones: where there are more, the next logs nothing else of that kind while any of the rest is under a minute old. */
#define NOTED_LOGS 16
/* And of how many slow rows that wait for a process of their own, one of each owner. */
#define NOTED_SLOW 8

/* An owner whose code ended a sweeper: none of it runs until it is due. InvalidOid is kyber.proxies (Expiring.owner). */
typedef struct OwnerRest
{
	Oid			owner;
	int32		wait;			/* seconds; 0 for an empty place */
	TimestampTz due;
} OwnerRest;

/* How a table's sweep goes on where a delete of all its expired rows did not do. */
typedef enum SweepPass
{
	PASS_BLOCKS,				/* in blocks, from the newest each time: a row tried is gone, or held */
	PASS_ORDER,					/* in blocks, from the last tried: more refused than there was room to hold */
	PASS_LOCKED,				/* a row at a time past those another session holds locked, from the last tried; a delete of them all comes first */
} SweepPass;

/*
 * Where a table's deletes go on from at its next sweep: how, and with how many rows at a time; and for
 * a pass that goes on from the last row tried, that row, by its time, its partition and its place, the
 * order the rows are tried in. A pass that has reached the oldest is over, and the next sweep deletes
 * them all again. Kept for the tables part way through, and only while they expire.
 */
typedef struct SweepCursor
{
	Oid			relid;
	SweepPass	pass;
	bool		top;			/* from the newest: no row tried yet */
	TimestampTz at;
	Oid			tableoid;
	ItemPointerData tid;
	int			block;			/* how many rows it tries together next */
	int			wary;			/* through how many more rows its blocks do not grow, as one of them may be slow */
} SweepCursor;

/* What a sweeper logged, of what (KyberSweepLog), and when. */
typedef struct LoggedOnce
{
	KyberSweepLog what;
	Oid			of;
	TimestampTz at;
} LoggedOnce;

/* A row whose delete alone takes longer than the sweeper gives one (LongRow): its table, its partition, its place and its version. */
typedef struct SlowRow
{
	Oid			relid;
	Oid			tableoid;
	TransactionId xmin;
	ItemPointerData tid;
	uint16		wait;			/* seconds (HeldRow.wait) */
	TimestampTz due;			/* when it is tried next */
} SlowRow;

/*
 * What a sweeper leaves for the next of its database, where it ends with work left: all that it keeps
 * from one round to the next, but for the rows that refused, which the next finds again, and the owners
 * that are late, which are late again after a turn.
 */
typedef struct SweepNotes
{
	OwnerRest	rests[OWNER_RESTS];
	int			ncursors;
	SweepCursor cursors[NOTED_CURSORS];
	int			nlogged;
	LoggedOnce	logged[NOTED_LOGS]; /* the last it logged */
	TimestampTz quiet[KYBER_LOG_KINDS]; /* until when it logs only those of a kind, as there were more */
	uint64		late_last;		/* the owner whose turn as a late one was last: they take turns, */
	Oid			long_owner;		/* as do those with slow rows, and whose had the last process of its own */
	int			nslow;
	SlowRow		slow[NOTED_SLOW];	/* those that wait for one: a turn may have the time to find one owner's and no other's */
} SweepNotes;

/*
 * A place for a sweeper, of which there are kyber.max_databases. The launcher alone gives a free one to
 * a database and takes back one whose sweeper has ended; between the two the sweeper has it.
 */
typedef struct SweepSlot
{
	Oid			dboid;			/* InvalidOid: free */
	bool		starting;		/* asked of the postmaster, not yet running */
	pid_t		pid;			/* the sweeper's, while it runs */
	Latch	   *latch;
	bool		wanted;			/* a commit asked for the database's expiring rows or proxies since its sweeper last began a sweep */
	bool		hand_on;		/* another database is due and has no place: the sweeper gives up this one once it has swept */
	bool		ended;			/* the sweeper is gone, and the launcher is to take the place back */
	bool		has_work;		/* its database is known to have some (Waiting) */
	bool		left;			/* and left work, for a next one: */
	TimestampTz due;			/* whose turn comes then, */
	TimestampTz not_before;		/* and which starts no earlier */
	TimestampTz started_at;
	int			failed;			/* how many in a row ended before they had connected */
	uint64		swept;			/* rows its sweeper has deleted since it started */
	SweepNotes	notes;
} SweepSlot;

/* A database a statement needs to itself (hold_sweeper): none of its sweepers starts, and one that runs ends. */
typedef struct SweepHold
{
	Oid			dboid;
	int			pid;			/* the statement's backend */
	TimestampTz until;
} SweepHold;

/*
 * A slow row whose delete has a process of its own (LongRow), or had one and waits for the next. The
 * process may outlive the sweeper that asked for it, whose place another database needs, and what
 * became of it is here for the database's next.
 */
typedef struct LongDelete
{
	Oid			dboid;			/* InvalidOid: free */
	SlowRow		row;
	NameData	attname;		/* the column it expired by */
	bool		running;		/* a process was asked for, and has not ended */
	bool		gone;			/* it deleted the row, or found it gone */
	bool		stopped;		/* it was told to end: the row's table no longer expires by that column, or its database takes no sweeper */
	pid_t		pid;			/* its process's, while it runs */
	TimestampTz started_at;
} LongDelete;

typedef struct KyberSweep
{
	slock_t		mutex;
	Latch	   *launcher;		/* the launcher's, while it runs */
	bool		launcher_due;	/* there may be work, and no launcher runs: the next transaction to commit asks for one (ask_launcher) */
	TimestampTz launcher_not_before;	/* and not before then: one was just asked for */
	TimestampTz launcher_refused;	/* when it was last logged that there was no worker for one */
	bool		launched;		/* a launcher has come up since the server's start */
	TimestampTz rescan_at;		/* when every database is to be asked whether it has work: DT_NOBEGIN for at once, DT_NOEND for never */
	bool		queued;			/* coalesced writes were queued since the launcher last read their queues */
	bool		prepared_opens; /* a transaction prepared since the server's start opens a database to sweepers */
	int			nasked;
	Oid			asked[ASKED_MAX];	/* databases with no place whose expiring rows or proxies a commit asked for */
	int			nholds;
	SweepHold	holds[HOLDS_MAX];
	LongDelete	longs[LONG_DELETES];
	SweepSlot	slots[FLEXIBLE_ARRAY_MEMBER];	/* kyber.max_databases of them */
} KyberSweep;

#define KYBER_SWEEP_SIZE() add_size(offsetof(KyberSweep, slots), mul_size(kyber_max_databases, sizeof(SweepSlot)))

static KyberSweep *sweep = NULL;

static int	kyber_sweep_interval = 100;
static char *connection_token = NULL;

/* This transaction added a row of kyber.expirations or kyber.proxies: at its commit, its database wants a sweeper. */
static bool sweep_poke = false;
/* Databases this transaction made, or opened to connections, which can hold work no commit of theirs asked about: asked at its commit. */
static List *probe_dbs = NIL;
/* How many databases this transaction's statements hold (SweepHold): let go at its end, when what they did is committed or undone. */
static int	holding = 0;

static ProcessUtility_hook_type prev_process_utility = NULL;
#if PG_VERSION_NUM >= 150000
static shmem_request_hook_type prev_shmem_request = NULL;
#endif
static shmem_startup_hook_type prev_shmem_startup = NULL;

PGDLLEXPORT void kyber_launcher_main(Datum arg);
PGDLLEXPORT void kyber_sweeper_main(Datum arg);
PGDLLEXPORT void kyber_long_row_main(Datum arg);

#if PG_VERSION_NUM >= 150000
static void
sweep_shmem_request(void)
{
	if (prev_shmem_request)
		prev_shmem_request();
	RequestAddinShmemSpace(MAXALIGN(KYBER_SWEEP_SIZE()));
}
#endif

static void
sweep_shmem_startup(void)
{
	/* The postmaster's, which makes shared memory again after a backend crashes. */
	static bool made = false;
	bool		found;

	if (prev_shmem_startup)
		prev_shmem_startup();
	LWLockAcquire(AddinShmemInitLock, LW_EXCLUSIVE);
	sweep = ShmemInitStruct("kyber sweepers", KYBER_SWEEP_SIZE(), &found);
	if (!found)
	{
		memset(sweep, 0, KYBER_SWEEP_SIZE());
		SpinLockInit(&sweep->mutex);
		/* The first launcher sets it, for work from before. */
		sweep->rescan_at = DT_NOEND;
		/* At the server's start the postmaster starts the launcher kyber_sweep_init registered. After a crash that one may have ended long since, and the next commit asks for another. */
		if (made)
			sweep->launcher_due = true;
		else
			sweep->launcher_not_before = TimestampTzPlusMilliseconds(GetCurrentTimestamp(), LAUNCHER_START_MS);
		made = true;
	}
	LWLockRelease(AddinShmemInitLock);
}

/* ---------- asking for a sweeper */

/* A database's place, or NULL. Under the mutex. */
static SweepSlot *
find_slot(Oid dboid)
{
	int			i;

	for (i = 0; i < kyber_max_databases; i++)
		if (sweep->slots[i].dboid == dboid)
			return &sweep->slots[i];
	return NULL;
}

static void
launcher_worker(BackgroundWorker *w)
{
	memset(w, 0, sizeof(*w));
	snprintf(w->bgw_name, BGW_MAXLEN, "kyber launcher");
	snprintf(w->bgw_type, BGW_MAXLEN, "kyber launcher");
	w->bgw_flags = BGWORKER_SHMEM_ACCESS | BGWORKER_BACKEND_DATABASE_CONNECTION;
	/* A standby deletes nothing; once promoted, it starts. */
	w->bgw_start_time = BgWorkerStart_RecoveryFinished;
	w->bgw_restart_time = 5;
	snprintf(w->bgw_library_name, BGW_MAXLEN, "kyber");
	snprintf(w->bgw_function_name, BGW_MAXLEN, "kyber_launcher_main");
}

/*
 * Asks the postmaster for the launcher, which ends while no database has work, where one is due. At
 * each commit on the server, where nothing may fail: with no worker to be had it stays due, and a later
 * commit asks again. The flag is read with no lock, as nearly every commit finds it unset. One asked for
 * while another starts finds that one at its own start, and ends (kyber_launcher_main).
 */
static void
ask_launcher(void)
{
	TimestampTz now;
	BackgroundWorker w;
	bool		ask = false;
	bool		logs = false;

	/* One asked for on a standby would hold a worker until its promotion. */
	if (!sweep->launcher_due || !IsUnderPostmaster || RecoveryInProgress())
		return;
	now = GetCurrentTimestamp();
	SpinLockAcquire(&sweep->mutex);
	if (sweep->launcher != NULL)
		sweep->launcher_due = false;
	else if (sweep->launcher_due && now >= sweep->launcher_not_before)
	{
		ask = true;
		sweep->launcher_due = false;
		sweep->launcher_not_before = TimestampTzPlusMilliseconds(now, LAUNCHER_START_MS);
	}
	SpinLockRelease(&sweep->mutex);
	if (!ask)
		return;
	launcher_worker(&w);
	if (RegisterDynamicBackgroundWorker(&w, NULL))
		return;
	SpinLockAcquire(&sweep->mutex);
	sweep->launcher_due = true;
	sweep->launcher_not_before = TimestampTzPlusMilliseconds(now, LAUNCHER_AGAIN_MS);
	if (now - sweep->launcher_refused > 60 * USECS_PER_SEC)
	{
		logs = true;
		sweep->launcher_refused = now;
	}
	SpinLockRelease(&sweep->mutex);
	if (logs)
		ereport(LOG,
				(errcode(ERRCODE_CONFIGURATION_LIMIT_EXCEEDED),
				 errmsg("could not start kyber's launcher: every worker max_worker_processes (%d) allows is in use", max_worker_processes),
				 errdetail("Rows whose time has passed, proxies that lapsed and coalesced writes wait until it starts."),
				 errhint("Raise max_worker_processes and restart: the launcher takes one worker, and each database's sweeper another.")));
}

/*
 * Has a database's sweeper look at its work, or the launcher start one: at its expiring rows and
 * proxies, or else at its coalesced writes, whose queue says when they are due. Called at commit, where
 * nothing may fail: past ASKED_MAX databases that wait for the launcher to look, it asks every one.
 */
static void
want_sweeper(Oid dboid, bool rows)
{
	SweepSlot  *slot;
	Latch	   *latch;
	int			i;

	SpinLockAcquire(&sweep->mutex);
	slot = find_slot(dboid);
	if (slot != NULL && rows)
		slot->wanted = true;
	latch = slot != NULL ? slot->latch : NULL;
	/* None runs, though one may be starting, or have just ended: the launcher sees to it. */
	if (latch == NULL)
	{
		if (!rows)
			sweep->queued = true;
		else if (slot == NULL)
		{
			for (i = 0; i < sweep->nasked && sweep->asked[i] != dboid; i++)
				;
			if (i == ASKED_MAX)
				sweep->rescan_at = DT_NOBEGIN;
			else if (i == sweep->nasked)
				sweep->asked[sweep->nasked++] = dboid;
		}
		latch = sweep->launcher;
		if (latch == NULL)
			sweep->launcher_due = true;
	}
	SpinLockRelease(&sweep->mutex);
	if (latch)
		SetLatch(latch);
}

/* For a commit that queued the coalesced writes of its database that are due first (coalesce.c). */
void
kyber_want_sweeper(Oid dboid)
{
	if (sweep == NULL)
		return;
	want_sweeper(dboid, false);
	ask_launcher();
}

/* Has the launcher ask every database, for a commit that can have brought any of them work. */
static void
want_every_sweeper(void)
{
	Latch	   *latch;

	SpinLockAcquire(&sweep->mutex);
	sweep->rescan_at = DT_NOBEGIN;
	latch = sweep->launcher;
	if (latch == NULL)
		sweep->launcher_due = true;
	SpinLockRelease(&sweep->mutex);
	if (latch)
		SetLatch(latch);
}

/* A table whose rows expire. */
typedef struct Expiring
{
	Oid			relid;
	Oid			owner;			/* whose share its deletes take; InvalidOid for kyber.proxies, whose deletes run the code of every table that references kyber's */
	NameData	attname;
} Expiring;

static bool has_rows(Oid relid);
static bool scan_expirations(MemoryContext cxt, Expiring **found, int *n, Oid *proxies);
static void let_held_go(void);
static void check_index_drop(DropStmt *stmt);

static void
sweep_xact_callback(XactEvent event, void *arg)
{
	switch (event)
	{
		case XACT_EVENT_COMMIT:
			{
				ListCell   *lc;

				if (sweep_poke)
					want_sweeper(MyDatabaseId, true);
				foreach(lc, probe_dbs)
					want_sweeper(lfirst_oid(lc), true);
			}
			let_held_go();
			ask_launcher();
			sweep_poke = false;
			probe_dbs = NIL;
			break;
		case XACT_EVENT_ABORT:
		case XACT_EVENT_PREPARE:
			/* What it brings its own database, COMMIT PREPARED looks up (database_expires); not which other it opens. */
			if (event == XACT_EVENT_PREPARE && probe_dbs != NIL)
			{
				SpinLockAcquire(&sweep->mutex);
				sweep->prepared_opens = true;
				SpinLockRelease(&sweep->mutex);
			}
			let_held_go();
			sweep_poke = false;
			probe_dbs = NIL;
			break;
		default:
			break;
	}
}

PG_FUNCTION_INFO_V1(kyber_sweep_wanted);

/*
 * A statement trigger on kyber.expirations and kyber.proxies: their rows are a sweeper's work, a
 * restored dump's among them. Without the preload, which runs the sweepers, the rows wait for one: a
 * dump restores into any server, and kyber.expiry and kyber.open_proxy are what refuse.
 */
Datum
kyber_sweep_wanted(PG_FUNCTION_ARGS)
{
	if (!CALLED_AS_TRIGGER(fcinfo))
		ereport(ERROR, (errcode(ERRCODE_E_R_I_E_TRIGGER_PROTOCOL_VIOLATED), errmsg("kyber.sweep_wanted is called as a trigger only")));
	if (sweep != NULL)
		sweep_poke = true;
	return PointerGetDatum(NULL);
}

PG_FUNCTION_INFO_V1(kyber_need_sweeper);

/* Refuses unless kyber is preloaded: a proxy lapses only when a sweeper deletes it. */
Datum
kyber_need_sweeper(PG_FUNCTION_ARGS)
{
	if (sweep == NULL)
		ereport(ERROR,
				(errcode(ERRCODE_OBJECT_NOT_IN_PREREQUISITE_STATE),
				 errmsg("expiry and connections need kyber in shared_preload_libraries"),
				 errdetail("A background worker deletes what has expired, and it runs only when kyber is preloaded."),
				 errhint("Add kyber to shared_preload_libraries and restart the server.")));
	PG_RETURN_VOID();
}

/* Whether a statement holds a database's sweeper off. Under the mutex. */
static bool
is_held(Oid dboid, TimestampTz now)
{
	int			i;

	for (i = 0; i < sweep->nholds; i++)
		if (sweep->holds[i].dboid == dboid && sweep->holds[i].until > now)
			return true;
	return false;
}

/*
 * Holds a database's sweeper off for a statement that needs the database to itself: DROP DATABASE,
 * CREATE DATABASE … TEMPLATE, ALTER DATABASE … RENAME and … SET TABLESPACE each refuse a database
 * another session is in, and a sweeper is one. False where there is nothing to hold. The hold lapses
 * by itself after HOLD_MARK_MS: by then the statement has the database's lock, which the launcher looks
 * for before it starts a sweeper.
 */
static bool
hold_sweeper(const char *name, Oid *held_db)
{
	Oid			dboid = get_database_oid(name, true);
	TimestampTz now = GetCurrentTimestamp();
	bool		held;

	if (!OidIsValid(dboid))
		return false;
	/* Only a role the statement could succeed for: no other may stop a database's sweeper. */
#if PG_VERSION_NUM >= 160000
	if (!object_ownercheck(DatabaseRelationId, dboid, GetUserId()))
		return false;
#else
	if (!pg_database_ownercheck(dboid, GetUserId()))
		return false;
#endif
	SpinLockAcquire(&sweep->mutex);
	held = sweep->nholds < HOLDS_MAX;
	if (held)
	{
		SweepHold  *h = &sweep->holds[sweep->nholds++];

		h->dboid = dboid;
		h->pid = MyProcPid;
		h->until = TimestampTzPlusMilliseconds(now, HOLD_MARK_MS);
		holding++;
	}
	SpinLockRelease(&sweep->mutex);
	*held_db = dboid;
	return held;
}

/* Ends a held database's sweeper, and the process of its slow row, and waits up to HOLD_WAIT_MS for them to go. One that only starts finds the hold, and ends by itself. */
static void
wait_sweeper(Oid dboid)
{
	int			waited = 0;

	while (waited < HOLD_WAIT_MS)
	{
		SweepSlot  *slot;
		pid_t		pids[2] = {0, 0};
		int			i;

		SpinLockAcquire(&sweep->mutex);
		slot = find_slot(dboid);
		if (slot != NULL)
			pids[0] = slot->pid;
		for (i = 0; i < LONG_DELETES; i++)
			if (sweep->longs[i].dboid == dboid && sweep->longs[i].pid != 0)
				pids[1] = sweep->longs[i].pid;
		SpinLockRelease(&sweep->mutex);
		if (pids[0] == 0 && pids[1] == 0)
			break;
		for (i = 0; i < lengthof(pids); i++)
			if (pids[i] != 0)
				kill(pids[i], SIGTERM);
		(void) WaitLatch(MyLatch, WL_LATCH_SET | WL_TIMEOUT | WL_EXIT_ON_PM_DEATH, 10, PG_WAIT_EXTENSION);
		ResetLatch(MyLatch);
		waited += 10;
		CHECK_FOR_INTERRUPTS();
	}
}

/* Lets go one of this backend's holds on a database, or with InvalidOid all it has. The launcher, whose list the database never left, starts its sweeper again if it is still there. */
static void
release_holds(Oid dboid)
{
	Latch	   *latch;
	int			i;

	SpinLockAcquire(&sweep->mutex);
	for (i = sweep->nholds - 1; i >= 0; i--)
		if (sweep->holds[i].pid == MyProcPid && (!OidIsValid(dboid) || sweep->holds[i].dboid == dboid))
		{
			sweep->holds[i] = sweep->holds[--sweep->nholds];
			holding--;
			if (OidIsValid(dboid))
				break;
		}
	latch = sweep->launcher;
	SpinLockRelease(&sweep->mutex);
	if (latch)
		SetLatch(latch);
}

/* At the end of the transaction that held them, not the statement: a commit is visible here, so a sweeper started now finds its database as the commit left it. */
static void
let_held_go(void)
{
	if (holding > 0)
		release_holds(InvalidOid);
	holding = 0;
}

/* A database dropped takes its slow rows with it. */
static void
forget_long_deletes(Oid dboid)
{
	int			i;

	SpinLockAcquire(&sweep->mutex);
	for (i = 0; i < LONG_DELETES; i++)
		if (sweep->longs[i].dboid == dboid && !sweep->longs[i].running)
			sweep->longs[i].dboid = InvalidOid;
	SpinLockRelease(&sweep->mutex);
}

/* The database a statement needs to itself, or NULL. */
static const char *
needs_database_alone(Node *stmt)
{
	ListCell   *lc;

	if (IsA(stmt, DropdbStmt))
		return ((DropdbStmt *) stmt)->dbname;
	if (IsA(stmt, RenameStmt) && ((RenameStmt *) stmt)->renameType == OBJECT_DATABASE)
		return ((RenameStmt *) stmt)->subname;
	if (IsA(stmt, CreatedbStmt))
		foreach(lc, ((CreatedbStmt *) stmt)->options)
		{
			DefElem    *option = lfirst(lc);

			/* TEMPLATE = DEFAULT has no argument: template1, which takes no sweeper. */
			if (strcmp(option->defname, "template") == 0 && option->arg != NULL)
				return defGetString(option);
		}
	if (IsA(stmt, AlterDatabaseStmt))
		foreach(lc, ((AlterDatabaseStmt *) stmt)->options)
		{
			DefElem    *option = lfirst(lc);

			if (strcmp(option->defname, "tablespace") == 0)
				return ((AlterDatabaseStmt *) stmt)->dbname;
		}
	return NULL;
}

/* A database the statement made, or opened to connections: a copy of another's work, or a template's that no sweeper could serve. */
static const char *
opens_database(Node *stmt)
{
	ListCell   *lc;

	if (IsA(stmt, CreatedbStmt))
		return ((CreatedbStmt *) stmt)->dbname;
	if (IsA(stmt, AlterDatabaseStmt))
		foreach(lc, ((AlterDatabaseStmt *) stmt)->options)
		{
			DefElem    *option = lfirst(lc);

			if (strcmp(option->defname, "allow_connections") == 0 || strcmp(option->defname, "is_template") == 0)
				return ((AlterDatabaseStmt *) stmt)->dbname;
		}
	return NULL;
}

/*
 * Whether rows expire in this database, or a proxy may lapse: for COMMIT PREPARED, as the transaction it commits forgot at
 * its PREPARE that it asks for a sweeper. That one is committed, so nothing here waits: for a table that is locked, it
 * says yes, and the sweeper looks.
 */
static bool
database_expires(void)
{
	Oid			ns;
	Oid			tables[2];
	Expiring   *found;
	Oid			proxies;
	int			n;
	int			i;
	bool		expires = false;

	/* It can have made the extension too, which this session's caches have not heard of. */
	AcceptInvalidationMessages();
	ns = get_namespace_oid("kyber", true);
	if (!OidIsValid(ns) || !OidIsValid(get_extension_oid("kyber", true)))
		return false;
	tables[0] = get_relname_relid("expirations", ns);
	tables[1] = get_relname_relid("proxies", ns);
	for (i = 0; i < lengthof(tables); i++)
		if (OidIsValid(tables[i]) && !ConditionalLockRelationOid(tables[i], AccessShareLock))
			return true;
	/* Not the transaction's, which a serializable one that is deferrable waits for. */
	PushActiveSnapshot(GetCatalogSnapshot(InvalidOid));
	if (scan_expirations(CurrentMemoryContext, &found, &n, &proxies))
	{
		for (i = 0; i < n; i++)
			expires = expires || found[i].relid != proxies;
		expires = expires || (OidIsValid(proxies) && has_rows(proxies));
	}
	PopActiveSnapshot();
	return expires;
}

static void
sweep_process_utility(PlannedStmt *pstmt, const char *queryString, bool readOnlyTree, ProcessUtilityContext context, ParamListInfo params, QueryEnvironment *queryEnv, DestReceiver *dest, QueryCompletion *qc)
{
	Node	   *stmt = pstmt->utilityStmt;
	const char *name = sweep != NULL ? needs_database_alone(stmt) : NULL;
	const char *opened = sweep != NULL ? opens_database(stmt) : NULL;
	volatile bool held = false;
	Oid			held_db = InvalidOid;
	Oid			dropped = InvalidOid;

	if (sweep != NULL && IsA(stmt, DropStmt) && ((DropStmt *) stmt)->removeType == OBJECT_INDEX)
		check_index_drop((DropStmt *) stmt);
	if (name != NULL)
		held = hold_sweeper(name, &held_db);
	if (sweep != NULL && IsA(stmt, DropdbStmt))
		dropped = get_database_oid(((DropdbStmt *) stmt)->dbname, true);
	PG_TRY();
	{
		/*
		 * The hold is let go when the transaction ends, not the statement: a sweeper started before
		 * the commit reads the database as it was, and Postgres 14, which looks the database up
		 * again by that name once it has the lock, ends one that read a name the rename replaced.
		 */
		if (held)
			wait_sweeper(held_db);
		if (prev_process_utility)
			prev_process_utility(pstmt, queryString, readOnlyTree, context, params, queryEnv, dest, qc);
		else
			standard_ProcessUtility(pstmt, queryString, readOnlyTree, context, params, queryEnv, dest, qc);
	}
	PG_CATCH();
	{
		/* The statement did nothing: its database is as it was, and its sweeper can come back now. */
		if (held)
			release_holds(held_db);
		PG_RE_THROW();
	}
	PG_END_TRY();
	/* A database dropped has no sweeper to come back to, its coalesced writes nowhere to go, and its tracked tables' rows no worker to read them. */
	if (OidIsValid(dropped) && !OidIsValid(get_database_oid(((DropdbStmt *) stmt)->dbname, true)))
	{
		kyber_coalesce_discard(dropped);
		kyber_track_discard(dropped);
		forget_long_deletes(dropped);
	}
	if (sweep != NULL && IsA(stmt, TransactionStmt) && ((TransactionStmt *) stmt)->kind == TRANS_STMT_COMMIT_PREPARED)
	{
		HOLD_INTERRUPTS();
		sweep_poke = database_expires();
		RESUME_INTERRUPTS();
		if (sweep->prepared_opens)
			want_every_sweeper();
	}
	if (opened != NULL)
	{
		Oid			dboid = get_database_oid(opened, true);

		if (OidIsValid(dboid))
		{
			MemoryContext old = MemoryContextSwitchTo(TopTransactionContext);

			probe_dbs = lappend_oid(probe_dbs, dboid);
			MemoryContextSwitchTo(old);
		}
	}
}

void
kyber_sweep_init(void)
{
	BackgroundWorker w;

	DefineCustomIntVariable("kyber.sweep_interval",
							"How often each database's sweeper deletes the rows whose time has passed.",
							"A row outlives its time by about this much, and a proxy its lapse, while the sweeper keeps up.",
							&kyber_sweep_interval, 100, 10, 60000, PGC_SIGHUP, GUC_UNIT_MS, NULL, NULL, NULL);
	DefineCustomStringVariable("kyber.connection",
							   "The token of the connection this session writes for, from kyber.open_connection().",
							   "kyber.connection_id() reads it.",
							   &connection_token, "", PGC_USERSET, GUC_NO_SHOW_ALL | GUC_NOT_IN_SAMPLE, NULL, NULL, NULL);
	/* Preloaded only: the launcher, the commit callback and the hook must be in every process. pg_upgrade's server runs none of it, as it runs no logical replication launcher. */
	if (!process_shared_preload_libraries_in_progress || IsBinaryUpgrade)
		return;
	RegisterXactCallback(sweep_xact_callback, NULL);
	prev_process_utility = ProcessUtility_hook;
	ProcessUtility_hook = sweep_process_utility;
#if PG_VERSION_NUM >= 150000
	prev_shmem_request = shmem_request_hook;
	shmem_request_hook = sweep_shmem_request;
#else
	RequestAddinShmemSpace(MAXALIGN(KYBER_SWEEP_SIZE()));
#endif
	prev_shmem_startup = shmem_startup_hook;
	shmem_startup_hook = sweep_shmem_startup;

	launcher_worker(&w);
	RegisterBackgroundWorker(&w);
}

/* ---------- the launcher */

static MemoryContext launcher_cxt = NULL;

/* A database that waits for a place, or for its turn: the launcher's own, its notes in launcher_cxt. */
typedef struct Waiting
{
	Oid			dboid;
	TimestampTz due;			/* its turn: of those due, the one due the longest goes first */
	TimestampTz not_before;		/* no sweeper starts before then: its last ended in an error, or a statement needs the database */
	int			failed;			/* how many sweepers in a row ended before they had connected */
	bool		has_work;		/* a commit asked, or its last sweeper left some; others are only to be looked at */
	SweepNotes *notes;			/* what its last sweeper left for the next, or NULL */
} Waiting;

static Waiting *waiting = NULL;
static int	nwaiting = 0;
static int	waiting_cap = 0;

/* It ends with work left, which the next asks every database for: this one's list goes with it. The postmaster starts it again. */
static void
launcher_exit(int code, Datum arg)
{
	SpinLockAcquire(&sweep->mutex);
	if (sweep->launcher == MyLatch)
	{
		sweep->launcher = NULL;
		sweep->rescan_at = DT_NOBEGIN;
	}
	SpinLockRelease(&sweep->mutex);
}

/* Whether a database takes a sweeper: there, taking connections, and no template, which CREATE DATABASE copies only with no session in it. */
static bool
takes_sweeper(Form_pg_database d)
{
#ifdef DATCONNLIMIT_INVALID_DB
	if (d->datconnlimit == DATCONNLIMIT_INVALID_DB)
		return false;
#endif
	return d->datallowconn && !d->datistemplate;
}

/*
 * The same, by the catalog, in a transaction. By a scan of it and not the cache: a commit asks for a sweeper before it tells
 * other processes what it changed, so the cache can still hold the row as it was.
 */
static bool
database_takes_sweeper(Oid dboid)
{
	Relation	rel = table_open(DatabaseRelationId, AccessShareLock);
	ScanKeyData key;
	SysScanDesc scan;
	HeapTuple	tuple;
	bool		takes;

	ScanKeyInit(&key, Anum_pg_database_oid, BTEqualStrategyNumber, F_OIDEQ, ObjectIdGetDatum(dboid));
	/* The launcher has no database, and so no index until some other process has written the shared catalogs' relcache file, which a start of the server removes. */
	scan = systable_beginscan(rel, DatabaseOidIndexId, criticalSharedRelcachesBuilt, NULL, 1, &key);
	tuple = systable_getnext(scan);
	takes = HeapTupleIsValid(tuple) && takes_sweeper((Form_pg_database) GETSTRUCT(tuple));
	systable_endscan(scan);
	table_close(rel, AccessShareLock);
	return takes;
}

static Waiting *
find_waiting(Oid dboid)
{
	int			i;

	for (i = 0; i < nwaiting; i++)
		if (waiting[i].dboid == dboid)
			return &waiting[i];
	return NULL;
}

static Waiting *
add_waiting(Oid dboid, TimestampTz due)
{
	Waiting    *w;

	if (nwaiting == waiting_cap)
	{
		waiting_cap = Max(8, waiting_cap * 2);
		waiting = waiting ? repalloc(waiting, sizeof(Waiting) * waiting_cap) : MemoryContextAlloc(launcher_cxt, sizeof(Waiting) * waiting_cap);
	}
	w = &waiting[nwaiting++];
	memset(w, 0, sizeof(Waiting));
	w->dboid = dboid;
	w->due = due;
	return w;
}

/* The last takes its place. */
static void
forget_waiting(Waiting *w)
{
	if (w->notes != NULL)
		pfree(w->notes);
	*w = waiting[--nwaiting];
}

/* A commit asked for a database's expiring rows or proxies: its turn comes within a sweep's interval. */
static void
ask_waiting(Waiting *w, TimestampTz now)
{
	w->due = Min(w->due, TimestampTzPlusMilliseconds(now, kyber_sweep_interval));
	w->has_work = true;
}

/* Has every database that takes a sweeper asked whether it has work: a sweeper started there ends at once where there is none. One that waits may have been asked for, too, by a commit there was no room to note. */
static void
ask_every_database(TimestampTz now)
{
	Relation	rel;
	TableScanDesc scan;
	HeapTuple	tuple;

	StartTransactionCommand();
	(void) GetTransactionSnapshot();
	rel = table_open(DatabaseRelationId, AccessShareLock);
	scan = table_beginscan_catalog(rel, 0, NULL);
	while ((tuple = heap_getnext(scan, ForwardScanDirection)) != NULL)
	{
		Form_pg_database d = (Form_pg_database) GETSTRUCT(tuple);
		Waiting    *w = find_waiting(d->oid);
		bool		placed;

		if (w != NULL)
			w->due = Min(w->due, TimestampTzPlusMilliseconds(now, kyber_sweep_interval));
		if (w != NULL || !takes_sweeper(d))
			continue;
		SpinLockAcquire(&sweep->mutex);
		placed = find_slot(d->oid) != NULL;
		SpinLockRelease(&sweep->mutex);
		if (!placed)
			(void) add_waiting(d->oid, now);
	}
	table_endscan(scan);
	table_close(rel, AccessShareLock);
	CommitTransactionCommand();
}

/* Takes a place back once its sweeper has ended, or never came up; where work was left, its database waits for the next. */
static void
take_back(SweepSlot *slot, TimestampTz now)
{
	Oid			dboid;
	bool		ended;
	bool		wanted;
	bool		left;
	Waiting    *w = NULL;

	SpinLockAcquire(&sweep->mutex);
	dboid = slot->dboid;
	/* One whose process never came up, or ended before it had the place. */
	if (OidIsValid(dboid) && slot->starting && now - slot->started_at > SWEEPER_START_MS * (TimestampTz) 1000)
	{
		slot->starting = false;
		slot->ended = true;
		slot->left = true;
		slot->due = now;
		slot->not_before = now;
		slot->failed++;
	}
	ended = OidIsValid(dboid) && slot->ended;
	left = slot->left;
	SpinLockRelease(&sweep->mutex);
	if (!ended)
		return;
	/* Its sweeper gone, the place is the launcher's; a commit can still set wanted. A database no sweeper can connect to, for want of its locale say, is let go once a few have tried, unless it is known to have work. */
	if (slot->failed >= SWEEPER_TRIES && !slot->has_work && !kyber_coalesce_waiting(dboid))
		left = false;
	if (left)
	{
		w = add_waiting(dboid, slot->due);
		w->has_work = slot->has_work;
		w->failed = slot->failed;
		w->not_before = slot->failed > 0 ? TimestampTzPlusMilliseconds(now, Min(SWEEPER_AGAIN_MS << Min(slot->failed - 1, 6), SWEEPER_AGAIN_MAX_MS)) : slot->not_before;
		w->notes = MemoryContextAlloc(launcher_cxt, sizeof(SweepNotes));
		memcpy(w->notes, &slot->notes, sizeof(SweepNotes));
	}
	SpinLockAcquire(&sweep->mutex);
	wanted = slot->wanted;
	slot->dboid = InvalidOid;
	SpinLockRelease(&sweep->mutex);
	if (wanted)
		ask_waiting(w != NULL ? w : add_waiting(dboid, now), now);
}

/* Takes in what happened since the launcher last looked: the sweepers that ended, and the databases commits asked for. Returns when every database is to be asked next (rescan_at). */
static TimestampTz
take_in(TimestampTz now)
{
	Oid			asked[ASKED_MAX];
	int			nasked;
	bool		rescan;
	TimestampTz rescan_at;
	KyberWritesDue *queued;
	int			nqueued;
	int			i;

	SpinLockAcquire(&sweep->mutex);
	sweep->queued = false;
	nasked = sweep->nasked;
	memcpy(asked, sweep->asked, sizeof(Oid) * nasked);
	sweep->nasked = 0;
	rescan = sweep->rescan_at <= now;
	if (rescan)
		sweep->rescan_at = DT_NOEND;
	rescan_at = sweep->rescan_at;
	SpinLockRelease(&sweep->mutex);
	for (i = 0; i < kyber_max_databases; i++)
		take_back(&sweep->slots[i], now);
	for (i = 0; i < nasked; i++)
	{
		Waiting    *w = find_waiting(asked[i]);
		SweepSlot  *slot;

		/* It may have been given a place since the commit asked. */
		SpinLockAcquire(&sweep->mutex);
		slot = find_slot(asked[i]);
		if (slot != NULL)
			slot->wanted = true;
		SpinLockRelease(&sweep->mutex);
		if (w != NULL || slot == NULL)
			ask_waiting(w != NULL ? w : add_waiting(asked[i], now), now);
	}
	if (rescan)
		ask_every_database(now);
	/* Which databases have coalesced writes, and when they are due, is read from their queues each time, so that no commit's word for it can be lost. */
	nqueued = kyber_coalesce_queued(&queued);
	for (i = 0; i < nqueued; i++)
	{
		Waiting    *w = find_waiting(queued[i].dboid);
		bool		placed;

		SpinLockAcquire(&sweep->mutex);
		placed = find_slot(queued[i].dboid) != NULL;
		SpinLockRelease(&sweep->mutex);
		if (placed)
			continue;
		if (w == NULL)
			w = add_waiting(queued[i].dboid, queued[i].due);
		w->due = Min(w->due, queued[i].due);
		w->has_work = true;
	}
	if (queued != NULL)
		pfree(queued);
	return rescan_at;
}

/* Ends the process of a slow row that is to stay. The row waits for none of it: a process that ends by itself says how long the next try is off. One that has not come up looks itself (long_row_expires). */
static void
stop_long_delete(LongDelete *l, Oid dboid)
{
	pid_t		pid = 0;

	SpinLockAcquire(&sweep->mutex);
	if (l->dboid == dboid && l->running)
	{
		pid = l->pid;
		l->stopped = pid != 0;
	}
	SpinLockRelease(&sweep->mutex);
	if (pid != 0)
		kill(pid, SIGTERM);
}

/* Whether a sweeper can start in a database now. */
typedef enum DatabaseState
{
	DATABASE_READY,
	DATABASE_HELD,				/* a statement needs it to itself, for as long as it copies, moves or drops it */
	DATABASE_GONE,				/* or it takes no sweeper: a commit there, or one that opens it to connections, asks again */
} DatabaseState;

static DatabaseState
look_at_database(Oid dboid, TimestampTz now)
{
	DatabaseState state;
	LOCKTAG		tag;
	bool		held;

	SpinLockAcquire(&sweep->mutex);
	held = is_held(dboid, now);
	SpinLockRelease(&sweep->mutex);
	if (held)
		return DATABASE_HELD;
	StartTransactionCommand();
	/* What a session's start waits for, which would keep the place from every other database meanwhile. */
	SET_LOCKTAG_OBJECT(tag, InvalidOid, DatabaseRelationId, dboid, 0);
	if (!database_takes_sweeper(dboid))
		state = DATABASE_GONE;
	else if (LockAcquire(&tag, RowExclusiveLock, false, true) == LOCKACQUIRE_NOT_AVAIL)
		state = DATABASE_HELD;
	else
		state = DATABASE_READY;
	CommitTransactionCommand();
	return state;
}

/* Starts a database's sweeper in a free place. False where the postmaster has no worker for it. */
static bool
start_sweeper(Waiting *w, SweepSlot *slot, TimestampTz now)
{
	BackgroundWorker b;
	bool		wanted;

	SpinLockAcquire(&sweep->mutex);
	memset(slot, 0, sizeof(SweepSlot));
	if (w->notes != NULL)
		memcpy(&slot->notes, w->notes, sizeof(SweepNotes));
	slot->dboid = w->dboid;
	slot->starting = true;
	slot->started_at = now;
	slot->failed = w->failed;
	slot->has_work = w->has_work;
	SpinLockRelease(&sweep->mutex);
	memset(&b, 0, sizeof(b));
	snprintf(b.bgw_name, BGW_MAXLEN, "kyber sweeper for database %u", w->dboid);
	snprintf(b.bgw_type, BGW_MAXLEN, "kyber sweeper");
	b.bgw_flags = BGWORKER_SHMEM_ACCESS | BGWORKER_BACKEND_DATABASE_CONNECTION;
	b.bgw_start_time = BgWorkerStart_RecoveryFinished;
	/* The launcher starts it again when its database wants it. */
	b.bgw_restart_time = BGW_NEVER_RESTART;
	snprintf(b.bgw_library_name, BGW_MAXLEN, "kyber");
	snprintf(b.bgw_function_name, BGW_MAXLEN, "kyber_sweeper_main");
	b.bgw_main_arg = ObjectIdGetDatum(w->dboid);
	/* The postmaster wakes the launcher once the process is gone, and the worker it took free for the next. */
	b.bgw_notify_pid = MyProcPid;
	if (RegisterDynamicBackgroundWorker(&b, NULL))
		return true;
	SpinLockAcquire(&sweep->mutex);
	wanted = slot->wanted;
	slot->dboid = InvalidOid;
	SpinLockRelease(&sweep->mutex);
	/* A commit asked meanwhile, and found the place. */
	if (wanted)
		ask_waiting(w, now);
	return false;
}

/*
 * Asks for the place a sweeper has had the longest, for a database that is due. One whose database has
 * coalesced writes waiting keeps its own while another can give one: a clean shutdown writes only those
 * of the databases that have a sweeper. False where none has.
 */
static bool
ask_for_a_place(void)
{
	SweepSlot  *longest = NULL;
	TimestampTz longest_since = 0;
	bool		longest_writes = false;
	bool		any = false;
	Latch	   *latch = NULL;
	int			i;

	for (i = 0; i < kyber_max_databases; i++)
	{
		SweepSlot  *slot = &sweep->slots[i];
		Oid			dboid;
		TimestampTz since;
		bool		can;
		bool		writes;

		SpinLockAcquire(&sweep->mutex);
		dboid = slot->dboid;
		since = slot->started_at;
		can = slot->pid != 0 && !slot->hand_on;
		SpinLockRelease(&sweep->mutex);
		any = any || OidIsValid(dboid);
		if (!OidIsValid(dboid) || !can)
			continue;
		writes = kyber_coalesce_waiting(dboid);
		if (longest == NULL || (longest_writes && !writes) || (longest_writes == writes && since < longest_since))
		{
			longest = slot;
			longest_since = since;
			longest_writes = writes;
		}
	}
	if (longest == NULL)
		return any;
	/* The launcher alone gives a place to another database, so this is still the one looked at. */
	SpinLockAcquire(&sweep->mutex);
	longest->hand_on = true;
	latch = longest->latch;
	SpinLockRelease(&sweep->mutex);
	if (latch)
		SetLatch(latch);
	return true;
}

/* Logs that databases take turns, once they have for a while, and once until every one has a place again. */
static void
log_turns(TimestampTz now)
{
	static TimestampTz since = 0;
	static bool logged = false;
	static int	places = 0;		/* the most sweepers at once since then */
	int			with_work = 0;
	int			taken = 0;
	int			running = 0;
	int			i;

	/* Not one that waits for something else: a statement that has the database to itself, or its next try. */
	for (i = 0; i < nwaiting; i++)
		with_work += waiting[i].has_work && waiting[i].not_before <= now;
	if (with_work == 0)
	{
		since = 0;
		places = 0;
		logged = false;
		return;
	}
	if (since == 0)
		since = now;
	/* A sweeper that has ended keeps its slot until the launcher takes it back (take_back), and the worker it had may be another's by then. */
	for (i = 0; i < kyber_max_databases; i++)
	{
		SpinLockAcquire(&sweep->mutex);
		if (OidIsValid(sweep->slots[i].dboid))
		{
			taken++;
			running += !sweep->slots[i].ended;
		}
		SpinLockRelease(&sweep->mutex);
	}
	places = Max(places, running);
	/* With no worker for even one, that is what is logged (give_places). */
	if (logged || places == 0 || now - since < TURNS_LOG_MS * (TimestampTz) 1000)
		return;
	logged = true;
	ereport(LOG,
			(errcode(ERRCODE_CONFIGURATION_LIMIT_EXCEEDED),
			 errmsg("kyber's sweepers take turns: %d databases have expiry, proxies or coalesced writes, and there are places for %d", with_work + taken, places),
			 errdetail("Each waits about %.1f s for its next turn, and the rows whose time has passed there with it.", with_work * HAND_ON_MS / 1000.0),
			 places < kyber_max_databases ?
			 errhint("Raise max_worker_processes (%d) and restart: each place takes one.", max_worker_processes) :
			 errhint("Raise kyber.max_databases (%d), and max_worker_processes (%d) with it, and restart.", kyber_max_databases, max_worker_processes)));
}

/*
 * Gives the databases that wait their places. While there is one for each, each gets its own at once,
 * and keeps it for as long as it has work. Where there are fewer, they take turns, as autovacuum's
 * databases do: one is due again a sweep's interval after its last, the one due the longest goes first,
 * and a sweeper is asked for its place every HAND_ON_MS, the one that has had its place the longest.
 * So a database waits about HAND_ON_MS for each that waits with it, however many places there are, and
 * the turns cost ten processes a second at most. Returns when to look again, DT_NOEND for once something happens.
 */
static TimestampTz
give_places(TimestampTz now)
{
	static TimestampTz next_ask = 0;
	static TimestampTz refused_logged = 0;
	TimestampTz look = DT_NOEND;
	bool		refused = false;	/* the postmaster has no worker for another */
	bool		wants = false;

	for (;;)
	{
		Waiting    *w = NULL;
		SweepSlot  *free_slot = NULL;
		int			nfree = 0;
		int			i;

		for (i = 0; i < kyber_max_databases; i++)
			if (!OidIsValid(sweep->slots[i].dboid))
			{
				free_slot = &sweep->slots[i];
				nfree++;
			}
		for (i = 0; i < nwaiting; i++)
		{
			if (waiting[i].not_before > now)
				look = Min(look, waiting[i].not_before);
			else if (w == NULL || waiting[i].due < w->due)
				w = &waiting[i];
		}
		if (w == NULL)
			break;
		if (w->due > now && (refused || nfree < nwaiting))
		{
			look = Min(look, w->due);
			break;
		}
		if (refused || nfree == 0)
		{
			wants = true;
			break;
		}
		switch (look_at_database(w->dboid, now))
		{
			case DATABASE_READY:
				if (start_sweeper(w, free_slot, now))
					forget_waiting(w);
				else
					refused = true;
				break;
			case DATABASE_HELD:
				w->not_before = TimestampTzPlusMilliseconds(now, HELD_LOOK_MS);
				break;
			case DATABASE_GONE:
				/* Nor may a process its last sweeper asked for keep a template from its next copy. */
				for (i = 0; i < LONG_DELETES; i++)
					stop_long_delete(&sweep->longs[i], w->dboid);
				forget_waiting(w);
				break;
		}
	}
	log_turns(now);
	if (!wants)
		return look;
	if (now >= next_ask)
	{
		next_ask = TimestampTzPlusMilliseconds(now, HAND_ON_MS);
		if (!ask_for_a_place() && TimestampDifferenceExceeds(refused_logged, now, 60 * 1000))
		{
			refused_logged = now;
			ereport(LOG,
					(errcode(ERRCODE_CONFIGURATION_LIMIT_EXCEEDED),
					 errmsg("could not start kyber's sweeper: every worker max_worker_processes (%d) allows is in use", max_worker_processes),
					 errdetail("Rows whose time has passed, and proxies that lapsed, stay until it starts."),
					 errhint("Raise max_worker_processes and restart: each database with expiry or proxies runs one sweeper.")));
		}
	}
	return Min(look, next_ask);
}

/* Marks the launcher ended where there is nothing for it to do: looked at and marked under one lock, so that a commit's work either is found here or finds no launcher, and asks for one. */
static bool
launcher_done(void)
{
	bool		done;
	int			i;

	if (nwaiting > 0)
		return false;
	SpinLockAcquire(&sweep->mutex);
	done = sweep->rescan_at == DT_NOEND && !sweep->queued && sweep->nasked == 0;
	for (i = 0; i < kyber_max_databases && done; i++)
		done = !OidIsValid(sweep->slots[i].dboid);
	if (done)
		sweep->launcher = NULL;
	SpinLockRelease(&sweep->mutex);
	return done;
}

void
kyber_launcher_main(Datum arg)
{
	TimestampTz first_look;
	bool		first;

	pqsignal(SIGTERM, die);
	pqsignal(SIGHUP, SignalHandlerForConfigReload);
	BackgroundWorkerUnblockSignals();
	/*
	 * As autovacuum's launcher does. Under a server's serializable, read-only and deferrable defaults, a snapshot waits
	 * for every serializable transaction open to end, and no sweeper would start meanwhile.
	 */
	SetConfigOption("default_transaction_isolation", "read committed", PGC_SUSET, PGC_S_OVERRIDE);
	/* No database: it reads pg_database, which is shared, and nothing else. */
	kyber_connect(InvalidOid);
	launcher_cxt = AllocSetContextCreate(TopMemoryContext, "kyber launcher", ALLOCSET_DEFAULT_SIZES);
	first_look = TimestampTzPlusMilliseconds(GetCurrentTimestamp(), FIRST_LOOK_MS);
	SpinLockAcquire(&sweep->mutex);
	/* Two can be asked for: by a commit, and by the postmaster, which starts one that ended in an error again. */
	first = sweep->launcher == NULL;
	if (first)
	{
		sweep->launcher = MyLatch;
		sweep->launcher_due = false;
		sweep->launcher_not_before = 0;
		/* Work committed before the server's start, or a promotion, is in its tables, and no commit will ask for it. */
		if (!sweep->launched)
			sweep->rescan_at = Min(sweep->rescan_at, first_look);
		sweep->launched = true;
	}
	SpinLockRelease(&sweep->mutex);
	/* With exit code 0, for good: the postmaster forgets it. */
	if (!first)
		proc_exit(0);
	before_shmem_exit(launcher_exit, (Datum) 0);
	/* A cancel has nothing of the launcher's to stop. */
	HOLD_CANCEL_INTERRUPTS();
	for (;;)
	{
		TimestampTz now = GetCurrentTimestamp();
		TimestampTz rescan_at;
		TimestampTz look;

		CHECK_FOR_INTERRUPTS();
		if (ConfigReloadPending)
		{
			ConfigReloadPending = false;
			ProcessConfigFile(PGC_SIGHUP);
		}
		rescan_at = take_in(now);
		look = Min(give_places(now), rescan_at);
		if (launcher_done())
			proc_exit(0);
		/* Each second as well: a sweeper that never came up is let go, and one with no worker is tried again. */
		look = Min(look, TimestampTzPlusMilliseconds(now, 1000));
		now = GetCurrentTimestamp();
		if (look > now)
			(void) WaitLatch(MyLatch, WL_LATCH_SET | WL_TIMEOUT | WL_EXIT_ON_PM_DEATH, (long) ((look - now + 999) / 1000), PG_WAIT_EXTENSION);
		ResetLatch(MyLatch);
	}
}

/* ---------- a database's sweeper */

static SweepCursor *cursors = NULL;
static int	ncursors = 0;
static int	cursors_cap = 0;

/*
 * A row of a table that refused its delete, by its partition, its place and the transaction that
 * wrote it, so that a row written in its place later is not taken for it. The table's deletes leave
 * it out until it is due, when it is tried alone, and each refusal doubles its wait. That try repeats
 * the table's condition too: a rewrite moves rows and keeps who wrote them.
 */
typedef struct HeldRow
{
	TimestampTz due;
	Oid			tableoid;
	TransactionId xmin;
	ItemPointerData tid;
	uint16		wait;			/* seconds */
	bool		slow;			/* its delete alone ran past the box: a process of its own deletes it (LongRow) */
} HeldRow;

typedef struct HeldRows
{
	Oid			relid;
	int			n;
	int			cap;
	HeldRow    *rows;

	/*
	 * The table's gate. Rows that refused past the room to hold them are found again by every delete of
	 * them all and every walk, at each sweep, for as long as they refuse: 20,000 rows that another
	 * table's still referenced kept the sweeper busy for 29 s of every 30. So once a turn meets a
	 * refusal it has no room to hold, the rows that expired by then (mark) wait, out of every delete,
	 * until the gate is due, a second later and twice as long each time they still refuse, up to
	 * HELD_WAIT_MAX; and the rows the table holds are tried again only then. Rows that expire after the
	 * mark go at each sweep as before. The gate opens for good once a turn goes through the table with no
	 * such refusal: not once a delete goes, as rows that nothing holds go all the time beside those that
	 * refuse.
	 */
	int			gate_wait;		/* seconds; 0 for none */
	TimestampTz gate_due;
	TimestampTz mark;
	int			gate_block;		/* how many rows a turn behind it tries together next, and through how many that does not grow (SweepCursor) */
	int			gate_wary;
} HeldRows;

/* A row that refused in this turn found no room to be held. */
static bool turn_unheld = false;

/* Each table's, kept while it expires, in held_cxt. */
static HeldRows **helds = NULL;
static int	nhelds = 0;
static int	helds_cap = 0;
static int	held_total = 0;
static int	slow_total = 0;		/* those of them that are slow */
static MemoryContext held_cxt = NULL;

static SweepSlot *my_slot = NULL;
static MemoryContext sweep_cxt = NULL;

/* The tables to sweep, as the last sweep read them: kyber.proxies first, then by owner. In expiring_cxt. */
static Expiring *expiring = NULL;
static int	nexpiring = 0;
static bool expiring_read = false;	/* the last sweep could read them */
static MemoryContext expiring_cxt = NULL;

/*
 * A SIGTERM, from a shutdown, pg_terminate_backend or a statement that needs the database alone: the
 * sweeper writes the coalesced writes it holds and ends. It cancels a delete under way, which the next
 * sweeper does again; a coalesced write is let run, within its box.
 */
static volatile sig_atomic_t got_sigterm = false;
/* While it writes coalesced writes, which a SIGTERM lets finish, within their box. */
static volatile sig_atomic_t applying = false;
/* While it commits (kyber_sweeper_commit). */
static volatile sig_atomic_t committing = false;
/* A SIGTERM sent a cancel since the box was last opened: the cancel a statement then meets is that one. */
static volatile sig_atomic_t sigterm_cancel = false;
/* Ending with nothing wrong and work left: to start afresh, its memory grown, or for another database, which waits for its place. */
static bool handing_on = false;
/* It has its database, and it ends for want of work: any other end leaves some, for the next. */
static bool connected = false;
static bool nothing_left = false;
/* It has rows to expire, or proxies to lapse, by the last sweep. */
static bool expires = false;
/* When its next sweep is due. */
static TimestampTz next_sweep = 0;
/* Its database takes no sweeper any more. */
static bool closed = false;

static void
sweeper_sigterm(SIGNAL_ARGS)
{
	int			save_errno = errno;

	got_sigterm = true;
	if (!applying || committing)
	{
		sigterm_cancel = true;
		InterruptPending = true;
		QueryCancelPending = true;
	}
	SetLatch(MyLatch);
	errno = save_errno;
}

/* ---------- what one role's code may take (KYBER_BOX_MS) */

static TimeoutId box_timeout = MAX_TIMEOUTS;
static TimeoutId grace_timeout = MAX_TIMEOUTS;
/* The turn under way: whose, until when, and whether it had too little left for what came next, which waits for another. */
static Oid	turn_owner = InvalidOid;
static TimestampTz turn_end = 0;
static bool turn_over = false;
/* The box is open: a role's code runs, and an end of the process meanwhile is its doing (sweeper_exit). */
static bool box_open = false;
static int	box_level;			/* the nest level of its subtransaction: any deeper is that code's own */
static int	box_given;			/* how long it is, in ms */
static volatile sig_atomic_t box_fired = false;
static volatile sig_atomic_t box_overran = false;
static char box_name[2 * NAMEDATALEN + 8];	/* the table it is for, for the log */

/* In the timeout's handler: a cancel, as statement_timeout sends one. */
static void
box_cancel(void)
{
	box_fired = true;
	InterruptPending = true;
	QueryCancelPending = true;
	SetLatch(MyLatch);
}

/*
 * In the timeout's handler: the code took no notice of the cancel, so the sweeper ends, as die() ends a process, at a
 * FATAL no code catches.
 */
static void
box_stop(void)
{
	box_overran = true;
	if (!proc_exit_inprogress)
	{
		InterruptPending = true;
		ProcDiePending = true;
	}
	SetLatch(MyLatch);
}

/*
 * A role's code can catch the box's cancel, or a SIGTERM's (PL/pgSQL's `exception when query_canceled`), and go on. So
 * the cancel is sent again each time a subtransaction of that code rolls back after it: an exception block's handler
 * begins with a look for one, so it ends as it begins, whatever it would have done.
 */
static void
resend_cancel(SubXactEvent event, SubTransactionId mySubid, SubTransactionId parentSubid, void *arg)
{
#ifdef KYBER_FAULTS
	if (kyber_end_faults)
		return;
#endif
	if (event == SUBXACT_EVENT_ABORT_SUB && box_open && (box_fired || sigterm_cancel) && GetCurrentTransactionNestLevel() > box_level)
	{
		InterruptPending = true;
		QueryCancelPending = true;
	}
}

/* Starts an owner's turn, of so many ms for all its statements. */
void
kyber_turn_begin(Oid owner, int ms)
{
	turn_owner = owner;
	turn_end = TimestampTzPlusMilliseconds(GetCurrentTimestamp(), ms);
	turn_over = false;
}

/* Whether the turn has too little left to begin anything, or a SIGTERM came, after which no delete begins. */
bool
kyber_turn_over(void)
{
	if (turn_end - GetCurrentTimestamp() < SWEEP_BOX_MIN_MS * (TimestampTz) 1000 || (got_sigterm && !applying))
		turn_over = true;
	return turn_over;
}

/* How long the turn still has, in ms. */
int
kyber_turn_left(void)
{
	return (int) Max((turn_end - GetCurrentTimestamp()) / 1000, 0);
}

/*
 * Checks each deferrable constraint at its statement, whatever code before it asked for (SET CONSTRAINTS ALL
 * IMMEDIATE): Postgres refuses to queue a deferred trigger in a security-restricted operation, so that a table's rows a
 * deferred foreign key references could never go, and one role's trigger that deferred them had the next role's
 * coalesced write refused, and dropped.
 */
static void
constraints_immediate(void)
{
	ConstraintsSetStmt stmt;

	memset(&stmt, 0, sizeof(stmt));
	NodeSetTag(&stmt, T_ConstraintsSetStmt);
	AfterTriggerSetState(&stmt);
}

/* In a box that runs code for several tables' rows, before each: the table's name, for the log, and constraints as the box's start has them. */
void
kyber_box_next(const char *name)
{
	strlcpy(box_name, name, sizeof(box_name));
	constraints_immediate();
}

/*
 * Runs fn(arg), which runs a role's code, in a subtransaction, for at most the box or what its turn has left: the one
 * place in the sweeper that code runs. Only here are cancels taken. Says how it ended, and in *error, unless it ran to
 * its end, why, its subtransaction rolled back.
 *
 * Past the box the call was slow, whatever error its code made of the cancel. But where its turn left it less than half
 * of one, or a SIGTERM canceled it, its turn ended, which says nothing of the call. Code that takes no notice of its
 * cancel for SWEEP_GRACE_MS ends the sweeper.
 */
KyberBox
kyber_box_run(const char *name, void (*fn) (void *), void *arg, ErrorData **error)
{
	MemoryContext cxt = CurrentMemoryContext;
	ResourceOwner owner = CurrentResourceOwner;
	int			interrupts = InterruptHoldoffCount;
	int			cancels = QueryCancelHoldoffCount;
	TimestampTz now = GetCurrentTimestamp();
	TimestampTz end = Min(TimestampTzPlusMilliseconds(now, KYBER_BOX_MS), turn_end);
	EnableTimeoutParams arm[2];
	DisableTimeoutParams disarm[2];

	*error = NULL;
	/* A cancel that came before was for nothing it does now; a SIGTERM's, which the turn's end then tells. */
	box_fired = false;
	sigterm_cancel = false;
	QueryCancelPending = false;
	if (kyber_turn_over())
		return KYBER_BOX_NOT_RUN;
	box_given = (int) ((end - now) / 1000);
	memset(arm, 0, sizeof(arm));
	arm[0].id = box_timeout;
	arm[0].type = TMPARAM_AT;
	arm[0].fin_time = end;
	arm[1].id = grace_timeout;
	arm[1].type = TMPARAM_AT;
	arm[1].fin_time = TimestampTzPlusMilliseconds(end, SWEEP_GRACE_MS);
	BeginInternalSubTransaction(NULL);
	MemoryContextSwitchTo(cxt);
	PG_TRY();
	{
		kyber_box_next(name);
		box_level = GetCurrentTransactionNestLevel();
		box_open = true;
		enable_timeouts(arm, 2);
		RESUME_CANCEL_INTERRUPTS();
		fn(arg);
		HOLD_CANCEL_INTERRUPTS();
		ReleaseCurrentSubTransaction();
		MemoryContextSwitchTo(cxt);
		CurrentResourceOwner = owner;
	}
	PG_CATCH();
	{
		/* The error zeroed both. */
		InterruptHoldoffCount = interrupts;
		QueryCancelHoldoffCount = cancels;
		MemoryContextSwitchTo(cxt);
		*error = CopyErrorData();
		FlushErrorState();
		RollbackAndReleaseCurrentSubTransaction();
		MemoryContextSwitchTo(cxt);
		CurrentResourceOwner = owner;
	}
	PG_END_TRY();
	disarm[0].id = box_timeout;
	disarm[0].keep_indicator = false;
	disarm[1].id = grace_timeout;
	disarm[1].keep_indicator = false;
	disable_timeouts(disarm, 2);
	/* It ran past the grace and then returned before any look for an interrupt: it ends here, before a commit, its box still open. */
	if (box_overran)
		ereport(FATAL,
				(errcode(ERRCODE_QUERY_CANCELED),
				 errmsg("kyber's sweeper ends: code it ran for %s took no notice of its cancel for %d ms", box_name, SWEEP_GRACE_MS)));
	box_open = false;
	/* A cancel that nothing met is taken back; a SIGTERM's is in got_sigterm. */
	QueryCancelPending = false;
	if (*error == NULL)
		return KYBER_BOX_RAN;
	if (!sigterm_cancel && !box_fired)
		return KYBER_BOX_FAILED;
	if (sigterm_cancel || box_given < KYBER_BOX_MS / 2)
	{
		turn_over = true;
		return KYBER_BOX_CUT;
	}
	(*error)->sqlerrcode = ERRCODE_QUERY_CANCELED;
	(*error)->message = psprintf("a statement on it took longer than the sweeper gives one, %d ms at most", KYBER_BOX_MS);
	return KYBER_BOX_SLOW;
}

/*
 * Commits. One that waits for a synchronous standby that is gone waits until the standby is back, and
 * a SIGTERM ends that wait, as it does a session's, with Postgres's warning: the commit is kept here.
 * One that came before the commit does so only after a box's time, as the standby is most often there.
 */
void
kyber_sweeper_commit(void)
{
	committing = true;
	PG_TRY();
	{
		if (got_sigterm)
			enable_timeout_after(box_timeout, KYBER_BOX_MS);
		CommitTransactionCommand();
	}
	PG_FINALLY();
	{
		committing = false;
		disable_timeout(box_timeout, false);
		QueryCancelPending = false;
	}
	PG_END_TRY();
}

/* ---------- owners that are late, and owners that rest */

/* An owner that took all of its share of a round, for its tables' deletes or for its coalesced writes: either is late by itself. */
typedef struct Late
{
	Oid			owner;
	bool		writes;
	TimestampTz until;
	TimestampTz due;			/* when it next has something to do */
	Oid			after;			/* the last of its tables a turn went through: the next goes on from there */
} Late;

static Late lates[LATE_MAX];
static int	nlates = 0;
static uint64 late_last = 0;	/* whose turn was last (late_order) */

/* The order late owners take their turns in, round from the last to the first: by OID, and an owner's rows before its writes. */
static uint64
late_order(const Late *l)
{
	return (uint64) l->owner << 1 | (uint64) l->writes;
}

static Late *
find_late(Oid owner, bool writes)
{
	TimestampTz now = GetCurrentTimestamp();
	int			i;

	for (i = 0; i < nlates; i++)
		if (lates[i].owner == owner && lates[i].writes == writes)
		{
			if (lates[i].until > now)
				return &lates[i];
			lates[i] = lates[--nlates];
			break;
		}
	return NULL;
}

/* An owner took all of a turn: it is late for LATE_MS from now, and has more to do at once. */
static Late *
make_late(Oid owner, bool writes)
{
	TimestampTz now = GetCurrentTimestamp();
	Late	   *l = find_late(owner, writes);
	int			i;

	if (l == NULL)
	{
		int			first = 0;

		for (i = 1; i < nlates; i++)
			if (lates[i].until < lates[first].until)
				first = i;
		l = &lates[nlates < LATE_MAX ? nlates++ : first];
		memset(l, 0, sizeof(Late));
		l->owner = owner;
		l->writes = writes;
	}
	l->until = TimestampTzPlusMilliseconds(now, LATE_MS);
	l->due = now;
	return l;
}

/* For coalesce.c: until when an owner is late with its coalesced writes; 0 for one that is not. */
TimestampTz
kyber_writes_late_until(Oid owner)
{
	Late	   *l = find_late(owner, true);

	return l != NULL ? l->until : 0;
}

void
kyber_writes_made_late(Oid owner)
{
	(void) make_late(owner, true);
}

/* For coalesce.c: when a late owner's writes are next due. */
void
kyber_late_writes_due(Oid owner, TimestampTz due)
{
	Late	   *l = find_late(owner, true);

	if (l != NULL)
		l->due = due;
}

/* When the earliest of the late owners' turns is due, or 0 for none. */
static TimestampTz
late_due(void)
{
	TimestampTz due = 0;
	int			i;

	for (i = 0; i < nlates; i++)
		if (due == 0 || lates[i].due < due)
			due = lates[i].due;
	return due;
}

/* The owners whose code ended a sweeper of this database, as this one's place had them when it began. */
static OwnerRest rests[OWNER_RESTS];

/* Until when none of an owner's code runs; 0 for an owner that does not rest. */
TimestampTz
kyber_owner_rests_until(Oid owner)
{
	int			i;

	for (i = 0; i < OWNER_RESTS; i++)
		if (rests[i].wait > 0 && rests[i].owner == owner)
			return rests[i].due > GetCurrentTimestamp() ? rests[i].due : 0;
	return 0;
}

/* Rests an owner whose code ends this sweeper, twice as long as the last time, unless that is over an hour ago. At the sweeper's exit, under the slot's mutex: plain memory alone. */
static int
rest_owner(Oid owner, TimestampTz now)
{
	OwnerRest  *r = NULL;
	int			i;

	for (i = 0; i < OWNER_RESTS && r == NULL; i++)
		if (my_slot->notes.rests[i].wait > 0 && my_slot->notes.rests[i].owner == owner)
			r = &my_slot->notes.rests[i];
	if (r == NULL || r->due + OWNER_REST_MAX * USECS_PER_SEC < now)
	{
		if (r == NULL)
			for (r = &my_slot->notes.rests[0], i = 0; i < OWNER_RESTS; i++)
				if (my_slot->notes.rests[i].due < r->due)
					r = &my_slot->notes.rests[i];
		r->owner = owner;
		r->wait = 0;
	}
	r->wait = r->wait == 0 ? OWNER_REST_MIN : Min(r->wait * 2, OWNER_REST_MAX);
	r->due = now + r->wait * USECS_PER_SEC;
	return r->wait;
}


/* ---------- the sweeper's end */

/*
 * Writes the coalesced writes that are due: every owner's but the late ones', or one late owner's in the turn begun for
 * it, or at the sweeper's end all of them. A SIGTERM that comes meanwhile lets them finish. Says whether any waits.
 */
static bool
apply_coalesced(KyberApply which, Oid owner, TimestampTz until)
{
	bool		waits;

	applying = true;
	waits = kyber_coalesce_apply(which, owner, until);
	applying = false;
	return waits;
}

/*
 * Before the sweeper ends: the coalesced writes it holds, for ms at most, and until a second goes by
 * with none written, as the sessions whose locks hold some of them end too.
 */
static void
write_the_rest(int ms)
{
	TimestampTz now = GetCurrentTimestamp();
	TimestampTz until = TimestampTzPlusMilliseconds(now, ms);
	TimestampTz idle = TimestampTzPlusMilliseconds(now, 1000);

	while (now < until && now < idle)
	{
		uint64		settled = kyber_coalesce_settled();

		if (!apply_coalesced(KYBER_APPLY_ALL, InvalidOid, until))
			return;
		pg_usleep(50 * 1000L);
		now = GetCurrentTimestamp();
		if (kyber_coalesce_settled() != settled)
			idle = TimestampTzPlusMilliseconds(now, 1000);
	}
}

static void
sweeper_exit(int code, Datum arg)
{
	Oid			dboid = my_slot->dboid;
	Latch	   *latch;
	TimestampTz now = GetCurrentTimestamp();
	TimestampTz due;
	bool		left;
	int			wait = 0;
	int			i;

	/*
	 * After the transaction's abort (ShutdownPostgres comes first): coalesced writes taken off the queue go back to it,
	 * but for one whose code ended this sweeper, which is dropped.
	 */
	kyber_coalesce_abandon(box_open);
	/* The queue has no time for a late owner's, which this one kept. */
	for (i = 0; i < nlates; i++)
		if (lates[i].writes && lates[i].due != DT_NOEND)
			kyber_coalesce_due_by(dboid, lates[i].due);
	/* Work is left unless it ended for want of any: and coalesced writes that came after its last apply are. */
	left = kyber_coalesce_waiting(dboid) || !nothing_left;
	due = kyber_coalesce_due(dboid);
	if (due == 0)
		due = DT_NOEND;
	if (expires)
		due = Min(due, next_sweep);

	SpinLockAcquire(&sweep->mutex);
	my_slot->pid = 0;
	my_slot->latch = NULL;
	if (box_open)
		wait = rest_owner(turn_owner, now);
	my_slot->ended = true;
	my_slot->left = left;
	my_slot->due = now;
	my_slot->not_before = now;
	if (handing_on)
		my_slot->due = due;
	else if (connected && left && !got_sigterm)
		my_slot->not_before = TimestampTzPlusMilliseconds(now, SWEEPER_AGAIN_MS);
	my_slot->failed = connected ? 0 : my_slot->failed + 1;
	my_slot->has_work = my_slot->has_work || connected;
	latch = sweep->launcher;
	SpinLockRelease(&sweep->mutex);
	if (latch)
		SetLatch(latch);
	if (wait > 0)
		ereport(LOG,
				(errcode(ERRCODE_QUERY_CANCELED),
				 errmsg("kyber's sweeper ended in code it ran for %s", box_name),
				 OidIsValid(turn_owner) ?
				 errdetail("No code of the role that owns that table runs in the sweeper for %d s: its expired rows stay, and its coalesced writes wait. Every other role's go on.", wait) :
				 errdetail("No proxy lapses for %d s, as one that does runs the code of the tables that reference kyber's.", wait)));
}

static bool
has_rows(Oid relid)
{
	Relation	rel = table_open(relid, AccessShareLock);
	SysScanDesc scan = systable_beginscan(rel, InvalidOid, false, GetActiveSnapshot(), 0, NULL);
	bool		found = HeapTupleIsValid(systable_getnext(scan));

	systable_endscan(scan);
	table_close(rel, AccessShareLock);
	return found;
}

/*
 * What kyber.expirations names, in cxt, and kyber.proxies's OID. False where there is no such table
 * as the install script made: no kyber, or not yet updated to it.
 */
static bool
scan_expirations(MemoryContext cxt, Expiring **found, int *n, Oid *proxies)
{
	Oid			expirations = kyber_table("expirations");
	Relation	rel;
	TupleDesc	desc;
	SysScanDesc scan;
	HeapTuple	tuple;
	int			cap = 8;

	*n = 0;
	*proxies = kyber_table("proxies");
	if (!OidIsValid(expirations))
		return false;
	rel = table_open(expirations, AccessShareLock);
	desc = RelationGetDescr(rel);
	/* Read only as the install script made it: a table and a column's name. */
	if (desc->natts != 2 || TupleDescAttr(desc, 0)->atttypid != REGCLASSOID || TupleDescAttr(desc, 1)->atttypid != NAMEOID)
	{
		table_close(rel, AccessShareLock);
		return false;
	}
	*found = MemoryContextAlloc(cxt, sizeof(Expiring) * cap);
	scan = systable_beginscan(rel, InvalidOid, false, GetActiveSnapshot(), 0, NULL);
	while (HeapTupleIsValid(tuple = systable_getnext(scan)))
	{
		bool		relnull;
		bool		attnull;
		Datum		relid = heap_getattr(tuple, 1, desc, &relnull);
		Datum		attname = heap_getattr(tuple, 2, desc, &attnull);

		if (relnull || attnull)
			continue;
		if (*n == cap)
		{
			cap *= 2;
			*found = repalloc(*found, sizeof(Expiring) * cap);
		}
		(*found)[*n].relid = DatumGetObjectId(relid);
		(*found)[*n].owner = InvalidOid;
		namestrcpy(&(*found)[*n].attname, NameStr(*DatumGetName(attname)));
		(*n)++;
	}
	systable_endscan(scan);
	table_close(rel, AccessShareLock);
	return true;
}

static int
by_owner(const void *a, const void *b)
{
	const Expiring *x = a;
	const Expiring *y = b;

	if (x->owner != y->owner)
		return x->owner < y->owner ? -1 : 1;
	return x->relid < y->relid ? -1 : x->relid > y->relid;
}

/*
 * Reads the tables to sweep (expiring), each owner's together and kyber.proxies first. False when the
 * database has no work: no kyber, or no table but kyber.proxies, no proxy open, and no coalesced table.
 */
static bool
read_expirations(void)
{
	Oid			proxies = InvalidOid;
	bool		others = false;
	int			n = 0;
	int			i;

	nexpiring = 0;
	expires = false;
	MemoryContextReset(expiring_cxt);
	if (!OidIsValid(get_extension_oid("kyber", true)) || !scan_expirations(expiring_cxt, &expiring, &n, &proxies))
		return false;
	for (i = 0; i < n; i++)
	{
		HeapTuple	tuple;

		/* A table dropped meanwhile is taken as kyber.proxies is for this sweep, which passes it over. */
		if (expiring[i].relid == proxies || !HeapTupleIsValid(tuple = SearchSysCache1(RELOID, ObjectIdGetDatum(expiring[i].relid))))
			continue;
		expiring[i].owner = ((Form_pg_class) GETSTRUCT(tuple))->relowner;
		ReleaseSysCache(tuple);
		others = true;
	}
	if (n > 1)
		qsort(expiring, n, sizeof(Expiring), by_owner);
	nexpiring = n;
	expires = others || (OidIsValid(proxies) && has_rows(proxies));
	return expires || kyber_any_coalesced();
}

/* What the sweeper logged in the last minute, the last at the end. */
static LoggedOnce *logged = NULL;
static int	nlogged = 0;
static int	logged_cap = 0;
/* Until when no more of a kind is logged, as the sweeper before this one logged more of it than it could tell (SweepNotes). */
static TimestampTz quiet[KYBER_LOG_KINDS];

static void
note_logged(const LoggedOnce *l)
{
	if (nlogged == logged_cap)
	{
		logged_cap = Max(8, logged_cap * 2);
		logged = logged ? repalloc(logged, sizeof(LoggedOnce) * logged_cap) : MemoryContextAlloc(TopMemoryContext, sizeof(LoggedOnce) * logged_cap);
	}
	logged[nlogged++] = *l;
}

/* Whether something is due to be logged, noting that it is; what was logged more than a minute ago is let go. */
bool
kyber_sweeper_log_due(KyberSweepLog what, Oid of)
{
	LoggedOnce	l = {what, of, GetCurrentTimestamp()};
	bool		due = true;
	int			kept = 0;
	int			i;

	for (i = 0; i < nlogged; i++)
		if (!TimestampDifferenceExceeds(logged[i].at, l.at, 60 * 1000))
		{
			if (logged[i].what == what && logged[i].of == of)
				due = false;
			logged[kept++] = logged[i];
		}
	nlogged = kept;
	due = due && l.at >= quiet[what];
	if (due)
		note_logged(&l);
	return due;
}

/*
 * An error that may pass, which no coalesced write brought about: the write is tried again. Any other
 * is that write's refusal, and it is dropped: a constraint, a trigger that fails, whatever its
 * SQLSTATE.
 */
bool
kyber_error_passes(const ErrorData *e)
{
	int			category = ERRCODE_TO_CATEGORY(e->sqlerrcode);

	return category == ERRCODE_TRANSACTION_ROLLBACK || category == ERRCODE_OPERATOR_INTERVENTION ||
		category == ERRCODE_INSUFFICIENT_RESOURCES || category == ERRCODE_SYSTEM_ERROR ||
		e->sqlerrcode == ERRCODE_LOCK_NOT_AVAILABLE || e->sqlerrcode == ERRCODE_QUERY_CANCELED;
}

/* ---------- rows that refused */

/* A table's rows that refused, or NULL; made where create is set. */
static HeldRows *
find_held(Oid relid, bool create)
{
	HeldRows   *h;
	int			i;

	for (i = 0; i < nhelds; i++)
		if (helds[i]->relid == relid)
			return helds[i];
	if (!create)
		return NULL;
	if (held_cxt == NULL)
		held_cxt = AllocSetContextCreate(TopMemoryContext, "kyber sweeper held rows", ALLOCSET_SMALL_SIZES);
	if (nhelds == helds_cap)
	{
		helds_cap = Max(8, helds_cap * 2);
		helds = helds ? repalloc(helds, sizeof(HeldRows *) * helds_cap) : MemoryContextAlloc(held_cxt, sizeof(HeldRows *) * helds_cap);
	}
	h = MemoryContextAllocZero(held_cxt, sizeof(HeldRows));
	h->relid = relid;
	helds[nhelds++] = h;
	return h;
}

/* Whether a table has room for another row that refused. */
static bool
held_room(Oid relid)
{
	HeldRows   *h = find_held(relid, false);

	return held_total < HELD_MAX && (h == NULL || h->n < HELD_TABLE_MAX);
}

/* Remembers a row of a table that refused, or whose delete alone was slow, to be tried again a second from now, where there is room. */
static void
hold_row(Oid relid, Oid tableoid, const ItemPointerData *tid, TransactionId xmin, bool slow)
{
	HeldRows   *h;
	HeldRow    *r;

	if (!held_room(relid))
	{
		turn_unheld = true;
		return;
	}
	h = find_held(relid, true);
	if (h->n == h->cap)
	{
		int			cap = Min(Max(64, h->cap * 2), HELD_TABLE_MAX);

		h->rows = h->rows ? repalloc(h->rows, sizeof(HeldRow) * cap) : MemoryContextAlloc(held_cxt, sizeof(HeldRow) * cap);
		h->cap = cap;
	}
	r = &h->rows[h->n++];
	r->tableoid = tableoid;
	ItemPointerCopy(tid, &r->tid);
	r->xmin = xmin;
	r->wait = 1;
	r->slow = slow;
	r->due = TimestampTzPlusMilliseconds(GetCurrentTimestamp(), slow ? 0 : 1000);
	held_total++;
	slow_total += slow;
}

/* Whether two are one row. Its sweeper and its process each have their own. */
static bool
same_row(const SlowRow *a, const SlowRow *b)
{
	return a->tableoid == b->tableoid && a->xmin == b->xmin && ItemPointerEquals(unconstify(ItemPointerData *, &a->tid), unconstify(ItemPointerData *, &b->tid));
}

static bool
held_is(const HeldRow *held, const SlowRow *row)
{
	return held->tableoid == row->tableoid && held->xmin == row->xmin && ItemPointerEquals(unconstify(ItemPointerData *, &held->tid), unconstify(ItemPointerData *, &row->tid));
}

/* A held row's index, or -1. */
static int
find_row(const HeldRows *h, const SlowRow *row)
{
	int			i;

	for (i = 0; h != NULL && i < h->n; i++)
		if (held_is(&h->rows[i], row))
			return i;
	return -1;
}

/* Holds a slow row an earlier sweeper of the database found, as it held it. */
static void
hold_slow_row(const SlowRow *row)
{
	HeldRows   *h;

	if (!held_room(row->relid) || find_row(find_held(row->relid, false), row) >= 0)
		return;
	hold_row(row->relid, row->tableoid, &row->tid, row->xmin, true);
	h = find_held(row->relid, false);
	h->rows[h->n - 1].wait = row->wait;
	h->rows[h->n - 1].due = row->due;
}

/* Forgets a table's row i, whose place the last takes. */
static void
forget_row(HeldRows *h, int i)
{
	slow_total -= h->rows[i].slow;
	h->rows[i] = h->rows[--h->n];
	held_total--;
}

/* Forgets the rows of tables that no longer expire, and the tables that have none. */
static void
prune_held(void)
{
	int			kept = 0;
	int			i;
	int			j;

	for (i = 0; i < nhelds; i++)
	{
		bool		keep = helds[i]->n > 0 || helds[i]->gate_wait > 0;

		for (j = 0; j < nexpiring && keep; j++)
			if (expiring[j].relid == helds[i]->relid)
				break;
		if (keep && j < nexpiring)
			helds[kept++] = helds[i];
		else
		{
			while (helds[i]->n > 0)
				forget_row(helds[i], helds[i]->n - 1);
			if (helds[i]->rows != NULL)
				pfree(helds[i]->rows);
			pfree(helds[i]);
		}
	}
	nhelds = kept;
}

/* ---------- a table's sweep */

/* A table being swept, in sweep_cxt. */
typedef struct Sweeping
{
	Oid			relid;
	const char *name;			/* quoted, with its schema */
	const char *column;			/* quoted */
	const char *one;			/* the delete of one row by its place, and of many (delete_row, delete_block) */
	const char *many[2];
	TimestampTz mark;			/* behind its gate, only the rows that expired after it go; 0 for all */
	bool		any_held;		/* it holds rows, which its deletes leave out: the arrays of held_arrays */
	Datum		held[3];
	uint64		deleted;
	const char *failure;		/* why the first that refused did, for the log */
	bool		more;			/* the next sweep goes on from next */
	SweepCursor next;
} Sweeping;

/*
 * A table's rows that refused, as the three arrays the deletes leave them out by: false where it has
 * none, the arrays empty.
 */
static bool
held_arrays(HeldRows *h, Datum *values)
{
	int			n = h != NULL ? h->n : 0;
	Datum	   *oids = palloc(sizeof(Datum) * Max(n, 1));
	Datum	   *tids = palloc(sizeof(Datum) * Max(n, 1));
	Datum	   *xmins = palloc(sizeof(Datum) * Max(n, 1));
	int			i;

	for (i = 0; i < n; i++)
	{
		oids[i] = ObjectIdGetDatum(h->rows[i].tableoid);
		tids[i] = PointerGetDatum(&h->rows[i].tid);
		xmins[i] = TransactionIdGetDatum(h->rows[i].xmin);
	}
	values[0] = PointerGetDatum(construct_array(oids, n, OIDOID, sizeof(Oid), true, TYPALIGN_INT));
	values[1] = PointerGetDatum(construct_array(tids, n, TIDOID, sizeof(ItemPointerData), false, TYPALIGN_SHORT));
	values[2] = PointerGetDatum(construct_array(xmins, n, XIDOID, sizeof(TransactionId), true, TYPALIGN_INT));
	return n > 0;
}

/* What leaves out a table's rows that refused, given as $1, $2 and $3, from a statement on it as t. */
#define LEAVE_OUT_HELD " AND NOT EXISTS (SELECT FROM unnest($1, $2, $3) AS h (o, c, x) WHERE h.o = t.tableoid AND h.c = t.ctid AND h.x = t.xmin)"

/* Expired rows a sweep read, to try: each by its partition, its place and the transaction that wrote it, and its time. */
typedef struct ReadRows
{
	int			n;
	Oid		   *relids;
	ItemPointerData *tids;
	TransactionId *xmins;
	TimestampTz *ats;
} ReadRows;

/* A statement of a sweep, for its box: a delete (delete_call), or a read (read_call). */
typedef struct SweepCall
{
	const char *sql;
	int			nargs;
	Oid		   *types;
	Datum	   *values;
	uint64		processed;

	/* A read's. */
	bool		by_index;		/* its plan keeps to the index on the column */
	int			count;			/* how many rows it is to give */
	Portal		portal;			/* once begun: the next rows go on from its last */
	ReadRows	rows;
} SweepCall;

static void
delete_call(void *arg)
{
	SweepCall  *c = arg;

	if (SPI_execute_with_args(c->sql, c->nargs, c->types, c->values, NULL, false, 0) != SPI_OK_DELETE)
		elog(ERROR, "kyber: a statement of the sweep failed: %s", c->sql);
	c->processed = SPI_processed;
}

/*
 * Until the nest level ends, a read of expired rows keeps to the index that leads with the column, which
 * kyber.expiry asks for and which gives the newest as it goes. Any other plan reads or sorts every expired
 * row before it gives the first, or reads the whole table for a few, as statistics from before a backlog
 * went have it do.
 */
static void
keep_to_index(void)
{
	static const char *const plan[][2] = {{"enable_indexscan", "on"}, {"enable_seqscan", "off"}, {"enable_bitmapscan", "off"}, {"enable_sort", "off"}};
	int			i;

	for (i = 0; i < lengthof(plan); i++)
		(void) set_config_option(plan[i][0], plan[i][1], PGC_USERSET, PGC_S_SESSION, GUC_ACTION_SAVE, true, 0, false);
}

/*
 * Begins a read, or goes on with it. By another plan than the index's, past a few million rows, it takes
 * longer than a turn, and would at every turn.
 */
static void
read_call(void *arg)
{
	SweepCall  *c = arg;
	ReadRows   *rows = &c->rows;
	uint64		i;

	if (c->portal == NULL)
	{
		int			nest = NewGUCNestLevel();

		if (c->by_index)
			keep_to_index();
		c->portal = SPI_cursor_open_with_args(NULL, c->sql, c->nargs, c->types, c->values, NULL, false, CURSOR_OPT_NO_SCROLL);
		AtEOXact_GUC(true, nest);
	}
	SPI_cursor_fetch(c->portal, true, c->count);
	rows->n = (int) SPI_processed;
	rows->relids = palloc(sizeof(Oid) * Max(rows->n, 1));
	rows->tids = palloc(sizeof(ItemPointerData) * Max(rows->n, 1));
	rows->xmins = palloc(sizeof(TransactionId) * Max(rows->n, 1));
	rows->ats = palloc(sizeof(TimestampTz) * Max(rows->n, 1));
	for (i = 0; i < SPI_processed; i++)
	{
		HeapTuple	tuple = SPI_tuptable->vals[i];
		TupleDesc	desc = SPI_tuptable->tupdesc;
		bool		isnull;

		rows->relids[i] = DatumGetObjectId(SPI_getbinval(tuple, desc, 1, &isnull));
		ItemPointerCopy((ItemPointer) DatumGetPointer(SPI_getbinval(tuple, desc, 2, &isnull)), &rows->tids[i]);
		rows->xmins[i] = DatumGetTransactionId(SPI_getbinval(tuple, desc, 3, &isnull));
		rows->ats[i] = DatumGetTimestampTz(SPI_getbinval(tuple, desc, 4, &isnull));
	}
	SPI_freetuptable(SPI_tuptable);
}

/* What became of a statement of a sweep. */
typedef enum Swept
{
	SWEPT,						/* its rows went, or were read */
	SWEPT_REFUSED,				/* one of them refused: a foreign key that does not cascade, a trigger that failed, whatever its error */
	SWEPT_LOCKED,				/* it met another session's lock */
	SWEPT_SLOW,					/* it ran past its box */
	SWEPT_CUT,					/* its turn ended first, or the sweeper is to end: nothing is said of its rows */
	SWEPT_NOT_RUN,				/* its turn was over before it */
} Swept;

/*
 * Runs a statement of a sweep within its box, waiting lock_ms at most for a lock. An error is its rows'
 * refusal, whatever it is: raised, it would undo what the rest of the turn did, at each sweep. The first
 * is kept for the log.
 */
static Swept
sweep_run(Sweeping *s, void (*fn) (void *), SweepCall *c, int lock_ms)
{
	Swept		swept = SWEPT_SLOW;
	ErrorData  *e;
	KyberBox	box;

	LockTimeout = lock_ms;
	box = kyber_box_run(s->name, fn, c, &e);
	if (box == KYBER_BOX_RAN)
		return SWEPT;
	if (box == KYBER_BOX_NOT_RUN)
		return SWEPT_NOT_RUN;
	if (box == KYBER_BOX_CUT)
	{
		FreeErrorData(e);
		return SWEPT_CUT;
	}
	if (box == KYBER_BOX_FAILED)
		swept = e->sqlerrcode == ERRCODE_LOCK_NOT_AVAILABLE ? SWEPT_LOCKED : SWEPT_REFUSED;
	if (s->failure == NULL)
		s->failure = MemoryContextStrdup(sweep_cxt, e->message);
	FreeErrorData(e);
	return swept;
}

static Swept
sweep_delete(Sweeping *s, const char *sql, int nargs, Oid *types, Datum *values, int lock_ms)
{
	SweepCall	c = {sql, nargs, types, values};
	Swept		swept = sweep_run(s, delete_call, &c, lock_ms);

	if (swept == SWEPT)
		s->deleted += c.processed;
	return swept;
}

/* Deletes one row of those read, by a statement of its own, which plans in a fraction of the time one for many does. */
static Swept
delete_row(Sweeping *s, const ReadRows *rows, int i)
{
	Oid			types[] = {OIDOID, TIDOID};
	Datum		values[] = {ObjectIdGetDatum(rows->relids[i]), PointerGetDatum(&rows->tids[i])};

	if (s->one == NULL)
		s->one = MemoryContextStrdup(sweep_cxt, psprintf("DELETE FROM %s WHERE tableoid = $1 AND ctid = $2 AND %s <= pg_catalog.now()", s->name, s->column));
	return sweep_delete(s, s->one, 2, types, values, LOCK_LOOK_MS);
}

/*
 * Deletes rows lo to hi of those read, by their places: the table's own, or of whatever partitions they
 * are in. The places the scan looks for are a subquery's, so that the planner takes them for a few: told
 * how many, it reads the whole table in place of looking for them, for any block of more than a few
 * hundredths of it.
 */
static Swept
delete_block(Sweeping *s, const ReadRows *rows, int lo, int hi)
{
	Oid			types[] = {TIDARRAYOID, OIDARRAYOID};
	Datum	   *oids = palloc(sizeof(Datum) * (hi - lo));
	Datum	   *tids = palloc(sizeof(Datum) * (hi - lo));
	Datum		values[2];
	bool		own = true;
	int			i;

	for (i = lo; i < hi; i++)
	{
		oids[i - lo] = ObjectIdGetDatum(rows->relids[i]);
		tids[i - lo] = PointerGetDatum(&rows->tids[i]);
		own = own && rows->relids[i] == s->relid;
	}
	if (s->many[own] == NULL)
		s->many[own] = MemoryContextStrdup(sweep_cxt,
										   own ? psprintf("DELETE FROM ONLY %s WHERE ctid = ANY ((SELECT $1)::pg_catalog.tid[]) AND %s <= pg_catalog.now()", s->name, s->column) :
										   psprintf("DELETE FROM %s AS t USING unnest($1, $2) AS h (c, o) WHERE t.ctid = ANY ((SELECT $1)::pg_catalog.tid[]) AND t.tableoid = h.o AND t.ctid = h.c AND t.%s <= pg_catalog.now()", s->name, s->column));
	values[0] = PointerGetDatum(construct_array(tids, hi - lo, TIDOID, sizeof(ItemPointerData), false, TYPALIGN_SHORT));
	values[1] = PointerGetDatum(construct_array(oids, hi - lo, OIDOID, sizeof(Oid), true, TYPALIGN_INT));
	return sweep_delete(s, s->many[own], own ? 1 : 2, types, values, LOCK_LOOK_MS);
}

/* A pass from the newest row. */
static void
cursor_top(SweepPass pass, int block, int wary, SweepCursor *next)
{
	memset(next, 0, sizeof(SweepCursor));
	next->pass = pass;
	next->top = true;
	next->block = block;
	next->wary = wary;
}

/* Moves a pass on past row i of those read. */
static void
cursor_at(const ReadRows *rows, int i, SweepCursor *next)
{
	next->top = false;
	next->at = rows->ats[i];
	next->tableoid = rows->relids[i];
	ItemPointerCopy(&rows->tids[i], &next->tid);
}

/*
 * Deletes rows lo to hi of those read together, and where they refuse, each half of them, down to the
 * rows that refuse alone, which are held and counted in *refused: a few among many are found in a few
 * deletes each. Each delete spends one of *tries. False once they are spent, or the turn is over.
 *
 * Rows that did not go in their box, or took twice the time their block was to take before the turn
 * ended, have one among them that is slow, most likely. Halving them would spend a box at each step, so
 * the next turn goes through as many in a thousand parts: a row at a time, for a thousand or fewer.
 */
static bool
halve(Sweeping *s, const ReadRows *rows, int lo, int hi, SweepCursor *at, int *tries, int *refused)
{
	Swept		swept;

	if (*tries == 0)
		return false;
	(*tries)--;
	swept = hi - lo == 1 ? delete_row(s, rows, lo) : delete_block(s, rows, lo, hi);
	if (swept == SWEPT_NOT_RUN)
		return false;
	if (swept == SWEPT_CUT || (swept == SWEPT_SLOW && hi - lo > 1))
	{
		if (box_given >= SWEEP_BLOCK_MS)
		{
			at->block = Max((hi - lo) / SWEEP_ROWS, 1);
			at->wary = hi - lo + SWEEP_SEEK;	/* and the rows that expire meanwhile, which come before them */
		}
		return false;
	}
	if (swept != SWEPT)
	{
		int			mid = lo + (hi - lo) / 2;

		if (hi - lo > 1)
			return halve(s, rows, lo, mid, at, tries, refused) && halve(s, rows, mid, hi, at, tries, refused);
		hold_row(s->relid, rows->relids[lo], &rows->tids[lo], rows->xmins[lo], swept == SWEPT_SLOW);
		(*refused)++;
	}
	cursor_at(rows, hi - 1, at);
	return true;
}

/* A row a table holds, to tell it among those read. */
typedef struct HeldKey
{
	Oid			tableoid;
	TransactionId xmin;
	ItemPointerData tid;
	uint16		zero;
} HeldKey;

static HeldKey
held_key(Oid tableoid, TransactionId xmin, const ItemPointerData *tid)
{
	HeldKey		key;

	memset(&key, 0, sizeof(key));
	key.tableoid = tableoid;
	key.xmin = xmin;
	ItemPointerCopy(tid, &key.tid);
	return key;
}

/* Leaves out of the rows read those the table holds. The set of them is made once for a turn, in cxt, and only where a row was read. */
static void
leave_out_held(const HeldRows *h, HTAB **set, MemoryContext cxt, ReadRows *rows)
{
	HeldKey		key;
	int			kept = 0;
	int			i;

	if (h == NULL || h->n == 0 || rows->n == 0)
		return;
	if (*set == NULL)
	{
		HASHCTL		ctl;

		memset(&ctl, 0, sizeof(ctl));
		ctl.keysize = sizeof(HeldKey);
		ctl.entrysize = sizeof(HeldKey);
		ctl.hcxt = cxt;
		*set = hash_create("kyber held rows", h->n, &ctl, HASH_ELEM | HASH_BLOBS | HASH_CONTEXT);
		for (i = 0; i < h->n; i++)
		{
			key = held_key(h->rows[i].tableoid, h->rows[i].xmin, &h->rows[i].tid);
			(void) hash_search(*set, &key, HASH_ENTER, NULL);
		}
	}
	for (i = 0; i < rows->n; i++)
	{
		key = held_key(rows->relids[i], rows->xmins[i], &rows->tids[i]);
		if (hash_search(*set, &key, HASH_FIND, NULL) != NULL)
			continue;
		rows->relids[kept] = rows->relids[i];
		ItemPointerCopy(&rows->tids[i], &rows->tids[kept]);
		rows->xmins[kept] = rows->xmins[i];
		rows->ats[kept] = rows->ats[i];
		kept++;
	}
	rows->n = kept;
}

/* How many rows are in the next block: where its turn has less than two blocks' time left, as many as take half of that, so that few are cut. */
static int
block_rows(const SweepCursor *at)
{
	return Max((int) ((int64) at->block * Min(kyber_turn_left(), 2 * SWEEP_BLOCK_MS) / (2 * SWEEP_BLOCK_MS)), 1);
}

/*
 * Goes through a table's expired rows in blocks, past those held, until its turn ends or it has spent
 * SWEEP_ROWS deletes. Each row it tries is gone then, or held, so the next sweep starts from the newest
 * again, and rows that expire meanwhile wait for no backlog. But where some that refused found no room
 * to be held, and it spent every delete, the next would spend them on the same: that one goes on from the
 * last it tried (PASS_ORDER), in an order that passes by none, which Postgres sorts the rows that expire
 * at one instant for.
 *
 * A block is as many rows as take SWEEP_BLOCK_MS at the pace of the last, and twice as many as that at
 * most, so that a backlog goes at nearly the speed of one delete, and the end of a turn takes little
 * back; and no more than went for each that refused in the last, so that where most refuse they are tried
 * one at a time, as halving them would take twice the deletes.
 */
static void
sweep_blocks(Sweeping *s, const SweepCursor *from)
{
	SweepCursor at = *from;
	bool		ordered = at.pass == PASS_ORDER;
	const HeldRows *h = find_held(s->relid, false);
	Oid			types[] = {TIMESTAMPTZOID, TIMESTAMPTZOID, OIDOID, TIDOID};
	Datum		values[] = {TimestampTzGetDatum(s->mark), TimestampTzGetDatum(at.at), ObjectIdGetDatum(at.tableoid), PointerGetDatum(&from->tid)};
	SweepCall	read = {NULL, 4, types, values};
	MemoryContext outer = CurrentMemoryContext;
	MemoryContext block_cxt = AllocSetContextCreate(outer, "kyber sweep block", ALLOCSET_DEFAULT_SIZES);
	HTAB	   *held = NULL;
	int			tries = SWEEP_ROWS;
	bool		over = false;
	bool		oldest = false;

	read.sql = psprintf("SELECT t.tableoid, t.ctid, t.xmin, t.%s FROM %s AS t WHERE t.%s <= pg_catalog.now()%s%s ORDER BY t.%s DESC%s",
						s->column, s->name, s->column,
						s->mark != 0 ? psprintf(" AND t.%s > $1", s->column) : "",
						ordered && !at.top ? psprintf(" AND (t.%s, t.tableoid, t.ctid) < ($2, $3, $4)", s->column) : "",
						s->column, ordered ? ", t.tableoid DESC, t.ctid DESC" : "");
	read.by_index = true;
	while (!over && !oldest)
	{
		Swept		swept;
		int			lo = 0;

		MemoryContextReset(block_cxt);
		MemoryContextSwitchTo(block_cxt);
		read.count = Max(block_rows(&at), SWEEP_ROWS);
		swept = sweep_run(s, read_call, &read, LOCK_WAIT_MS);
		if (swept != SWEPT)
		{
			/* One that failed leaves the next sweep to delete them all again. */
			over = true;
			oldest = swept != SWEPT_CUT && swept != SWEPT_NOT_RUN;
			break;
		}
		oldest = read.rows.n < read.count;
		leave_out_held(h, &held, outer, &read.rows);
		while (lo < read.rows.n && !over)
		{
			TimestampTz began = GetCurrentTimestamp();
			int			hi = Min(lo + block_rows(&at), read.rows.n);
			int			refused = 0;

			if (halve(s, &read.rows, lo, hi, &at, &tries, &refused))
			{
				double		block = (hi - lo) * SWEEP_BLOCK_MS * 1000.0 / Max(GetCurrentTimestamp() - began, 1);

				block = Min(block, at.wary > 0 ? at.block : at.block * 2.0);
				if (refused > 0)
					block = Min(block, (hi - lo) / refused);
				at.block = (int) Max(Min(block, SWEEP_BLOCK_MAX), 1);
				at.wary = Max(at.wary - (hi - lo), 0);
				lo = hi;
			}
			else
			{
				over = true;
				oldest = false;
			}
		}
	}
	MemoryContextSwitchTo(outer);
	MemoryContextDelete(block_cxt);
	if (oldest)
		return;
	if (!ordered && turn_unheld && tries == 0)
		cursor_top(PASS_ORDER, at.block, 0, &at);
	s->next = at;
	s->more = true;
}

/*
 * Deletes a table's expired rows one at a time past those another session holds, the newest first, from
 * past *from where it is set, up to SWEEP_ROWS: the rows locked are passed by, a row whose delete meets a
 * lock gives up at once and stays until the next sweep, and after LOCKED_IN_A_ROW of those in a row, as
 * when a table the deletes cascade to is locked, the rest wait for the next sweep, which goes on from
 * there. Where there are more than SWEEP_ROWS, or than its turn lets it go through, the next goes on in
 * blocks, to which a row that is locked is one that refuses.
 */
static void
pass_locked(Sweeping *s, const SweepCursor *from)
{
	SweepCursor at;
	Oid			types[] = {OIDARRAYOID, TIDARRAYOID, XIDARRAYOID, TIMESTAMPTZOID, OIDOID, TIDOID};
	Datum		values[6];
	SweepCall	read = {NULL, 6, types, values};
	Swept		swept;
	int			waits = 0;
	int			i;

	if (from != NULL)
		at = *from;
	else
		cursor_top(PASS_LOCKED, 1, 0, &at);
	memcpy(values, s->held, sizeof(s->held));
	values[3] = TimestampTzGetDatum(at.at);
	values[4] = ObjectIdGetDatum(at.tableoid);
	values[5] = PointerGetDatum(&at.tid);
	/* A table's rows are told apart by their partition and their place, which partitions number alike. */
	read.sql = psprintf("SELECT t.tableoid, t.ctid, t.xmin, t.%s FROM %s AS t WHERE t.%s <= pg_catalog.now()%s%s ORDER BY t.%s DESC, t.tableoid DESC, t.ctid DESC LIMIT %d FOR UPDATE OF t SKIP LOCKED",
						s->column, s->name, s->column, s->any_held ? LEAVE_OUT_HELD : "",
						at.top ? "" : psprintf(" AND (t.%s, t.tableoid, t.ctid) < ($4, $5, $6)", s->column), s->column, SWEEP_ROWS);
	read.count = SWEEP_ROWS;
	swept = sweep_run(s, read_call, &read, LOCK_WAIT_MS);
	for (i = 0; swept == SWEPT && i < read.rows.n && waits < LOCKED_IN_A_ROW; i++)
	{
		Swept		gone = delete_row(s, &read.rows, i);

		if (gone == SWEPT_CUT || gone == SWEPT_NOT_RUN)
			swept = gone;
		else
		{
			waits = gone == SWEPT_LOCKED ? waits + 1 : 0;
			if (gone == SWEPT_REFUSED || gone == SWEPT_SLOW)
				hold_row(s->relid, read.rows.relids[i], &read.rows.tids[i], read.rows.xmins[i], gone == SWEPT_SLOW);
			cursor_at(&read.rows, i, &at);
		}
	}
	if (swept == SWEPT_CUT || swept == SWEPT_NOT_RUN)
		cursor_top(PASS_BLOCKS, 1, SWEEP_SEEK, &at);
	else if (swept == SWEPT && waits < LOCKED_IN_A_ROW && read.rows.n == SWEEP_ROWS)
		cursor_top(PASS_BLOCKS, SWEEP_ROWS, 0, &at);
	else if (waits < LOCKED_IN_A_ROW)
		return;					/* it reached the oldest, or its read failed: the next sweep deletes them all again */
	s->next = at;
	s->more = true;
}

/*
 * Tries again, each alone, a table's rows that refused and are due, up to SWEEP_ROWS of them, while
 * its turn lasts. One that goes, or is no longer there, is forgotten; one that refuses again, a lock's
 * refusal among them, which comes at once, waits twice as long, up to HELD_WAIT_MAX seconds. One that
 * is slow alone is another process's (tend_long_rows).
 */
static void
retry_held(Sweeping *s, HeldRows *h)
{
	TimestampTz now = GetCurrentTimestamp();
	Oid			types[] = {OIDOID, TIDOID, XIDOID};
	char	   *sql = NULL;
	int			tries = 0;
	int			i = 0;

	while (h != NULL && i < h->n && tries < SWEEP_ROWS)
	{
		HeldRow    *r = &h->rows[i];
		Datum		values[3];
		Swept		swept;

		if (r->slow || r->due > now)
		{
			i++;
			continue;
		}
		if (sql == NULL)
			sql = psprintf("DELETE FROM %s WHERE tableoid = $1 AND ctid = $2 AND xmin = $3 AND %s <= pg_catalog.now()", s->name, s->column);
		tries++;
		values[0] = ObjectIdGetDatum(r->tableoid);
		values[1] = PointerGetDatum(&r->tid);
		values[2] = TransactionIdGetDatum(r->xmin);
		swept = sweep_delete(s, sql, 3, types, values, LOCK_LOOK_MS);
		if (swept == SWEPT_CUT || swept == SWEPT_NOT_RUN)
			return;
		if (swept == SWEPT)
		{
			forget_row(h, i);
			continue;
		}
		if (swept == SWEPT_SLOW)
		{
			r->slow = true;
			slow_total++;
			r->wait = 1;
			r->due = now;
		}
		else
		{
			r->wait = Min(r->wait * 2, HELD_WAIT_MAX);
			r->due = TimestampTzPlusMilliseconds(now, r->wait * 1000);
		}
		i++;
	}
}

/*
 * Deletes a table's expired rows: all at once, past the rows that refused before, and where another
 * refuses and holds the whole delete back, the rest in blocks, and by halves, until those that refuse
 * alone are found, which are held (sweep_blocks). Each is left out of the deletes until it is due, when
 * it is tried alone (retry_held).
 *
 * Where a delete of them all did not end in its time there are more than a turn deletes, or one is slow:
 * the next turn goes through them in blocks, each of which it keeps, the newest few a row at a time first.
 * A row that is slow alone is another process's to delete (LongRow). One that met another session's lock
 * goes on past the rows locked (pass_locked). Each goes on at the next sweep where the turn ends first.
 *
 * Behind a closed gate (HeldRows.gate_wait), only the rows that expired after its mark are deleted, in
 * blocks, and none it holds is tried again.
 */
static void
delete_expired(Sweeping *s, const SweepCursor *from)
{
	HeldRows   *h = find_held(s->relid, false);
	Oid			types[] = {OIDARRAYOID, TIDARRAYOID, XIDARRAYOID};
	SweepCursor top;
	char	   *sql;

	if (s->mark != 0)
	{
		cursor_top(PASS_BLOCKS, h->gate_block, h->gate_wary, &top);
		sweep_blocks(s, &top);
		h->gate_block = s->more ? s->next.block : SWEEP_ROWS;
		h->gate_wary = s->more ? s->next.wary : 0;
		return;
	}
	if (from != NULL && from->pass != PASS_LOCKED)
		sweep_blocks(s, from);
	else
	{
		s->any_held = held_arrays(h, s->held);
		sql = psprintf("DELETE FROM %s AS t WHERE t.%s <= pg_catalog.now()%s", s->name, s->column, s->any_held ? LEAVE_OUT_HELD : "");
		switch (sweep_delete(s, sql, s->any_held ? 3 : 0, types, s->held, LOCK_WAIT_MS))
		{
			case SWEPT:
			case SWEPT_NOT_RUN:
				break;
			case SWEPT_LOCKED:
				pass_locked(s, from);
				break;
			case SWEPT_CUT:
			case SWEPT_SLOW:
				cursor_top(PASS_BLOCKS, 1, SWEEP_SEEK, &s->next);
				s->more = true;
				break;
			case SWEPT_REFUSED:
				cursor_top(PASS_BLOCKS, SWEEP_ROWS, 0, &top);
				sweep_blocks(s, &top);
				break;
		}
	}
	retry_held(s, h);
}

/* A table's cursor, or NULL. */
static SweepCursor *
find_cursor(Oid relid)
{
	int			i;

	for (i = 0; i < ncursors; i++)
		if (cursors[i].relid == relid)
			return &cursors[i];
	return NULL;
}

/* Keeps a table's cursor, or drops it when next is NULL. */
static void
set_cursor(Oid relid, const SweepCursor *next)
{
	SweepCursor *c = find_cursor(relid);

	if (next == NULL)
	{
		if (c != NULL)
			*c = cursors[--ncursors];
		return;
	}
	if (c == NULL)
	{
		if (ncursors == cursors_cap)
		{
			cursors_cap = Max(8, cursors_cap * 2);
			cursors = cursors ? repalloc(cursors, sizeof(SweepCursor) * cursors_cap) : MemoryContextAlloc(TopMemoryContext, sizeof(SweepCursor) * cursors_cap);
		}
		c = &cursors[ncursors++];
	}
	*c = *next;
	c->relid = relid;
}

/*
 * Moves a table's gate (HeldRows.gate_wait) after its turn. A turn that met a refusal with no room to
 * hold it closes the gate, a second at first and twice as long each time a turn at the open gate meets
 * one again, up to HELD_WAIT_MAX; behind the gate, one that meets a refusal among the rows that expired
 * after the mark moves the mark up. A turn at the open gate that went through the table without one
 * opens it for good.
 */
static void
gate_table(Oid relid, bool gated, bool committed, bool more, TimestampTz turn_now)
{
	HeldRows   *h = find_held(relid, turn_unheld);

	if (h == NULL)
		return;
	if (gated)
	{
		if (turn_unheld)
			h->mark = turn_now;
	}
	else if (turn_unheld)
	{
		if (h->gate_wait == 0)
			h->gate_block = SWEEP_ROWS;
		h->gate_wait = h->gate_wait > 0 ? Min(h->gate_wait * 2, HELD_WAIT_MAX) : 1;
		h->gate_due = TimestampTzPlusMilliseconds(GetCurrentTimestamp(), h->gate_wait * 1000);
		h->mark = turn_now;
	}
	else if (committed && !more)
		h->gate_wait = 0;
	turn_unheld = false;
}

/* Drops the cursors of tables that no longer expire. */
static void
prune_cursors(void)
{
	int			kept = 0;
	int			i;
	int			j;

	for (i = 0; i < ncursors; i++)
		for (j = 0; j < nexpiring; j++)
			if (expiring[j].relid == cursors[i].relid)
			{
				cursors[kept++] = cursors[i];
				break;
			}
	ncursors = kept;
}

/*
 * What a role's code leaves in the sweeper that no end of a transaction undoes: a session advisory lock, which the
 * sweeper would hold for every other role until it ends, and random()'s seed (setseed), which would make the next
 * role's random() one the last could tell. The seed goes back to one nobody chose, from the clock, as the worker's does
 * after each run (reset_session_state): a strong random seed cost a tenth of the sweeper's time for each write. The rest
 * that outlives a transaction, a prepared statement, a cursor WITH HOLD, a temporary table, LISTEN and DISCARD, a
 * security-restricted operation refuses.
 */
void
kyber_role_leftovers(void)
{
	/* An error's rollback puts back the user and security context, not the session's user (kyber_role_scope_begin). */
	if (GetSessionUserId() != GetAuthenticatedUserId())
		SetSessionAuthorization(GetAuthenticatedUserId(), true);
	LockReleaseSession(USER_LOCKMETHOD);
	(void) DirectFunctionCall1(setseed, Float8GetDatum((double) (GetCurrentTimestamp() % 2000000) / 1000000.0 - 1.0));
}

/*
 * The session is the role's too, as a rerun's is (worker.c, enter_role): session_user and is_superuser read what they
 * would in a session of the role's own, not the sweeper's superuser, whom a policy's WITH CHECK or a trigger that asks
 * would take the write for. The session's user is set first, which Postgres does only outside a security-restricted
 * context, and set back last.
 */
void
kyber_role_scope_begin(KyberRoleScope *scope, Oid role)
{
	GetUserIdAndSecContext(&scope->save_user, &scope->save_sec);
	scope->nest = NewGUCNestLevel();
	SetSessionAuthorization(role, superuser_arg(role));
	SetUserIdAndSecContext(role, scope->save_sec | SECURITY_LOCAL_USERID_CHANGE | SECURITY_RESTRICTED_OPERATION);
}

void
kyber_role_scope_end(KyberRoleScope *scope)
{
	/* false: as a rollback does, every setting made since goes back, the session's too, which a commit would keep. */
	AtEOXact_GUC(false, scope->nest);
	SetUserIdAndSecContext(scope->save_user, scope->save_sec);
	kyber_role_leftovers();
}

/*
 * In a transaction, as the owner of a table whose rows expire, under a fixed search_path, as a security-restricted
 * operation: runs fn(arg), with SPI and a snapshot. False, and *why set, for a table whose column is gone, or no longer a
 * timestamptz, which ALTER TABLE refuses to bring about; and without it for a table that is gone, its row with it at the
 * drop's commit. *name is the table's, quoted, with its schema.
 */
static bool
as_tables_owner(Oid relid, const char *attname, const char **name, const char **why, void (*fn) (void *), void *arg)
{
	HeapTuple	reltup = SearchSysCache1(RELOID, ObjectIdGetDatum(relid));
	HeapTuple	atttup = HeapTupleIsValid(reltup) ? SearchSysCacheAttName(relid, attname) : NULL;
	bool		ran = false;

	if (HeapTupleIsValid(reltup))
	{
		Form_pg_class rel = (Form_pg_class) GETSTRUCT(reltup);

		*name = MemoryContextStrdup(sweep_cxt, quote_qualified_identifier(get_namespace_name(rel->relnamespace), NameStr(rel->relname)));
		if (!HeapTupleIsValid(atttup) || ((Form_pg_attribute) GETSTRUCT(atttup))->attnum <= 0 ||
			getBaseType(((Form_pg_attribute) GETSTRUCT(atttup))->atttypid) != TIMESTAMPTZOID)
			*why = MemoryContextStrdup(sweep_cxt, psprintf("it has no timestamptz column \"%s\"", attname));
		else if (rel->relkind == RELKIND_RELATION || rel->relkind == RELKIND_PARTITIONED_TABLE)
		{
			KyberRoleScope scope;

			kyber_role_scope_begin(&scope, rel->relowner);
			(void) set_config_option("search_path", "pg_catalog, pg_temp", PGC_USERSET, PGC_S_SESSION, GUC_ACTION_SAVE, true, 0, false);
			if (SPI_connect() != SPI_OK_CONNECT)
				elog(ERROR, "kyber: SPI_connect failed");
			PushActiveSnapshot(GetTransactionSnapshot());
			fn(arg);
			PopActiveSnapshot();
			SPI_finish();
			kyber_role_scope_end(&scope);
			ran = true;
		}
	}
	if (HeapTupleIsValid(atttup))
		ReleaseSysCache(atttup);
	if (HeapTupleIsValid(reltup))
		ReleaseSysCache(reltup);
	return ran;
}


/* What sweep_table does as the table's owner. */
typedef struct SweepAsOwner
{
	Sweeping   *s;
	const SweepCursor *from;
} SweepAsOwner;

static void
sweep_as_owner(void *arg)
{
	SweepAsOwner *a = arg;

	delete_expired(a->s, a->from);
}

/*
 * Deletes a table's rows whose time has passed, in a transaction of its own, in its owner's turn. A
 * table another session holds a lock on against that, or waits for one, is passed over until the next
 * sweep, not waited on. What it could not delete, and an error, is logged at most once a minute.
 */
static void
sweep_table(const Expiring *e)
{
	int			interrupts = InterruptHoldoffCount;
	int			cancels = QueryCancelHoldoffCount;
	Sweeping   *s = MemoryContextAllocZero(sweep_cxt, sizeof(Sweeping));
	SweepCursor *kept = find_cursor(e->relid);
	SweepCursor from;
	HeldRows   *h = find_held(e->relid, false);
	SweepAsOwner a = {s, NULL};
	TimestampTz turn_now;
	bool		gated;
	volatile bool swept = false;	/* its transaction committed, its rows gone through as far as the turn went */
	volatile bool failed = false;	/* an error ended its transaction */

	/* now(), which a background worker's transactions take from here: no client message sets it. */
	SetCurrentStatementStartTimestamp();
	turn_now = GetCurrentStatementStartTimestamp();
	s->relid = e->relid;
	s->column = MemoryContextStrdup(sweep_cxt, quote_identifier(NameStr(e->attname)));
	gated = h != NULL && h->gate_wait > 0 && turn_now < h->gate_due;
	if (gated)
		s->mark = h->mark;
	turn_unheld = false;
	/* Behind its gate, a table's turn starts at its newest rows, and leaves its cursor where it was. */
	if (kept != NULL && !gated)
	{
		from = *kept;			/* a copy: the cursors move as they are kept and dropped */
		a.from = &from;
	}
	StartTransactionCommand();
	PG_TRY();
	{
		bool		free = ConditionalLockRelationOid(e->relid, RowExclusiveLock);
		bool		ran = false;

		if (free)
			ran = as_tables_owner(e->relid, NameStr(e->attname), &s->name, &s->failure, sweep_as_owner, &a);
		else if (SearchSysCacheExists1(RELOID, ObjectIdGetDatum(e->relid)))
		{
			s->name = MemoryContextStrdup(sweep_cxt, quote_qualified_identifier(get_namespace_name(get_rel_namespace(e->relid)), get_rel_name(e->relid)));
			s->failure = "another session holds or waits for a lock on it that deleting from it waits for";
		}
		kyber_sweeper_commit();
		swept = ran;
	}
	PG_CATCH();
	{
		ErrorData  *edata;

		/* The error zeroed both. */
		InterruptHoldoffCount = interrupts;
		QueryCancelHoldoffCount = cancels;
		MemoryContextSwitchTo(sweep_cxt);
		edata = CopyErrorData();
		FlushErrorState();
		AbortCurrentTransaction();
		/* The abort put the owner's settings back; not its session's advisory locks. */
		kyber_role_leftovers();
		s->deleted = 0;
		s->failure = edata->message;
		failed = true;
	}
	PG_END_TRY();
	MemoryContextSwitchTo(sweep_cxt);
	/*
	 * Moved on only by a sweep that committed: rows an error left untried are tried again, past locked
	 * rows from where it stopped, and in blocks from a delete of them all.
	 */
	if (swept && !gated)
		set_cursor(e->relid, s->more ? &s->next : NULL);
	else if (failed && a.from != NULL && from.pass != PASS_LOCKED)
		set_cursor(e->relid, NULL);
	gate_table(e->relid, gated, swept, s->more, turn_now);
	if (s->failure != NULL && !got_sigterm && kyber_sweeper_log_due(KYBER_LOG_ROWS, e->relid))
	{
		h = find_held(e->relid, false);
		if (h != NULL && h->gate_wait > 0)
			ereport(LOG,
					(errmsg("kyber's sweeper could not delete the expired rows of %s: %s", s->name ? s->name : "a table", s->failure),
					 errdetail("More of its rows refuse than the sweeper can hold: those that expired by %s wait %d s for its next try.",
							   timestamptz_to_str(h->mark), h->gate_wait)));
		else
			ereport(LOG,
					(errmsg("kyber's sweeper could not delete the expired rows of %s: %s", s->name ? s->name : "a table", s->failure),
					 errdetail("It tries again at its next sweep.")));
	}
	if (s->deleted > 0)
	{
		SpinLockAcquire(&sweep->mutex);
		my_slot->swept += s->deleted;
		SpinLockRelease(&sweep->mutex);
	}
	MemoryContextSwitchTo(TopMemoryContext);
	MemoryContextReset(sweep_cxt);
}

/* ---------- a row whose delete alone takes longer than the sweeper gives one */

/*
 * Such a row is deleted by a background process of its own, so that it goes, with every row its delete
 * cascades to, in one commit, and holds no other up meanwhile: a lapsed proxy with 300,000 connections,
 * a room with a million messages, or a row whose delete reads a large table for want of an index on the
 * column that references it. One runs at a time for a database, and the owners that have such rows take
 * turns, one row each. Sweeper and process share the row's LongDelete.
 */
typedef struct LongRow
{
	int			entry;			/* its place in sweep->longs */
	SlowRow		row;
	bool		logs;			/* its failure is due to be logged */
	int			ms;				/* how long it may take */
	NameData	attname;
} LongRow;

StaticAssertDecl(sizeof(LongRow) <= BGW_EXTRALEN, "kyber: a slow row does not fit a background worker's argument");

static LongRow long_row;			/* the process's own */
static int	long_at = -1;			/* in the sweeper, the place in sweep->longs of the row whose process runs */
static Oid	long_owner = InvalidOid;	/* the owner of it, or of the last */
static TimestampTz long_next = 0;	/* no other starts before then */

/* Ends a slow row's process's part, or that of one that never came up: the row, if it is still there, waits (LONG_ROW_REST), twice as long as before at the least. Under the mutex. */
static void
end_long_delete(LongDelete *l, TimestampTz now)
{
	l->running = false;
	l->pid = 0;
	l->row.wait = Min(Max(l->row.wait * 2, LONG_ROW_REST * (now - l->started_at) / USECS_PER_SEC), LONG_WAIT_MAX);
	l->row.due = TimestampTzPlusMilliseconds(now, l->row.wait * 1000);
}

/* Takes up the slow rows of this database that have had a process: each is held, and that of one may still run. */
static void
take_long_rows(void)
{
	LongDelete	left[LONG_DELETES];
	int			i;

	SpinLockAcquire(&sweep->mutex);
	memcpy(left, sweep->longs, sizeof(left));
	SpinLockRelease(&sweep->mutex);
	for (i = 0; i < LONG_DELETES; i++)
	{
		LongDelete *l = &left[i];

		if (l->dboid != MyDatabaseId || !held_room(l->row.relid))
			continue;
		hold_slow_row(&l->row);
		/* One that ended, its row gone, too: what a process did is read in one place (tend_long_rows). */
		if (l->running || l->gone)
			long_at = i;
	}
}

/* A place in sweep->longs for a slow row: its own, a free one, or that of the row tried longest ago. -1 where every one's process runs. Under the mutex. */
static int
long_delete_for(const SlowRow *row)
{
	int			at = -1;
	int			i;

	for (i = 0; i < LONG_DELETES; i++)
	{
		LongDelete *l = &sweep->longs[i];

		if (l->dboid == MyDatabaseId && same_row(&l->row, row))
			return i;
		if (l->running)
			continue;
		if (at < 0 || (OidIsValid(sweep->longs[at].dboid) && (!OidIsValid(l->dboid) || l->row.due < sweep->longs[at].row.due)))
			at = i;
	}
	return at;
}

/* Whether a table's rows expire by a column, of the tables read. */
static bool
is_expiring(const Expiring *tables, int n, Oid relid, const NameData *attname)
{
	int			i;

	for (i = 0; i < n; i++)
		if (tables[i].relid == relid && strcmp(NameStr(tables[i].attname), NameStr(*attname)) == 0)
			return true;
	return false;
}

/* The slow row a process of its own is due for: of the owner next after one, by OID, round from the highest to the lowest, the row due the longest, but for the one whose process runs. NULL where there is none; else with its table. */
static const HeldRow *
next_slow_row(Oid after, TimestampTz now, const SlowRow *running, const Expiring **table)
{
	const HeldRow *row = NULL;
	int			i;
	int			j;

	*table = NULL;
	for (i = 0; i < nhelds; i++)
	{
		const Expiring *t = NULL;

		for (j = 0; j < nexpiring && t == NULL; j++)
			if (expiring[j].relid == helds[i]->relid)
				t = &expiring[j];
		if (t == NULL || kyber_owner_rests_until(t->owner) != 0 ||
			(row != NULL && (uint32) (t->owner - after - 1) > (uint32) ((*table)->owner - after - 1)))
			continue;
		for (j = 0; j < helds[i]->n; j++)
		{
			const HeldRow *r = &helds[i]->rows[j];

			if (r->slow && r->due <= now && (running == NULL || !held_is(r, running)) && (row == NULL || t->owner != (*table)->owner || r->due < row->due))
			{
				row = r;
				*table = t;
			}
		}
	}
	return row;
}

/* A held row, as the next sweeper and its process know it. */
static void
describe_slow_row(SlowRow *slow, const HeldRow *row, const Expiring *table)
{
	memset(slow, 0, sizeof(SlowRow));
	slow->relid = table->relid;
	slow->tableoid = row->tableoid;
	slow->xmin = row->xmin;
	ItemPointerCopy(&row->tid, &slow->tid);
	slow->wait = row->wait;
	slow->due = row->due;
}

static void
tend_long_rows(void)
{
	TimestampTz now = GetCurrentTimestamp();
	BackgroundWorker w;
	LongRow		next;
	const HeldRow *row;
	const Expiring *table;

	/* What the last did: a row it deleted, or found gone, is forgotten, and any other waits. */
	if (long_at >= 0)
	{
		LongDelete *l = &sweep->longs[long_at];
		LongDelete	was;
		HeldRows   *h;
		bool		mine;
		int			at;

		SpinLockAcquire(&sweep->mutex);
		/* One that never came up. */
		if (l->dboid == MyDatabaseId && l->running && l->pid == 0 && now - l->started_at > SWEEPER_START_MS * (TimestampTz) 1000)
			end_long_delete(l, now);
		was = *l;
		mine = l->dboid == MyDatabaseId;
		if (mine && !l->running && l->gone)
			l->dboid = InvalidOid;
		SpinLockRelease(&sweep->mutex);
		if (mine && was.running)
		{
			/* The row stays where its table's expiry has ended, or goes by another column, and its process does not keep a template from its next copy. */
			if (closed || (expiring_read && !is_expiring(expiring, nexpiring, was.row.relid, &was.attname)))
				stop_long_delete(l, MyDatabaseId);
			return;
		}
		long_at = -1;
		/* Once it ended, another database's could take its place: the row is then tried again, and found gone if it is. */
		h = mine ? find_held(was.row.relid, false) : NULL;
		at = find_row(h, &was.row);
		if (at >= 0 && was.gone)
			forget_row(h, at);
		else if (at >= 0)
		{
			h->rows[at].wait = was.row.wait;
			h->rows[at].due = was.row.due;
		}
	}
	if (slow_total == 0 || now < long_next || got_sigterm)
		return;
	row = next_slow_row(long_owner, now, NULL, &table);
	if (row == NULL)
		return;
	memset(&next, 0, sizeof(next));
	describe_slow_row(&next.row, row, table);
	next.logs = kyber_sweeper_log_due(KYBER_LOG_SLOW_ROW, table->relid);
	next.ms = row->wait == 1 ? LONG_ROW_MS : LONG_ROW_MAX_MS;
	namestrcpy(&next.attname, NameStr(table->attname));
	SpinLockAcquire(&sweep->mutex);
	next.entry = long_delete_for(&next.row);
	if (next.entry >= 0)
	{
		LongDelete *l = &sweep->longs[next.entry];

		memset(l, 0, sizeof(LongDelete));
		l->dboid = MyDatabaseId;
		l->row = next.row;
		l->attname = next.attname;
		l->running = true;
		l->started_at = now;
	}
	SpinLockRelease(&sweep->mutex);
	memset(&w, 0, sizeof(w));
	snprintf(w.bgw_name, BGW_MAXLEN, "kyber delete for database %u", MyDatabaseId);
	snprintf(w.bgw_type, BGW_MAXLEN, "kyber delete");
	w.bgw_flags = BGWORKER_SHMEM_ACCESS | BGWORKER_BACKEND_DATABASE_CONNECTION;
	w.bgw_start_time = BgWorkerStart_RecoveryFinished;
	w.bgw_restart_time = BGW_NEVER_RESTART;
	snprintf(w.bgw_library_name, BGW_MAXLEN, "kyber");
	snprintf(w.bgw_function_name, BGW_MAXLEN, "kyber_long_row_main");
	w.bgw_main_arg = ObjectIdGetDatum(MyDatabaseId);
	memcpy(w.bgw_extra, &next, sizeof(next));
	if (next.entry >= 0 && RegisterDynamicBackgroundWorker(&w, NULL))
	{
		long_at = next.entry;
		long_owner = table->owner;
		long_next = TimestampTzPlusMilliseconds(now, LONG_ROW_EVERY_MS);
		return;
	}
	if (next.entry >= 0)
	{
		SpinLockAcquire(&sweep->mutex);
		sweep->longs[next.entry].running = false;
		SpinLockRelease(&sweep->mutex);
	}
	long_next = TimestampTzPlusMilliseconds(now, 10 * 1000);
	/* With no place, LONG_DELETES databases' processes run: the row waits for one of them to end. */
	if (next.entry >= 0 && kyber_sweeper_log_due(KYBER_LOG_NO_PROCESS, InvalidOid))
		ereport(LOG,
				(errcode(ERRCODE_CONFIGURATION_LIMIT_EXCEEDED),
				 errmsg("could not start a process to delete a row that takes kyber's sweeper too long: every worker max_worker_processes (%d) allows is in use", max_worker_processes),
				 errhint("Raise max_worker_processes and restart.")));
}

/* When the sweeper has a slow row to see to, or 0: each second while it holds one. The end of its process sets the sweeper's latch. */
static TimestampTz
long_rows_due(void)
{
	return slow_total == 0 ? 0 : Max(long_next, TimestampTzPlusMilliseconds(GetCurrentTimestamp(), LONG_ROW_EVERY_MS));
}

/*
 * Connects a process that deletes expired rows, and writes coalesced ones, to its database (kyber_connect), with what
 * those writes need set, whatever the server, the database or the role it logs in as has for clients:
 *
 * - They write, and a statement has the box to end in (kyber_box_run), or its process's own time.
 * - A foreign key's cascade and the triggers fire, as for any delete: under session_replication_role = replica an expired
 *   row would go and leave the rows that reference it.
 * - A row-level security policy holds a coalesced write as it held it where it was made. Off, row_security makes the write
 *   an error, and it would be dropped.
 *
 * Every other setting is the database's, and so are those the code these writes run reads. Its isolation level too:
 * a trigger may count on it, and a write it refuses is tried again.
 *
 * Once connected it waits a second at most for a lock, where the wait sets no limit of its own (LockTimeout). Not before:
 * connecting waits for its database's lock, which a copy of the database holds until it is made.
 *
 * A deadlock with a client's statement is broken here, not there: it checks for one 1 ms into a wait, against a client's
 * second, and the delete or write that gives way is tried again. One it waited on first is broken by its lock_timeout,
 * before the client's check. A DROP TABLE of a table whose foreign key holds a lapsed proxy's connection met the
 * sweeper's check of that key, and the DROP was the one ended.
 */
static void
connect_sweeper(Oid dboid, const char *application_name)
{
	static const char *const settings[][2] = {
		{"default_transaction_read_only", "off"},
		{"session_replication_role", "origin"},
		{"row_security", "on"},
		{"statement_timeout", "0"},
	};
	int			i;

	for (i = 0; i < lengthof(settings); i++)
		SetConfigOption(settings[i][0], settings[i][1], PGC_SUSET, PGC_S_OVERRIDE);
	kyber_connect(dboid);
	SetConfigOption("lock_timeout", "1000", PGC_SUSET, PGC_S_OVERRIDE);
	SetConfigOption("deadlock_timeout", "1", PGC_SUSET, PGC_S_OVERRIDE);
	SetConfigOption("application_name", application_name, PGC_USERSET, PGC_S_SESSION);
}

/* Set by the process of a slow row as its time runs out; once the row is gone, and with how many others; and the row's table, for the log. */
static volatile sig_atomic_t long_row_over = false;
static bool long_row_gone = false;
static uint64 long_row_deleted = 0;
static char long_row_name[2 * NAMEDATALEN + 8];

static void
end_long_row(void)
{
	long_row_over = true;
	kill(MyProcPid, SIGTERM);
}

static void
long_row_exit(int code, Datum arg)
{
	LongDelete *l = &sweep->longs[long_row.entry];
	TimestampTz now = GetCurrentTimestamp();
	SweepSlot  *slot;
	Latch	   *latch = NULL;

	SpinLockAcquire(&sweep->mutex);
	if (long_row_gone)
	{
		l->running = false;
		l->pid = 0;
		l->gone = true;
	}
	else if (l->stopped || is_held(l->dboid, now))
	{
		/* Ended by its sweeper, or for a statement that needs the database to itself, which says nothing of the row. */
		l->running = false;
		l->pid = 0;
		l->row.due = now;
	}
	else
		end_long_delete(l, now);
	slot = find_slot(l->dboid);
	if (slot != NULL)
	{
		slot->swept += long_row_deleted;
		latch = slot->latch;
	}
	SpinLockRelease(&sweep->mutex);
	if (latch)
		SetLatch(latch);
	if (long_row_over)
		ereport(LOG,
				(errcode(ERRCODE_QUERY_CANCELED),
				 errmsg("kyber ended the delete of an expired row of %s: it took longer than %d s", long_row_name, long_row.ms / 1000),
				 errdetail("The row stays. It is tried again after %d times as long, or an hour, and for up to %d minutes.", LONG_ROW_REST, LONG_ROW_MAX_MS / 60000)));
}

static void
delete_long_row(void *arg)
{
	Sweeping   *s = arg;
	Oid			types[] = {OIDOID, TIDOID, XIDOID};
	Datum		values[] = {ObjectIdGetDatum(long_row.row.tableoid), PointerGetDatum(&long_row.row.tid), TransactionIdGetDatum(long_row.row.xmin)};

	strlcpy(long_row_name, s->name, sizeof(long_row_name));
	constraints_immediate();
	if (SPI_execute_with_args(psprintf("DELETE FROM %s WHERE tableoid = $1 AND ctid = $2 AND xmin = $3 AND %s <= pg_catalog.now()", s->name, s->column),
							  3, types, values, NULL, false, 0) != SPI_OK_DELETE)
		elog(ERROR, "kyber: the delete of an expired row failed");
	s->deleted = SPI_processed;
}

/* Whether the row still expires, by what is committed now: its sweeper ends this process once it does not (tend_long_rows), but for one that had not come up. */
static bool
long_row_expires(void)
{
	Expiring   *found;
	Oid			proxies;
	int			n;
	bool		expires;

	PushActiveSnapshot(GetTransactionSnapshot());
	expires = scan_expirations(CurrentMemoryContext, &found, &n, &proxies) && is_expiring(found, n, long_row.row.relid, &long_row.attname);
	PopActiveSnapshot();
	return expires && database_takes_sweeper(MyDatabaseId);
}

/* The process of a slow row: one delete, as the sweeper would make it, in one transaction. */
void
kyber_long_row_main(Datum arg)
{
	Oid			dboid = DatumGetObjectId(arg);
	TimeoutId	over;
	Sweeping   *s;
	LongDelete *l;
	bool		mine;

	pqsignal(SIGTERM, die);
	BackgroundWorkerUnblockSignals();
	memcpy(&long_row, MyBgworkerEntry->bgw_extra, sizeof(long_row));
	l = &sweep->longs[long_row.entry];
	SpinLockAcquire(&sweep->mutex);
	/* Unless it took so long to come up that its sweeper gave it up. */
	mine = l->dboid == dboid && l->running && l->pid == 0 && same_row(&l->row, &long_row.row);
	if (mine && is_held(dboid, GetCurrentTimestamp()))
	{
		l->running = false;
		mine = false;
	}
	if (mine)
		l->pid = MyProcPid;
	SpinLockRelease(&sweep->mutex);
	if (!mine)
		proc_exit(0);
	/* Before the connection, which can refuse this process. */
	before_shmem_exit(long_row_exit, (Datum) 0);
	/* As the sweeper's, its deletes from a coalesced table are written at once. */
	kyber_in_sweeper = true;
	connect_sweeper(dboid, "kyber delete");
	sweep_cxt = AllocSetContextCreate(TopMemoryContext, "kyber delete", ALLOCSET_DEFAULT_SIZES);
	s = MemoryContextAllocZero(sweep_cxt, sizeof(Sweeping));
	s->relid = long_row.row.relid;
	s->column = MemoryContextStrdup(sweep_cxt, quote_identifier(NameStr(long_row.attname)));
	over = RegisterTimeout(USER_TIMEOUT, end_long_row);
	enable_timeout_after(over, long_row.ms);
	SetCurrentStatementStartTimestamp();
	StartTransactionCommand();
	PG_TRY();
	{
		if (long_row_expires())
		{
			LockRelationOid(long_row.row.relid, RowExclusiveLock);
			(void) as_tables_owner(long_row.row.relid, NameStr(long_row.attname), &s->name, &s->failure, delete_long_row, s);
		}
		CommitTransactionCommand();
	}
	PG_CATCH();
	{
		ErrorData  *e;

		HOLD_INTERRUPTS();
		MemoryContextSwitchTo(sweep_cxt);
		e = CopyErrorData();
		FlushErrorState();
		AbortCurrentTransaction();
		if (long_row.logs)
			ereport(LOG,
					(errmsg("kyber could not delete an expired row of %s: %s", s->name ? s->name : "a table", e->message),
					 errdetail("Its delete takes longer than the %d ms the sweeper gives one, so a process of its own ran it. It is tried again after at least %d times as long as it took, or an hour.", KYBER_BOX_MS, LONG_ROW_REST)));
		/* Not a failure of the process, which the postmaster would log each time. */
		proc_exit(0);
	}
	PG_END_TRY();
	disable_timeout(over, false);
	long_row_gone = true;
	long_row_deleted = s->deleted;
	proc_exit(0);
}

/* ---------- its rounds */

/* Writes the coalesced writes that are due, if any are: after a SIGTERM write_the_rest does, every one. */
static void
apply_due(void)
{
	TimestampTz due = kyber_coalesce_due(MyDatabaseId);

	if (due != 0 && due <= GetCurrentTimestamp() && !got_sigterm)
		(void) apply_coalesced(KYBER_APPLY_DUE, InvalidOid, 0);
}

/* Sweeps an owner's tables, those from first to end, in its turn: from the one past `after`, round to it. Returns the last the turn got to. */
static Oid
sweep_owner(int first, int end, Oid after)
{
	int			n = end - first;
	int			from = 0;
	int			i;

	for (i = 0; i < n; i++)
		if (expiring[first + i].relid == after)
			from = i + 1;
	for (i = 0; i < n && !kyber_turn_over(); i++)
	{
		const Expiring *e = &expiring[first + (from + i) % n];

		sweep_table(e);
		after = e->relid;
	}
	return after;
}

/*
 * One sweep: each owner's tables in its share of the round, kyber.proxies first, and between them the coalesced writes
 * that are due. False when the database has no work, and the sweeper ends. A failed read is tried again at the next.
 */
static bool
sweep_once(void)
{
	static bool first = true;
	int			interrupts = InterruptHoldoffCount;
	int			cancels = QueryCancelHoldoffCount;
	volatile bool work = true;
	int			i;
	int			end;

	StartTransactionCommand();
	PG_TRY();
	{
		PushActiveSnapshot(GetTransactionSnapshot());
		work = read_expirations();
		PopActiveSnapshot();
		closed = !database_takes_sweeper(MyDatabaseId);
		CommitTransactionCommand();
		expiring_read = true;
	}
	PG_CATCH();
	{
		ErrorData  *edata;

		/* The error zeroed both. */
		InterruptHoldoffCount = interrupts;
		QueryCancelHoldoffCount = cancels;
		MemoryContextSwitchTo(sweep_cxt);
		edata = CopyErrorData();
		FlushErrorState();
		AbortCurrentTransaction();
		if (kyber_sweeper_log_due(KYBER_LOG_EXPIRATIONS, InvalidOid))
			ereport(LOG, (errmsg("kyber's sweeper could not read kyber.expirations: %s", edata->message), errdetail("It tries again at its next sweep.")));
		MemoryContextSwitchTo(TopMemoryContext);
		MemoryContextReset(sweep_cxt);
		nexpiring = 0;
		expiring_read = false;
		expires = true;
		return true;
	}
	PG_END_TRY();
	if (!work)
		nexpiring = 0;
	prune_cursors();
	prune_held();
	for (i = 0; i < nexpiring && !got_sigterm; i = end)
	{
		Oid			owner = expiring[i].owner;
		Oid			last;

		for (end = i + 1; end < nexpiring && expiring[end].owner == owner; end++)
			;
		if (kyber_owner_rests_until(owner) != 0 || find_late(owner, false) != NULL)
			continue;
		kyber_turn_begin(owner, OidIsValid(owner) ? KYBER_OWNER_SHARE_MS : KYBER_BOX_MS);
		/* A sweeper's first goes from any of them: where databases take turns it may be its only one, and the same tables would take the share each time. */
		last = sweep_owner(i, end, first ? expiring[i + GetCurrentTimestamp() % (end - i)].relid : InvalidOid);
		if (turn_over && OidIsValid(owner))
			make_late(owner, false)->after = last;
		apply_due();
	}
	first = false;
	return work;
}

/* One turn, of a box, for one of the late owners that have something to do: the one next after the last. */
static void
late_turn(void)
{
	TimestampTz now = GetCurrentTimestamp();
	Late	   *l = NULL;
	Late		was;
	int			i;

	for (i = nlates - 1; i >= 0; i--)
		if (lates[i].until <= now)
			lates[i] = lates[--nlates];
	for (i = 0; i < nlates; i++)
	{
		Late	   *next = &lates[i];

		if (next->due <= now && kyber_owner_rests_until(next->owner) == 0 && (l == NULL || late_order(next) - late_last - 1 < late_order(l) - late_last - 1))
			l = next;
	}
	if (l == NULL || got_sigterm)
		return;
	late_last = late_order(l);
	/* For its writes, the apply says when the next is due (kyber_late_writes_due), if any is left. */
	l->due = l->writes ? DT_NOEND : TimestampTzPlusMilliseconds(now, kyber_sweep_interval);
	was = *l;
	kyber_turn_begin(was.owner, KYBER_BOX_MS);
	if (was.writes)
		(void) apply_coalesced(KYBER_APPLY_LATE, was.owner, 0);
	else
	{
		int			first = 0;
		int			end;

		while (first < nexpiring && expiring[first].owner != was.owner)
			first++;
		for (end = first; end < nexpiring && expiring[end].owner == was.owner; end++)
			;
		was.after = sweep_owner(first, end, was.after);
	}
	/* Looked up again: it may have stopped being late meanwhile, or moved. */
	l = turn_over ? make_late(was.owner, was.writes) : find_late(was.owner, was.writes);
	if (l != NULL)
		l->after = was.after;
}

/*
 * Notes the tables part way through a pass, what was logged, and the slow rows whose turn is next, for the next sweeper of the database. The rows that refused
 * are not noted: the next finds a few of them again as it goes, from the newest row, as this one did.
 * Where there are more than that would leave time for, it goes on past them, from the last row tried.
 */
static void
leave_notes(void)
{
	SweepNotes *notes = &my_slot->notes;
	TimestampTz now = GetCurrentTimestamp();
	const Expiring *table = NULL;
	SlowRow		running;
	Oid			first = InvalidOid;
	Oid			after;
	int			i;

	for (i = 0; i < ncursors && i < NOTED_CURSORS; i++)
	{
		const HeldRows *h = find_held(cursors[i].relid, false);

		notes->cursors[i] = cursors[i];
		if (cursors[i].pass == PASS_BLOCKS && !cursors[i].top && h != NULL && h->n > SWEEP_ROWS / 10)
			notes->cursors[i].pass = PASS_ORDER;
	}
	notes->ncursors = i;
	notes->nlogged = Min(nlogged, NOTED_LOGS);
	for (i = 0; i < notes->nlogged; i++)
		notes->logged[i] = logged[nlogged - notes->nlogged + i];
	for (i = 0; i < nlogged - notes->nlogged; i++)
		quiet[logged[i].what] = Max(quiet[logged[i].what], TimestampTzPlusMilliseconds(logged[i].at, 60 * 1000));
	memcpy(notes->quiet, quiet, sizeof(quiet));
	notes->late_last = late_last;
	notes->long_owner = long_owner;
	/* One whose process runs, or that waits after one, is in sweep->longs. */
	if (long_at >= 0)
	{
		SpinLockAcquire(&sweep->mutex);
		running = sweep->longs[long_at].row;
		SpinLockRelease(&sweep->mutex);
	}
	for (i = 0, after = long_owner; i < NOTED_SLOW; i++, after = table->owner)
	{
		const HeldRow *row = next_slow_row(after, now, long_at >= 0 ? &running : NULL, &table);

		if (row == NULL || (i > 0 && table->owner == first))
			break;
		if (i == 0)
			first = table->owner;
		describe_slow_row(&notes->slow[i], row, table);
	}
	notes->nslow = i;
}

static void
take_notes(void)
{
	SweepNotes *notes = &my_slot->notes;
	int			i;

	memcpy(rests, notes->rests, sizeof(rests));
	for (i = 0; i < notes->ncursors; i++)
		set_cursor(notes->cursors[i].relid, &notes->cursors[i]);
	for (i = 0; i < notes->nlogged; i++)
		note_logged(&notes->logged[i]);
	memcpy(quiet, notes->quiet, sizeof(quiet));
	late_last = notes->late_last;
	long_owner = notes->long_owner;
	take_long_rows();
	for (i = 0; i < notes->nslow; i++)
		hold_slow_row(&notes->slow[i]);
	/* Kept no longer than this: one that ends in an error leaves the owners that rest alone. */
	notes->ncursors = 0;
	notes->nlogged = 0;
	notes->nslow = 0;
}

void
kyber_sweeper_main(Datum arg)
{
	Oid			dboid = DatumGetObjectId(arg);
	TimestampTz now = GetCurrentTimestamp();
	bool		work = true;
	bool		mine;
	bool		held = false;
	Latch	   *launcher = NULL;
	int			i;

	pqsignal(SIGTERM, sweeper_sigterm);
	pqsignal(SIGHUP, SignalHandlerForConfigReload);
	BackgroundWorkerUnblockSignals();
	SpinLockAcquire(&sweep->mutex);
	my_slot = find_slot(dboid);
	/* Unless it took so long to come up that the launcher gave it up. */
	mine = my_slot != NULL && my_slot->starting;
	if (mine)
	{
		my_slot->starting = false;
		held = is_held(dboid, now);
		if (held)
		{
			my_slot->ended = true;
			my_slot->left = true;
			my_slot->due = now;
			my_slot->not_before = TimestampTzPlusMilliseconds(now, HELD_LOOK_MS);
			launcher = sweep->launcher;
		}
		else
		{
			my_slot->pid = MyProcPid;
			my_slot->latch = MyLatch;
		}
	}
	SpinLockRelease(&sweep->mutex);
	if (launcher)
		SetLatch(launcher);
	if (!mine || held)
		proc_exit(0);
	/* Before the connection, which can refuse this sweeper: its place must not stay taken. */
	before_shmem_exit(sweeper_exit, (Datum) 0);
	/* Its upserts and expiry's deletes are written at once, where a coalesced table's would be held. */
	kyber_in_sweeper = true;
	connect_sweeper(dboid, "kyber sweeper");
	connected = true;
	/* statement_timeout, which a background worker's SPI never arms, bounds nothing here: the box does. */
	box_timeout = RegisterTimeout(USER_TIMEOUT, box_cancel);
	grace_timeout = RegisterTimeout(USER_TIMEOUT, box_stop);
	RegisterSubXactCallback(resend_cancel, NULL);
	sweep_cxt = AllocSetContextCreate(TopMemoryContext, "kyber sweeper", ALLOCSET_DEFAULT_SIZES);
	expiring_cxt = AllocSetContextCreate(TopMemoryContext, "kyber sweeper tables", ALLOCSET_SMALL_SIZES);
	take_notes();
	/* A cancel ends the statement it meets in its box and nothing else: outside one, it waits. */
	HOLD_CANCEL_INTERRUPTS();
	for (;;)
	{
		TimestampTz wake;
		TimestampTz dues[3];

		CHECK_FOR_INTERRUPTS();
		if (ConfigReloadPending)
		{
			ConfigReloadPending = false;
			ProcessConfigFile(PGC_SIGHUP);
		}
		now = GetCurrentTimestamp();
		SpinLockAcquire(&sweep->mutex);
		held = is_held(dboid, now);
		SpinLockRelease(&sweep->mutex);
		/* Ending: what it holds is written first, as at a clean shutdown. */
		if (got_sigterm || held)
		{
			write_the_rest(held ? LAST_HELD_MS : LAST_TERM_MS);
			break;
		}
		if (now >= next_sweep)
		{
			/* What commits asked for is this sweep's from here. Until one begins it stays asked for, and whichever way this process ends, the launcher finds it (take_back). */
			SpinLockAcquire(&sweep->mutex);
			my_slot->wanted = false;
			SpinLockRelease(&sweep->mutex);
			work = sweep_once();
			next_sweep = TimestampTzPlusMilliseconds(now, kyber_sweep_interval);
		}
		apply_due();
		late_turn();
		tend_long_rows();
		/* Told to end meanwhile, whatever else is so: what it holds is written first. */
		if (got_sigterm)
			continue;
		/* Its database became a template, which its next copy needs to itself, or refuses connections: what it holds is written, and the statement that changes that back asks for the next. */
		if (closed)
		{
			write_the_rest(LAST_HELD_MS);
			nothing_left = true;
			break;
		}
		if (!work && !kyber_coalesce_waiting(dboid))
		{
			bool		wanted;

			/* Nor does a commit since the last sweep began, which may have brought some. */
			SpinLockAcquire(&sweep->mutex);
			wanted = my_slot->wanted;
			SpinLockRelease(&sweep->mutex);
			if (wanted)
			{
				next_sweep = 0;
				continue;
			}
			nothing_left = true;
			break;
		}
		/* Another database is due and has no place, or it has grown past what it should keep for good: it ends here, after a whole round at the least, and the launcher starts the next in its turn. */
		SpinLockAcquire(&sweep->mutex);
		handing_on = my_slot->hand_on;
		SpinLockRelease(&sweep->mutex);
		if (handing_on || kyber_coalesce_recycle())
		{
			handing_on = true;
			leave_notes();
			break;
		}
		dues[0] = kyber_coalesce_due(dboid);
		dues[1] = late_due();
		dues[2] = long_rows_due();
		wake = next_sweep;
		for (i = 0; i < lengthof(dues); i++)
			if (dues[i] != 0 && dues[i] < wake)
				wake = dues[i];
		now = GetCurrentTimestamp();
		if (wake > now)
		{
			(void) WaitLatch(MyLatch, WL_LATCH_SET | WL_TIMEOUT | WL_EXIT_ON_PM_DEATH, (long) ((wake - now + 999) / 1000), PG_WAIT_EXTENSION);
			ResetLatch(MyLatch);
		}
	}
	proc_exit(0);
}

/* ---------- kyber.expiry */

/* Whether a table cannot expire its rows, and why: asked as its row goes in, and after any DDL that reaches it (guard.c). */
bool
kyber_refuses_expiry(Oid relid, KyberRefusal *why)
{
	HeapTuple	tuple = SearchSysCache1(RELOID, ObjectIdGetDatum(relid));
	FormData_pg_class form;
	const char *name;

	if (!HeapTupleIsValid(tuple))
		return kyber_refusal(why, ERRCODE_UNDEFINED_TABLE, psprintf("relation with OID %u does not exist", relid), NULL, NULL);
	memcpy(&form, GETSTRUCT(tuple), CLASS_TUPLE_SIZE);
	ReleaseSysCache(tuple);
	name = pstrdup(NameStr(form.relname));
	if (IsCatalogRelationOid(relid))
		return kyber_refusal(why, ERRCODE_FEATURE_NOT_SUPPORTED, psprintf("\"%s\" is a system catalog, whose rows do not expire", name), NULL, NULL);
	if (kyber_is_own_relation(relid))
		return kyber_refusal(why, ERRCODE_FEATURE_NOT_SUPPORTED, psprintf("\"%s\" is kyber's own, whose rows do not expire", name), NULL, NULL);
	if (form.relkind != RELKIND_RELATION && form.relkind != RELKIND_PARTITIONED_TABLE)
		return kyber_refusal(why, ERRCODE_WRONG_OBJECT_TYPE, psprintf("\"%s\" is not a table", name), NULL, NULL);
	if (form.relpersistence == RELPERSISTENCE_TEMP)
		return kyber_refusal(why, ERRCODE_FEATURE_NOT_SUPPORTED, psprintf("\"%s\" is temporary, which the sweeper, a session of its own, cannot see", name), NULL, NULL);
	if (form.relforcerowsecurity)
		return kyber_refusal(why, ERRCODE_FEATURE_NOT_SUPPORTED, psprintf("\"%s\" forces row-level security, so its owner's deletes would go through its policies", name), NULL,
							 psprintf("ALTER TABLE %s NO FORCE ROW LEVEL SECURITY first.", quote_identifier(name)));
	return false;
}

/* Refuses a table that cannot expire its rows, or a role that may not say it should. */
static void
check_expiring(Oid relid)
{
	KyberRefusal why;

	kyber_check_table_owner(relid);
	if (kyber_refuses_expiry(relid, &why))
		kyber_raise_refusal(&why);
}

/* Whether an index is a valid btree on the whole table that leads with the column. */
static bool
index_leads(Oid indexoid, AttrNumber attnum)
{
	HeapTuple	it = SearchSysCache1(INDEXRELID, ObjectIdGetDatum(indexoid));
	HeapTuple	rt = SearchSysCache1(RELOID, ObjectIdGetDatum(indexoid));
	bool		leads = false;

	if (HeapTupleIsValid(it) && HeapTupleIsValid(rt))
	{
		Form_pg_index index = (Form_pg_index) GETSTRUCT(it);

		leads = index->indisvalid && index->indnatts >= 1 && index->indkey.values[0] == attnum &&
			heap_attisnull(it, Anum_pg_index_indpred, NULL) && ((Form_pg_class) GETSTRUCT(rt))->relam == BTREE_AM_OID;
	}
	if (HeapTupleIsValid(it))
		ReleaseSysCache(it);
	if (HeapTupleIsValid(rt))
		ReleaseSysCache(rt);
	return leads;
}

/* Whether an index of the table but those in except leads with the column, so that a sweep reads only what has expired. */
static bool
leading_index(Oid relid, AttrNumber attnum, List *except)
{
	Relation	rel = table_open(relid, AccessShareLock);
	List	   *indexes = RelationGetIndexList(rel);
	ListCell   *lc;
	bool		found = false;

	foreach(lc, indexes)
		if (!list_member_oid(except, lfirst_oid(lc)) && index_leads(lfirst_oid(lc), attnum))
			found = true;
	list_free(indexes);
	table_close(rel, AccessShareLock);
	return found;
}

/* The same, of any index: guard.c's, for a command that took one away. */
bool
kyber_expiry_indexed(Oid relid, AttrNumber attnum)
{
	return leading_index(relid, attnum, NIL);
}

void
kyber_refuse_unindexed(Oid relid, const char *column)
{
	ereport(ERROR,
			(errcode(ERRCODE_DEPENDENT_OBJECTS_STILL_EXIST),
			 errmsg("the rows of \"%s\" expire by its column \"%s\", which no index would lead with", get_rel_name(relid), column),
			 errhint("Create another index on (\"%s\") first, or end its expiry: SELECT kyber.expiry(%s, null).", column,
					 quote_literal_cstr(quote_qualified_identifier(get_namespace_name(get_rel_namespace(relid)), get_rel_name(relid))))));
}

/*
 * Refuses DROP INDEX of the last index that leads with the column a table's rows expire by, which
 * would leave each sweep reading the whole table; another made first lets it go. Before the
 * statement runs: DROP INDEX CONCURRENTLY waits for every transaction on the table first. Every other
 * way to lose the index, a constraint's or a column's drop among them, is guard.c's.
 */
static void
check_index_drop(DropStmt *stmt)
{
	List	   *indexes = NIL;
	Expiring   *tables = NULL;
	Oid			proxies;
	ListCell   *lc;
	bool		found;
	int			n = 0;
	int			i;

	foreach(lc, stmt->objects)
	{
		Oid			indexoid = RangeVarGetRelid(makeRangeVarFromNameList((List *) lfirst(lc)), NoLock, true);

		if (OidIsValid(indexoid))
			indexes = lappend_oid(indexes, indexoid);
	}
	if (indexes == NIL)
		return;
	PushActiveSnapshot(GetTransactionSnapshot());
	found = scan_expirations(CurrentMemoryContext, &tables, &n, &proxies);
	PopActiveSnapshot();
	for (i = 0; found && i < n; i++)
	{
		Oid			relid = tables[i].relid;
		AttrNumber	attnum = get_attnum(relid, NameStr(tables[i].attname));
		bool		leads = false;

		if (attnum <= 0)
			continue;
		foreach(lc, indexes)
			if (IndexGetRelation(lfirst_oid(lc), true) == relid && index_leads(lfirst_oid(lc), attnum))
				leads = true;
		if (leads && !leading_index(relid, attnum, indexes))
			kyber_refuse_unindexed(relid, NameStr(tables[i].attname));
	}
	list_free(indexes);
}

/*
 * A table checked, held from dropping until this transaction ends, and checked again: a row that names
 * it then commits before any DROP of it can, whose event trigger then finds the row
 * (kyber_forget_dropped).
 */
static void
hold_expiring(Oid relid)
{
	check_expiring(relid);
	LockRelationOid(relid, AccessShareLock);
	check_expiring(relid);
}

/* Whether a table's rows cannot expire by a column, and why: it is one of the table's own, of a timestamptz. */
bool
kyber_refuses_expiry_column(Oid relid, const char *column, KyberRefusal *why)
{
	AttrNumber	attnum = get_attnum(relid, column);
	Oid			type;

	if (attnum == InvalidAttrNumber)
		return kyber_refusal(why, ERRCODE_UNDEFINED_COLUMN, psprintf("column \"%s\" of relation \"%s\" does not exist", column, get_rel_name(relid)), NULL, NULL);
	if (attnum < 0)
		return kyber_refusal(why, ERRCODE_FEATURE_NOT_SUPPORTED, psprintf("\"%s\" is a system column, which ends no row", column), NULL, NULL);
	type = get_atttype(relid, attnum);
	if (getBaseType(type) != TIMESTAMPTZOID)
		return kyber_refusal(why, ERRCODE_DATATYPE_MISMATCH, psprintf("column \"%s\" is %s, and a row's time to expire is a timestamptz", column, format_type_be(type)),
							 "A timestamp without a time zone is one moment in one zone and another in the next.", NULL);
	return false;
}

/* The column a table's rows would expire by. Its number. */
static AttrNumber
check_expiry_column(Oid relid, const char *column)
{
	KyberRefusal why;

	if (kyber_refuses_expiry_column(relid, column, &why))
		kyber_raise_refusal(&why);
	return get_attnum(relid, column);
}

PG_FUNCTION_INFO_V1(kyber_check_owner);

/*
 * The trigger before each row inserted into kyber's four tables, which the install grants INSERT on
 * to PUBLIC so that a restore can write them. A row goes in only from a role that could have made it,
 * through the checks kyber's own functions make: a table's expiry or loss window as kyber.expiry and
 * kyber.loss_window check it, and a proxy or a connection from the database's owner. So no row names
 * a table those refuse, such as a temporary one, which its session drops at its end with no event
 * trigger to take the row; and each names a table held from dropping until the row commits. Without
 * both, the row would outlive its table, and the next table to take its OID would take its expiry or
 * window. What a restore cannot have yet is not asked: an index on the column, or a primary key, which
 * pg_restore makes after the rows. A coalesced table's writes are checked for one as they are made.
 */
Datum
kyber_check_owner(PG_FUNCTION_ARGS)
{
	TriggerData *td = (TriggerData *) fcinfo->context;
	Relation	rel;
	const char *table;
	TupleDesc	desc;
	bool		isnull;
	Datum		relid;

	if (!CALLED_AS_TRIGGER(fcinfo) || !TRIGGER_FIRED_BEFORE(td->tg_event) || !TRIGGER_FIRED_FOR_ROW(td->tg_event) || !TRIGGER_FIRED_BY_INSERT(td->tg_event))
		ereport(ERROR, (errcode(ERRCODE_E_R_I_E_TRIGGER_PROTOCOL_VIOLATED), errmsg("kyber.check_owner is called before each row inserted only")));
	rel = td->tg_relation;
	table = RelationGetRelationName(rel);
	desc = RelationGetDescr(rel);
	if (strcmp(table, "expirations") == 0 || strcmp(table, "loss_windows") == 0)
	{
		relid = heap_getattr(td->tg_trigtuple, 1, desc, &isnull);
		/* A null is the primary key's to refuse. */
		if (!isnull)
		{
			if (!SearchSysCacheExists1(RELOID, relid))
				ereport(ERROR, (errcode(ERRCODE_INSUFFICIENT_PRIVILEGE), errmsg("must be owner of table %u", DatumGetObjectId(relid))));
			if (strcmp(table, "loss_windows") == 0)
				kyber_hold_loss_window_table(DatumGetObjectId(relid));
			else
			{
				Datum		attname = heap_getattr(td->tg_trigtuple, 2, desc, &isnull);

				hold_expiring(DatumGetObjectId(relid));
				if (!isnull)
					(void) check_expiry_column(DatumGetObjectId(relid), NameStr(*DatumGetName(attname)));
			}
		}
	}
	else
	{
		HeapTuple	db = SearchSysCache1(DATABASEOID, ObjectIdGetDatum(MyDatabaseId));
		Oid			owner;

		if (!HeapTupleIsValid(db))
			elog(ERROR, "cache lookup failed for database %u", MyDatabaseId);
		owner = ((Form_pg_database) GETSTRUCT(db))->datdba;
		ReleaseSysCache(db);
		if (!has_privs_of_role(GetUserId(), owner))
			ereport(ERROR, (errcode(ERRCODE_INSUFFICIENT_PRIVILEGE), errmsg("must be owner of database %s", get_database_name(MyDatabaseId))));
	}
	return PointerGetDatum(td->tg_trigtuple);
}

/* How many rows past their time a refusal counts, at most: a count of every one could take minutes. */
#define PAST_COUNT_MAX 100000

/*
 * How many rows of a table are past the time in one of its columns, as the sweeper would find them, up to
 * one more than PAST_COUNT_MAX. Read as the table's owner, as a sweep is, for planning a read can run a
 * function of the owner's choosing (a CHECK constraint's). By the transaction's own now(), so that a
 * transaction that deletes them by now() first leaves none; and under the latest snapshot, as a sweep that
 * follows would see them.
 */
static int64
count_past(Oid relid, const char *column)
{
	char	   *sql = psprintf("SELECT pg_catalog.count(*) FROM (SELECT FROM %s AS t WHERE t.%s <= pg_catalog.now() LIMIT %d) AS past",
							   quote_qualified_identifier(get_namespace_name(get_rel_namespace(relid)), get_rel_name(relid)), quote_identifier(column), PAST_COUNT_MAX + 1);
	Relation	rel = table_open(relid, NoLock);	/* held since hold_expiring */
	SPIPlanPtr	plan;
	Oid			save_user;
	int			save_sec;
	int			nest;
	bool		isnull;
	int64		n;

	GetUserIdAndSecContext(&save_user, &save_sec);
	SetUserIdAndSecContext(rel->rd_rel->relowner, save_sec | SECURITY_LOCAL_USERID_CHANGE | SECURITY_RESTRICTED_OPERATION);
	nest = kyber_fixed_path_begin();
	keep_to_index();
	if (SPI_connect() != SPI_OK_CONNECT)
		elog(ERROR, "kyber: SPI_connect failed");
	plan = SPI_prepare(sql, 0, NULL);
	if (plan == NULL || SPI_execute_snapshot(plan, NULL, NULL, GetLatestSnapshot(), InvalidSnapshot, false, true, 0) != SPI_OK_SELECT || SPI_processed != 1)
		elog(ERROR, "kyber: counting the expired rows of \"%s\" failed", RelationGetRelationName(rel));
	n = DatumGetInt64(SPI_getbinval(SPI_tuptable->vals[0], SPI_tuptable->tupdesc, 1, &isnull));
	SPI_finish();
	kyber_fixed_path_end(nest);
	SetUserIdAndSecContext(save_user, save_sec);
	table_close(rel, NoLock);
	return n;
}

/*
 * Refuses a column whose time any row of the table is past already, which the next sweep would delete:
 * created_at, named by mistake, empties the table, and nothing brings the rows back. Not a column the
 * table's rows expire by already, whose sweeps delete them whether this refuses or not, so that a
 * migration can run again.
 */
static void
refuse_past(Oid relid, Name column)
{
	Expiring   *tables = NULL;
	Oid			proxies;
	bool		expires;
	int			n = 0;
	int64		past;
	const char *name = get_rel_name(relid);

	PushActiveSnapshot(GetLatestSnapshot());
	expires = scan_expirations(CurrentMemoryContext, &tables, &n, &proxies) && is_expiring(tables, n, relid, column);
	PopActiveSnapshot();
	if (expires || (past = count_past(relid, NameStr(*column))) == 0)
		return;
	ereport(ERROR,
			(errcode(ERRCODE_CHECK_VIOLATION),
			 past > PAST_COUNT_MAX ?
			 errmsg("more than %d rows of \"%s\" are already past \"%s\" and would be deleted at once", PAST_COUNT_MAX, name, NameStr(*column)) :
			 errmsg_plural("%d row of \"%s\" is already past \"%s\" and would be deleted at once",
						   "%d rows of \"%s\" are already past \"%s\" and would be deleted at once", (unsigned long) past, (int) past, name, NameStr(*column)),
			 errdetail("Kyber deletes each row once the time in its \"%s\" has passed.", NameStr(*column)),
			 errhint("To delete them: SELECT kyber.expiry(%s, %s, delete_expired => true);",
					 quote_literal_cstr(quote_qualified_identifier(get_namespace_name(get_rel_namespace(relid)), name)), quote_literal_cstr(NameStr(*column)))));
}

/* Names the column whose time ends each row of a table, or ends that. The table's owner may, and any member of the owning role. */
static Datum
set_expiry(FunctionCallInfo fcinfo, bool delete_expired)
{
	Oid			relid;
	Name		column;
	AttrNumber	attnum;

	kyber_refuse_in_worker();
	if (PG_ARGISNULL(0))
		ereport(ERROR, (errcode(ERRCODE_NULL_VALUE_NOT_ALLOWED), errmsg("kyber.expiry needs a table")));
	relid = PG_GETARG_OID(0);
	/* Ending it needs no sweeper. */
	if (sweep == NULL && !PG_ARGISNULL(1))
		ereport(ERROR,
				(errcode(ERRCODE_OBJECT_NOT_IN_PREREQUISITE_STATE),
				 errmsg("expiry needs kyber in shared_preload_libraries"),
				 errdetail("A background worker deletes what has expired, and it runs only when kyber is preloaded."),
				 errhint("Add kyber to shared_preload_libraries and restart the server.")));
	if (RecoveryInProgress())
		ereport(ERROR, (errcode(ERRCODE_READ_ONLY_SQL_TRANSACTION), errmsg("a standby's rows expire as its primary deletes them"), errhint("Name the column on the primary.")));
	if (PG_ARGISNULL(1))
	{
		Oid			types[] = {OIDOID};
		Datum		values[] = {ObjectIdGetDatum(relid)};

		/* Held from dropping meanwhile, which deletes the row too. */
		kyber_check_ending(relid);
		LockRelationOid(relid, AccessShareLock);
		kyber_check_ending(relid);
		(void) kyber_write_as_owner("expirations", "delete from kyber.expirations where relid = $1::regclass", 1, types, values);
		PG_RETURN_NULL();
	}
	hold_expiring(relid);
	column = PG_GETARG_NAME(1);
	attnum = check_expiry_column(relid, NameStr(*column));
	if (!leading_index(relid, attnum, NIL))
		ereport(ERROR,
				(errcode(ERRCODE_OBJECT_NOT_IN_PREREQUISITE_STATE),
				 errmsg("no index of \"%s\" leads with \"%s\", so each sweep would read the whole table", get_rel_name(relid), NameStr(*column)),
				 errhint("CREATE INDEX ON %s (%s) first.", quote_qualified_identifier(get_namespace_name(get_rel_namespace(relid)), get_rel_name(relid)), quote_identifier(NameStr(*column)))));
	if (!delete_expired)
		refuse_past(relid, column);
	{
		Oid			types[] = {OIDOID, NAMEOID};
		Datum		values[] = {ObjectIdGetDatum(relid), PG_GETARG_DATUM(1)};

		/* By name, which a dump and its restore keep, where a column's number can change. */
		(void) kyber_write_as_owner("expirations", "insert into kyber.expirations (relid, attname) values ($1::regclass, $2) on conflict (relid) do update set attname = excluded.attname", 2, types, values);
	}
	PG_RETURN_DATUM(PG_GETARG_DATUM(1));
}

PG_FUNCTION_INFO_V1(kyber_set_expiry);

/*
 * kyber.expiry(regclass, name) as the releases up to 0.3.0 declare it, which a database keeps until ALTER
 * EXTENSION kyber UPDATE: rows past their time go without a word, as they did there, for its SQL has no
 * form that asks for it.
 */
Datum
kyber_set_expiry(PG_FUNCTION_ARGS)
{
	return set_expiry(fcinfo, true);
}

PG_FUNCTION_INFO_V1(kyber_declare_expiry);

/*
 * kyber.expiry(regclass, name) and kyber.expiry(regclass, name, delete_expired boolean), from 0.4.0. Two
 * functions and not one with a default, so that the update to 0.4.0 replaces the first in place: dropped and
 * made again, it would lose its grants and refuse to go from under a view. Whoever may call the first may
 * call the second, so a lock-down made before the update holds for what the update adds.
 */
Datum
kyber_declare_expiry(PG_FUNCTION_ARGS)
{
	bool		delete_expired = PG_NARGS() > 2 && !PG_ARGISNULL(2) && PG_GETARG_BOOL(2);

	if (PG_NARGS() > 2)
	{
		Oid			args[2] = {REGCLASSOID, NAMEOID};
		Oid			fn = LookupFuncName(list_make2(makeString("kyber"), makeString("expiry")), 2, args, true);

		if (OidIsValid(fn) && !kyber_may_execute(GetUserId(), fn))
			aclcheck_error(ACLCHECK_NO_PRIV, OBJECT_FUNCTION, "expiry");
	}
	if (delete_expired && PG_ARGISNULL(1))
		ereport(ERROR,
				(errcode(ERRCODE_INVALID_PARAMETER_VALUE),
				 errmsg("delete_expired needs a column"),
				 errdetail("With none, the table's rows stop expiring, and those past their time stay.")));
	return set_expiry(fcinfo, delete_expired);
}

/* ---------- kyber.connection_id */

/* The unique index on a column alone, or InvalidOid. */
static Oid
unique_index_on(Relation rel, AttrNumber attnum)
{
	List	   *indexes = RelationGetIndexList(rel);
	ListCell   *lc;
	Oid			found = InvalidOid;

	foreach(lc, indexes)
	{
		HeapTuple	it = SearchSysCache1(INDEXRELID, ObjectIdGetDatum(lfirst_oid(lc)));

		if (HeapTupleIsValid(it))
		{
			Form_pg_index index = (Form_pg_index) GETSTRUCT(it);

			if (index->indisunique && index->indisvalid && index->indnatts == 1 && index->indkey.values[0] == attnum)
				found = index->indexrelid;
			ReleaseSysCache(it);
		}
	}
	list_free(indexes);
	return found;
}

/*
 * Whether a proxy is open: its row there, and its lapse still to come by the clock, as kyber.renew_proxy and
 * kyber.open_connection read it, and not by now(), the transaction's start: one that began before a proxy lapsed finds
 * it lapsed too.
 */
static bool
proxy_open(Oid ns, pg_uuid_t *proxy)
{
	Oid			relid = get_relname_relid("proxies", ns);
	AttrNumber	idatt;
	AttrNumber	expatt;
	Relation	rel;
	Oid			index;
	ScanKeyData key;
	SysScanDesc scan;
	HeapTuple	tuple;
	bool		open = false;

	if (!OidIsValid(relid))
		elog(ERROR, "kyber: kyber.proxies is not as kyber made it");
	idatt = get_attnum(relid, "id");
	expatt = get_attnum(relid, "expires_at");
	rel = table_open(relid, AccessShareLock);
	/* Read only as the install script made it. */
	if (idatt <= 0 || expatt <= 0 || TupleDescAttr(RelationGetDescr(rel), idatt - 1)->atttypid != UUIDOID ||
		TupleDescAttr(RelationGetDescr(rel), expatt - 1)->atttypid != TIMESTAMPTZOID ||
		!OidIsValid(index = unique_index_on(rel, idatt)))
		elog(ERROR, "kyber: kyber.proxies is not as kyber made it");
	ScanKeyInit(&key, idatt, BTEqualStrategyNumber, F_UUID_EQ, UUIDPGetDatum(proxy));
	scan = systable_beginscan(rel, index, true, ActiveSnapshotSet() ? GetActiveSnapshot() : NULL, 1, &key);
	tuple = systable_getnext(scan);
	if (HeapTupleIsValid(tuple))
	{
		bool		isnull;
		Datum		expires = heap_getattr(tuple, expatt, RelationGetDescr(rel), &isnull);

		open = !isnull && DatumGetTimestampTz(expires) > GetCurrentTimestamp();
	}
	systable_endscan(scan);
	table_close(rel, AccessShareLock);
	return open;
}

PG_FUNCTION_INFO_V1(kyber_connection_id);

/*
 * The connection kyber.connection's token names, by the token's SHA-256 in kyber.connections: null
 * when the setting is empty, an error when it names no open connection. One whose proxy has lapsed is
 * closed (proxy_open), however long the sweeper takes to delete them. As a column's default, it
 * gives each row the connection that wrote it; a policy that checks the column against it keeps a
 * session from writing for a connection whose token it does not hold.
 */
Datum
kyber_connection_id(PG_FUNCTION_ARGS)
{
	const char *token = connection_token;
	uint8		digest[PG_SHA256_DIGEST_LENGTH];
	pg_cryptohash_ctx *ctx;
	bytea	   *hash;
	Oid			ns;
	Oid			relid;
	Relation	rel;
	AttrNumber	idatt;
	AttrNumber	hashatt;
	AttrNumber	proxyatt;
	Oid			index;
	ScanKeyData key;
	SysScanDesc scan;
	HeapTuple	tuple;
	pg_uuid_t  *id = NULL;

	/* A live query that reads it would not learn of the connection's end: the worker reads this table outside the plan. */
	kyber_refuse_in_worker();
	if (token == NULL || token[0] == '\0')
		PG_RETURN_NULL();
	ctx = pg_cryptohash_create(PG_SHA256);
	if (pg_cryptohash_init(ctx) < 0 || pg_cryptohash_update(ctx, (const uint8 *) token, strlen(token)) < 0 ||
		pg_cryptohash_final(ctx, digest, sizeof(digest)) < 0)
		elog(ERROR, "kyber: could not hash the connection's token");
	pg_cryptohash_free(ctx);
	hash = palloc(VARHDRSZ + sizeof(digest));
	SET_VARSIZE(hash, VARHDRSZ + sizeof(digest));
	memcpy(VARDATA(hash), digest, sizeof(digest));

	ns = get_namespace_oid("kyber", true);
	relid = OidIsValid(ns) ? get_relname_relid("connections", ns) : InvalidOid;
	if (!OidIsValid(relid))
		ereport(ERROR, (errcode(ERRCODE_OBJECT_NOT_IN_PREREQUISITE_STATE), errmsg("kyber.connections does not exist"), errhint("ALTER EXTENSION kyber UPDATE.")));
	idatt = get_attnum(relid, "id");
	hashatt = get_attnum(relid, "token_hash");
	proxyatt = get_attnum(relid, "proxy_id");
	rel = table_open(relid, AccessShareLock);
	/* Read only as the install script made it. */
	if (idatt <= 0 || hashatt <= 0 || proxyatt <= 0 || TupleDescAttr(RelationGetDescr(rel), idatt - 1)->atttypid != UUIDOID ||
		TupleDescAttr(RelationGetDescr(rel), hashatt - 1)->atttypid != BYTEAOID ||
		TupleDescAttr(RelationGetDescr(rel), proxyatt - 1)->atttypid != UUIDOID ||
		!OidIsValid(index = unique_index_on(rel, hashatt)))
		elog(ERROR, "kyber: kyber.connections is not as kyber made it");
	ScanKeyInit(&key, hashatt, BTEqualStrategyNumber, F_BYTEAEQ, PointerGetDatum(hash));
	scan = systable_beginscan(rel, index, true, ActiveSnapshotSet() ? GetActiveSnapshot() : NULL, 1, &key);
	tuple = systable_getnext(scan);
	if (HeapTupleIsValid(tuple))
	{
		bool		isnull;
		bool		proxynull;
		Datum		value = heap_getattr(tuple, idatt, RelationGetDescr(rel), &isnull);
		Datum		proxy = heap_getattr(tuple, proxyatt, RelationGetDescr(rel), &proxynull);

		if (!isnull && !proxynull && proxy_open(ns, DatumGetUUIDP(proxy)))
		{
			id = palloc(sizeof(pg_uuid_t));
			memcpy(id, DatumGetUUIDP(value), sizeof(pg_uuid_t));
		}
	}
	systable_endscan(scan);
	table_close(rel, AccessShareLock);
	if (id == NULL)
		ereport(ERROR,
				(errcode(ERRCODE_INVALID_PARAMETER_VALUE),
				 errmsg("kyber.connection names no open connection"),
				 errdetail("It was closed, or its proxy lapsed, and its rows go with it."),
				 errhint("Open another with kyber.open_connection().")));
	PG_RETURN_UUID_P(id);
}

/* kyber.server()'s "expiry": this database's sweeper, while it runs, and the rows it has deleted since it started. */
void
kyber_sweep_json(StringInfo s)
{
	pid_t		pid = 0;
	uint64		swept = 0;
	int			i;

	if (sweep == NULL)
		return;
	SpinLockAcquire(&sweep->mutex);
	for (i = 0; i < kyber_max_databases; i++)
		if (sweep->slots[i].dboid == MyDatabaseId)
		{
			pid = sweep->slots[i].pid;
			swept = sweep->slots[i].swept;
		}
	SpinLockRelease(&sweep->mutex);
	appendStringInfo(s, ",\"expiry\":{\"sweeper\":");
	if (pid != 0)
		appendStringInfo(s, "%d", (int) pid);
	else
		appendStringInfoString(s, "null");
	appendStringInfo(s, ",\"swept\":" UINT64_FORMAT "}", swept);
}
