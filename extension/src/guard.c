/*
 * What DDL may not undo. kyber.loss_windows and kyber.expirations hold a row for each table that has a loss window or whose
 * rows expire, and a row goes in only for a table that passes a check (kyber_refuses_loss_window, kyber_refuses_expiry): kyber's
 * own functions ask it, and so does the trigger a restore's rows meet (kyber.check_owner). A table that stopped passing it later
 * would keep its row, and pg_dump would write a database that does not restore. So a table with a row is held to the same check
 * after every DDL command that reaches it, and the command is refused where it fails, with the call that ends the row.
 *
 * Which commands reach a table is not a list of theirs: ALTER TYPE … CASCADE alters the tables of that type, ALTER VIEW renames
 * a table's column, and ATTACH PARTITION names the table it changes second. Postgres tells object_access_hook of each relation
 * it changes, so touch() notes every one, and what its row was worth before the command. kyber_guard_check then holds each to
 * the check as the command left it: at the end of the command, in every session that has kyber loaded as the command starts,
 * and otherwise, in one that kyber.check_references loads it into at its first DDL command, at the end of that ALTER TABLE
 * (kyber.check_altered) or at the commit. None of it asks which triggers session_replication_role lets fire.
 *
 * What a restore cannot have as its rows go in (an index on an expiry's column; for a coalesced table, its primary key, no rule
 * and no inheritance) its check leaves out, and a table that lacks it already may go on lacking it: a command is refused only
 * where it takes it away, and only where the table is its role's: another role's DROP … CASCADE of what is its own takes the
 * column or the index too, and that role could not end the row. So is a row that an older kyber let DDL leave behind: its table
 * can be altered, and its row ended.
 */
#include "postgres.h"

#include "access/genam.h"
#include "access/htup_details.h"
#include "access/table.h"
#include "access/transam.h"
#include "access/xact.h"
#include "catalog/dependency.h"
#include "catalog/index.h"
#include "catalog/namespace.h"
#include "catalog/objectaccess.h"
#include "catalog/pg_attribute.h"
#include "catalog/pg_class.h"
#include "catalog/pg_inherits.h"
#include "catalog/pg_rewrite.h"
#include "catalog/pg_type.h"
#include "commands/event_trigger.h"
#include "commands/extension.h"
#include "fmgr.h"
#include "miscadmin.h"
#include "nodes/parsenodes.h"
#include "tcop/utility.h"
#include "utils/acl.h"
#include "utils/builtins.h"
#include "utils/fmgroids.h"
#include "utils/lsyscache.h"
#include "utils/memutils.h"
#include "utils/rel.h"
#include "utils/snapmgr.h"
#include "utils/syscache.h"
#include "utils/timestamp.h"

#include "kyber.h"

/*
 * A table that DDL reached and that has not been checked since: which checks its rows of kyber's are not held to, since they
 * failed them already, before the command. A row that was not there yet failed none: another session can commit one while the
 * command waits for its lock.
 */
typedef struct Touched
{
	Oid			relid;
	int			level;			/* of the command that reached it */
	SubTransactionId subid;		/* and the subtransaction that was in */
	bool		locked;			/* read under the command's lock */
	bool		window_refused; /* its loss window */
	bool		coalescing_refused; /* or the table is not the role's */
	bool		expiry_refused;
	bool		unindexed;		/* no index led with the column its rows expire by, or the table is not the role's */
	AttrNumber	attnum;			/* that column, 0 for none, or for one not read under the lock */
	NameData	attname;
} Touched;

/* What kyber's tables hold for a table, as they are now. */
typedef struct Declared
{
	bool		window;
	bool		coalesced;
	Interval	loss_window;
	bool		expires;
	NameData	attname;
} Declared;

/* In TopTransactionContext, each until it is checked. */
static List *touched = NIL;

/*
 * How many commands the one running now is inside of, itself included: an event trigger, or a function a default or a USING
 * calls, runs commands inside another. Their ends check the tables that they reached, never those of a command around them,
 * whose change can be still to come. 0 outside any, and in the command that loaded kyber.
 */
static int	level = 0;

static object_access_hook_type prev_object_access = NULL;
static ProcessUtility_hook_type prev_process_utility = NULL;

/* ---------- a check's answer */

/* Says why, and that it is so: a check's `return kyber_refusal(…)`. */
bool
kyber_refusal(KyberRefusal *why, int code, const char *message, const char *detail, const char *hint)
{
	why->code = code;
	why->message = message;
	why->detail = detail;
	why->hint = hint;
	return true;
}

/* The error of a row that may not go in. */
void
kyber_raise_refusal(const KyberRefusal *why)
{
	ereport(ERROR,
			(errcode(why->code),
			 errmsg_internal("%s", why->message),
			 why->detail != NULL ? errdetail_internal("%s", why->detail) : 0,
			 why->hint != NULL ? errhint("%s", why->hint) : 0));
}

/* Whether a relation is one kyber's install made. */
bool
kyber_is_own_relation(Oid relid)
{
	Oid			extension = get_extension_oid("kyber", true);

	return OidIsValid(extension) && getExtensionOfObject(RelationRelationId, relid) == extension;
}

/*
 * One of kyber's tables, or InvalidOid in a database where kyber is not created, or not yet updated to it. By name, but only
 * the extension's own: where kyber is not created, any role that may make a schema can give these names to relations of its
 * own. A view or a partitioned table there has no access method to be scanned by, and a table's rows, or a lock on it, would
 * hold every other role's.
 */
Oid
kyber_table(const char *name)
{
	Oid			ns = get_namespace_oid("kyber", true);
	Oid			relid = OidIsValid(ns) ? get_relname_relid(name, ns) : InvalidOid;

	return OidIsValid(relid) && kyber_is_own_relation(relid) ? relid : InvalidOid;
}

/* Refuses a table that is gone, or that the calling role does not own. */
void
kyber_check_table_owner(Oid relid)
{
	HeapTuple	tuple = SearchSysCache1(RELOID, ObjectIdGetDatum(relid));
	Form_pg_class form;

	if (!HeapTupleIsValid(tuple))
		ereport(ERROR, (errcode(ERRCODE_UNDEFINED_TABLE), errmsg("relation with OID %u does not exist", relid)));
	form = (Form_pg_class) GETSTRUCT(tuple);
	if (!has_privs_of_role(GetUserId(), form->relowner))
		aclcheck_error(ACLCHECK_NOT_OWNER, OBJECT_TABLE, NameStr(form->relname));
	ReleaseSysCache(tuple);
}

/*
 * Whether a role may end what kyber holds for a table: its owner, whatever the table has become. Never for kyber's own, whose
 * owner is a superuser as a rule: the row of kyber.proxies is what lapses a client's proxy.
 */
void
kyber_check_ending(Oid relid)
{
	kyber_check_table_owner(relid);
	if (kyber_is_own_relation(relid))
		ereport(ERROR,
				(errcode(ERRCODE_FEATURE_NOT_SUPPORTED),
				 errmsg("\"%s\" is kyber's own, and what kyber holds for it does not end", get_rel_name(relid))));
}

/* ---------- the rows */

/*
 * The row one of kyber's tables holds for a table, copied, or NULL: as of the latest commit and this transaction's own writes,
 * since DDL waits for a lock, and a row can be committed meanwhile. NULL too where kyber's table is gone, or not as the install
 * script made it.
 */
static HeapTuple
find_row(const char *table, Oid relid, const Oid *types, int ntypes, Datum *values)
{
	Oid			rowsid = kyber_table(table);
	Relation	rel;
	TupleDesc	desc;
	ScanKeyData key;
	SysScanDesc scan;
	HeapTuple	row;
	bool		made = true;
	int			i;

	if (!OidIsValid(rowsid))
		return NULL;
	rel = table_open(rowsid, AccessShareLock);
	desc = RelationGetDescr(rel);
	made = desc->natts == ntypes;
	for (i = 0; made && i < ntypes; i++)
		made = TupleDescAttr(desc, i)->atttypid == types[i];
	if (!made)
	{
		table_close(rel, AccessShareLock);
		return NULL;
	}
	/* By its primary key, which reading the index list sets. */
	list_free(RelationGetIndexList(rel));
	ScanKeyInit(&key, 1, BTEqualStrategyNumber, F_OIDEQ, ObjectIdGetDatum(relid));
	scan = systable_beginscan(rel, rel->rd_pkindex, OidIsValid(rel->rd_pkindex), NULL, 1, &key);
	row = systable_getnext(scan);
	if (HeapTupleIsValid(row))
	{
		row = heap_copytuple(row);
		/* Every column is NOT NULL. */
		for (i = 0; i < ntypes; i++)
		{
			bool		isnull;

			values[i] = heap_getattr(row, i + 1, desc, &isnull);
			if (isnull)
				elog(ERROR, "kyber: a null in kyber.%s", table);
		}
	}
	systable_endscan(scan);
	table_close(rel, AccessShareLock);
	return row;
}

static void
read_declared(Oid relid, Declared *d)
{
	static const Oid window_types[] = {REGCLASSOID, INTERVALOID, BOOLOID};
	static const Oid expiry_types[] = {REGCLASSOID, NAMEOID};
	Datum		values[3];
	HeapTuple	row;

	memset(d, 0, sizeof(*d));
	row = find_row("loss_windows", relid, window_types, lengthof(window_types), values);
	if (HeapTupleIsValid(row))
	{
		d->window = true;
		d->loss_window = *DatumGetIntervalP(values[1]);
		d->coalesced = DatumGetBool(values[2]);
		heap_freetuple(row);
	}
	row = find_row("expirations", relid, expiry_types, lengthof(expiry_types), values);
	if (HeapTupleIsValid(row))
	{
		d->expires = true;
		d->attname = *DatumGetName(values[1]);
		heap_freetuple(row);
	}
}

static void
forget_row(const char *table, Oid relid)
{
	Oid			types[] = {OIDOID};
	Datum		values[] = {ObjectIdGetDatum(relid)};

	(void) kyber_write_as_owner(table, psprintf("delete from kyber.%s where relid = $1::regclass", table), 1, types, values);
}

/* ---------- before a command */

static bool
refuses_expiry(Oid relid, const Declared *d, KyberRefusal *why)
{
	return kyber_refuses_expiry(relid, why) || kyber_refuses_expiry_column(relid, NameStr(d->attname), why);
}

/*
 * Notes a table that a command is changing, once for each command until it is checked, as the catalog's caches show it: before the change, which
 * they do not show until the command counter moves. Nothing for what no row may name: a system catalog, a temporary table, or
 * anything but a table. Nor for a table with no row, once the command holds its lock, which a new row waits for.
 *
 * One noted before its lock is read again at the first change under it: a transaction that the command waited for can have
 * given the table another column by the same name. What it failed before the lock counts only where it fails it still, and the
 * reverse: FORCE ROW LEVEL SECURITY, which calls no hook before 17, can be done by the time another change of its command does.
 */
static void
touch(Oid relid, bool locked)
{
	HeapTuple	tuple;
	bool		table;
	bool		owned;
	ListCell   *lc;
	Touched    *t = NULL;
	Touched		now;
	Declared	d;
	KyberRefusal why;

	if (relid < FirstNormalObjectId)
		return;
	foreach(lc, touched)
		if (((Touched *) lfirst(lc))->relid == relid && ((Touched *) lfirst(lc))->level == level)
			t = lfirst(lc);
	if (t != NULL && (t->locked || !locked))
		return;
	tuple = SearchSysCache1(RELOID, ObjectIdGetDatum(relid));
	if (!HeapTupleIsValid(tuple))
		return;
	{
		Form_pg_class form = (Form_pg_class) GETSTRUCT(tuple);

		table = (form->relkind == RELKIND_RELATION || form->relkind == RELKIND_PARTITIONED_TABLE) && form->relpersistence != RELPERSISTENCE_TEMP;
		owned = has_privs_of_role(GetUserId(), form->relowner);
	}
	ReleaseSysCache(tuple);
	if (!table)
		return;
	read_declared(relid, &d);
	if (t == NULL && locked && !d.window && !d.expires)
		return;
	memset(&now, 0, sizeof(now));
	now.relid = relid;
	now.level = level;
	now.subid = GetCurrentSubTransactionId();
	now.locked = locked;
	now.window_refused = d.window && kyber_refuses_loss_window(relid, &why);
	now.coalescing_refused = !owned || (d.coalesced && kyber_refuses_coalescing(relid, &why));
	now.expiry_refused = d.expires && refuses_expiry(relid, &d, &why);
	now.unindexed = !owned || !locked;
	if (d.expires && locked)
	{
		now.attnum = Max(get_attnum(relid, NameStr(d.attname)), 0);
		now.attname = d.attname;
		now.unindexed = now.unindexed || (now.attnum > 0 && !kyber_expiry_indexed(relid, now.attnum));
	}
	if (t == NULL)
	{
		MemoryContext old = MemoryContextSwitchTo(TopTransactionContext);

		t = palloc(sizeof(Touched));
		*t = now;
		touched = lappend(touched, t);
		MemoryContextSwitchTo(old);
		return;
	}
	now.subid = t->subid;
	now.window_refused = now.window_refused && t->window_refused;
	now.coalescing_refused = now.coalescing_refused && t->coalescing_refused;
	now.expiry_refused = now.expiry_refused && t->expiry_refused;
	*t = now;
}

/* The table of a rule the command has just made, which its snapshot does not show yet. */
static Oid
rule_table(Oid ruleid)
{
	Relation	rel = table_open(RewriteRelationId, AccessShareLock);
	ScanKeyData key;
	SysScanDesc scan;
	HeapTuple	tuple;
	Oid			relid = InvalidOid;

	ScanKeyInit(&key, Anum_pg_rewrite_oid, BTEqualStrategyNumber, F_OIDEQ, ObjectIdGetDatum(ruleid));
	scan = systable_beginscan(rel, RewriteOidIndexId, true, SnapshotSelf, 1, &key);
	tuple = systable_getnext(scan);
	if (HeapTupleIsValid(tuple))
		relid = ((Form_pg_rewrite) GETSTRUCT(tuple))->ev_class;
	systable_endscan(scan);
	table_close(rel, AccessShareLock);
	return relid;
}

static void
guard_object_access(ObjectAccessType access, Oid classId, Oid objectId, int subId, void *arg)
{
	if (prev_object_access != NULL)
		prev_object_access(access, classId, objectId, subId, arg);
	if (access == OAT_POST_ALTER && classId == RelationRelationId)
		touch(objectId, true);
	else if (access == OAT_POST_ALTER && classId == InheritsRelationId)
	{
		/* A child or partition, and its parent. */
		touch(objectId, true);
		touch(((ObjectAccessPostAlter *) arg)->auxiliary_id, true);
	}
	else if (access == OAT_POST_CREATE && classId == RewriteRelationId)
		touch(rule_table(objectId), true);
	else if (access == OAT_DROP && classId == RelationRelationId)
	{
		/* Before the drop: an index's table, or the table itself, or one of its columns. */
		Oid			indexed = IndexGetRelation(objectId, true);

		touch(OidIsValid(indexed) ? indexed : objectId, true);
	}
}

/*
 * As a command starts: the table an ALTER TABLE names, since Postgres before 17 tells no hook of FORCE ROW LEVEL SECURITY. By
 * name and unlocked, so a row another session commits while the command waits for its lock is not there yet.
 */
void
kyber_guard_begin(Node *stmt)
{
	if (IsA(stmt, AlterTableStmt))
		touch(RangeVarGetRelid(((AlterTableStmt *) stmt)->relation, NoLock, true), false);
}

/* ---------- after it */

/* The call that ends what a table has, for a hint: SELECT kyber.<function>('<table>', <value>). */
static char *
ending_call(const char *function, Oid relid, const char *value)
{
	return psprintf("SELECT kyber.%s(%s, %s)", function,
					quote_literal_cstr(quote_qualified_identifier(get_namespace_name(get_rel_namespace(relid)), get_rel_name(relid))), value);
}

/* A check's reason, as an error's detail: true of the table only as the command would leave it. */
static char *
as_detail(const KyberRefusal *why)
{
	return psprintf("After the command, %s.", why->message);
}

/* Holds a table to the checks of the rows it has, as the command left it. */
static void
check_touched(const Touched *t)
{
	Oid			relid = t->relid;
	Declared	d;
	KyberRefusal why;

	read_declared(relid, &d);
	if (!d.window && !d.expires)
		return;
	/* Gone, and its rows with it: kyber.forget_dropped's work, where session_replication_role kept it from firing. */
	if (!SearchSysCacheExists1(RELOID, ObjectIdGetDatum(relid)))
	{
		if (d.window)
			forget_row("loss_windows", relid);
		if (d.expires)
			forget_row("expirations", relid);
		return;
	}
	if (d.window && !t->window_refused && kyber_refuses_loss_window(relid, &why))
		ereport(ERROR,
				(errcode(ERRCODE_DEPENDENT_OBJECTS_STILL_EXIST),
				 errmsg("\"%s\" could no longer keep its loss window", get_rel_name(relid)),
				 errdetail_internal("%s", as_detail(&why)),
				 errhint("End it first: %s.", ending_call("loss_window", relid, "null"))));
	if (d.coalesced && !t->coalescing_refused && kyber_refuses_coalescing(relid, &why))
		ereport(ERROR,
				(errcode(ERRCODE_DEPENDENT_OBJECTS_STILL_EXIST),
				 errmsg("\"%s\" could no longer be coalesced", get_rel_name(relid)),
				 errdetail_internal("%s", as_detail(&why)),
				 /* A window set again needs kyber preloaded, and one ended does not. */
				 kyber_takes_loss_windows() ? errhint("End that first, and keep its loss window: %s.",
									   ending_call("loss_window", relid, quote_literal_cstr(DatumGetCString(DirectFunctionCall1(interval_out, IntervalPGetDatum(&d.loss_window))))))
				 : errhint("End its loss window first: %s.", ending_call("loss_window", relid, "null"))));
	if (!d.expires)
		return;
	/* The row names its column by name, which pg_dump keeps where a column's number can change: it follows a rename, and goes with the column. */
	if (t->attnum > 0 && strcmp(NameStr(t->attname), NameStr(d.attname)) == 0)
	{
		HeapTuple	tuple = SearchSysCache2(ATTNUM, ObjectIdGetDatum(relid), Int16GetDatum(t->attnum));
		bool		dropped = !HeapTupleIsValid(tuple) || ((Form_pg_attribute) GETSTRUCT(tuple))->attisdropped;

		if (!dropped)
			d.attname = ((Form_pg_attribute) GETSTRUCT(tuple))->attname;
		if (HeapTupleIsValid(tuple))
			ReleaseSysCache(tuple);
		if (dropped)
		{
			forget_row("expirations", relid);
			return;
		}
		if (strcmp(NameStr(t->attname), NameStr(d.attname)) != 0)
		{
			Oid			types[] = {OIDOID, NAMEOID};
			Datum		values[] = {ObjectIdGetDatum(relid), NameGetDatum(&d.attname)};

			(void) kyber_write_as_owner("expirations", "update kyber.expirations set attname = $2 where relid = $1::regclass", 2, types, values);
		}
	}
	if (!t->expiry_refused && refuses_expiry(relid, &d, &why))
		ereport(ERROR,
				(errcode(ERRCODE_DEPENDENT_OBJECTS_STILL_EXIST),
				 errmsg("the rows of \"%s\" could no longer expire by its column \"%s\"", get_rel_name(relid), NameStr(d.attname)),
				 errdetail_internal("%s", as_detail(&why)),
				 errhint("End that first: %s.", ending_call("expiry", relid, "null"))));
	if (!t->expiry_refused && !t->unindexed && !kyber_expiry_indexed(relid, get_attnum(relid, NameStr(d.attname))))
		kyber_refuse_unindexed(relid, NameStr(d.attname));
}

/* The first table noted by a command of a level or by one inside it, or NULL. */
static Touched *
next_touched(int from)
{
	ListCell   *lc;

	foreach(lc, touched)
	{
		Touched    *t = lfirst(lc);

		if (t->level >= from)
			return t;
	}
	return NULL;
}

/* Holds those tables to their checks. */
static void
check_level(int from)
{
	Touched    *t = next_touched(from);

	if (t == NULL)
		return;
	CommandCounterIncrement();
	for (; t != NULL; t = next_touched(from))
	{
		check_touched(t);
		touched = list_delete_ptr(touched, t);
		pfree(t);
	}
}

/* At the end of the command running now. */
void
kyber_guard_check(void)
{
	check_level(level);
}

static void
guard_process_utility(PlannedStmt *pstmt, const char *queryString, bool readOnlyTree, ProcessUtilityContext context, ParamListInfo params, QueryEnvironment *queryEnv, DestReceiver *dest, QueryCompletion *qc)
{
	/* A part of another command, which ends later. */
	bool		part = context == PROCESS_UTILITY_SUBCOMMAND;
	bool		transaction = IsA(pstmt->utilityStmt, TransactionStmt);

	ProcessUtility_hook_type next = prev_process_utility != NULL ? prev_process_utility : standard_ProcessUtility;

	/*
	 * What the command that loaded kyber left, unless this one runs inside it. Before a savepoint too: past it, a rollback would
	 * take back the row that the check writes, and leave the change that the row follows.
	 */
	if (context == PROCESS_UTILITY_TOPLEVEL && (!transaction || ((TransactionStmt *) pstmt->utilityStmt)->kind == TRANS_STMT_SAVEPOINT))
		check_level(0);
	/* COMMIT and ROLLBACK only say what the transaction is to do: a commit's check is below. */
	if (part || transaction)
	{
		next(pstmt, queryString, readOnlyTree, context, params, queryEnv, dest, qc);
		return;
	}
	level++;
	PG_TRY();
	{
		kyber_guard_begin(pstmt->utilityStmt);
		next(pstmt, queryString, readOnlyTree, context, params, queryEnv, dest, qc);
		kyber_guard_check();
	}
	PG_FINALLY();
	{
		level--;
	}
	PG_END_TRY();
}

/* A command that kyber was loaded during, or that commits as it goes, as DROP INDEX CONCURRENTLY does. */
static void
guard_xact_callback(XactEvent event, void *arg)
{
	switch (event)
	{
		case XACT_EVENT_PRE_COMMIT:
		case XACT_EVENT_PRE_PREPARE:
			check_level(0);
			break;
		case XACT_EVENT_COMMIT:
		case XACT_EVENT_PREPARE:
		case XACT_EVENT_ABORT:
			touched = NIL;
			break;
		default:
			break;
	}
}

/* A savepoint's rollback, or a block's that catches an error, takes back what the commands inside it did, and with it what the tables they reached were before. */
static void
guard_subxact_callback(SubXactEvent event, SubTransactionId mySubid, SubTransactionId parentSubid, void *arg)
{
	ListCell   *lc;

	if (event != SUBXACT_EVENT_ABORT_SUB)
		return;
	foreach(lc, touched)
	{
		/* Its own, or one that began, and so ended, inside it. */
		if (((Touched *) lfirst(lc))->subid >= mySubid)
			touched = foreach_delete_current(touched, lc);
	}
}

/* In every session kyber is loaded in, preloaded or not: a restore's rows, and DDL, come to a server that does not preload it too. */
void
kyber_guard_init(void)
{
	prev_object_access = object_access_hook;
	object_access_hook = guard_object_access;
	prev_process_utility = ProcessUtility_hook;
	ProcessUtility_hook = guard_process_utility;
	RegisterXactCallback(guard_xact_callback, NULL);
	RegisterSubXactCallback(guard_subxact_callback, NULL);
}

PG_FUNCTION_INFO_V1(kyber_check_altered);

/* An event trigger at the end of ALTER TABLE: in the session it loaded kyber into, or whose ddl_command_start did, the error comes with the command and not with its commit. */
Datum
kyber_check_altered(PG_FUNCTION_ARGS)
{
	if (!CALLED_AS_EVENT_TRIGGER(fcinfo))
		ereport(ERROR, (errcode(ERRCODE_E_R_I_E_TRIGGER_PROTOCOL_VIOLATED), errmsg("kyber.check_altered is called as an event trigger only")));
	kyber_guard_check();
	PG_RETURN_NULL();
}
