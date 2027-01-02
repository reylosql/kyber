/*
 * Foreign keys onto kyber's tables. kyber.proxies and kyber.connections belong to the superuser who made the extension, and the
 * database's owner may reference them (REFERENCES (id)), so that its own rows go with a closed connection. Postgres checks each
 * row written to a referencing table by reading the referenced one as that table's owner, with the row's value cast to the
 * referenced column's type where the two differ: a cast from a type a role made is that role's function, and it would run as
 * the owner. So a foreign key onto any of kyber's tables takes a column of the referenced column's own type, or of a domain
 * over it, which Postgres reads as its base type with no cast, compared by that type's own equality. Each foreign key is held to
 * it as it is made, in every session kyber is loaded in: preloaded, every session, and otherwise any that runs a DDL command
 * (kyber.check_references, an event trigger on ddl_command_start, which loads it), before the command makes the key. An update
 * from 0.2.0, which had no such check, refuses while one that breaks it is there (kyber.check_existing_references).
 */
#include "postgres.h"

#include "access/genam.h"
#include "access/htup_details.h"
#include "access/stratnum.h"
#include "access/table.h"
#include "access/transam.h"
#include "catalog/dependency.h"
#include "catalog/objectaccess.h"
#include "catalog/pg_class.h"
#include "catalog/pg_constraint.h"
#include "commands/event_trigger.h"
#include "commands/extension.h"
#include "fmgr.h"
#include "utils/builtins.h"
#include "utils/fmgroids.h"
#include "utils/lsyscache.h"
#include "utils/regproc.h"
#include "utils/snapmgr.h"

#include "kyber.h"

static object_access_hook_type prev_object_access = NULL;

/* A relation's name as a message names it, qualified; its OID where the catalog does not have it yet. */
static char *
relation_name(Oid relid)
{
	char	   *name = get_rel_name(relid);
	char	   *schema = name != NULL ? get_namespace_name(get_rel_namespace(relid)) : NULL;

	return schema != NULL ? quote_qualified_identifier(schema, name) : psprintf("%u", relid);
}

/*
 * Whether a constraint keeps to the rule above: true for any that is not a foreign key onto one of kyber's tables. One that
 * does not is reported at elevel, ERROR as it is made.
 */
static bool
reference_allowed(HeapTuple tuple, int elevel)
{
	Form_pg_constraint con = (Form_pg_constraint) GETSTRUCT(tuple);
	Oid			kyber;
	int			nkeys;
	int			ndelete;
	AttrNumber	conkey[INDEX_MAX_KEYS];
	AttrNumber	confkey[INDEX_MAX_KEYS];
	AttrNumber	delete_columns[INDEX_MAX_KEYS];
	Oid			pfeqop[INDEX_MAX_KEYS];
	Oid			ppeqop[INDEX_MAX_KEYS];
	Oid			ffeqop[INDEX_MAX_KEYS];

	if (con->contype != CONSTRAINT_FOREIGN)
		return true;
	kyber = get_extension_oid("kyber", true);
	if (!OidIsValid(kyber) || getExtensionOfObject(RelationRelationId, con->confrelid) != kyber)
		return true;
#if PG_VERSION_NUM >= 150000
	DeconstructFkConstraintRow(tuple, &nkeys, conkey, confkey, pfeqop, ppeqop, ffeqop, &ndelete, delete_columns);
#else
	DeconstructFkConstraintRow(tuple, &nkeys, conkey, confkey, pfeqop, ppeqop, ffeqop);
	(void) ndelete;
	(void) delete_columns;
#endif
	for (int i = 0; i < nkeys; i++)
	{
		Oid			pktype = get_atttype(con->confrelid, confkey[i]);
		Oid			fktype = get_atttype(con->conrelid, conkey[i]);
		char	   *column = get_attname(con->conrelid, conkey[i], true);

		if (!OidIsValid(pktype) || !OidIsValid(fktype) || getBaseType(fktype) != pktype)
		{
			ereport(elevel,
					(errcode(ERRCODE_DATATYPE_MISMATCH),
					 errmsg("a foreign key onto %s needs a column of type %s", relation_name(con->confrelid), format_type_be(pktype)),
					 errdetail("Foreign key \"%s\" on %s has column \"%s\" of type %s. Postgres checks each row it writes there by reading %s as that table's owner, and would cast the column to %s there.",
							   NameStr(con->conname), relation_name(con->conrelid), column != NULL ? column : "?", format_type_be(fktype),
							   relation_name(con->confrelid), format_type_be(pktype)),
					 errhint("Use a column of type %s, or of a domain over it.", format_type_be(pktype))));
			return false;
		}
		/* For a column of the referenced type, Postgres takes that type's own equality, which initdb made: an operator a role made is refused. */
		if (pfeqop[i] != ppeqop[i] || ffeqop[i] != ppeqop[i] || ppeqop[i] >= FirstNormalObjectId)
		{
			ereport(elevel,
					(errcode(ERRCODE_DATATYPE_MISMATCH),
					 errmsg("a foreign key onto %s needs the equality of type %s", relation_name(con->confrelid), format_type_be(pktype)),
					 errdetail("Foreign key \"%s\" on %s compares column \"%s\" with operator %s.",
							   NameStr(con->conname), relation_name(con->conrelid), column != NULL ? column : "?", format_operator(pfeqop[i]))));
			return false;
		}
	}
	return true;
}

/* A constraint the command has just made, which its snapshot does not show yet: read as the command left it, as sepgsql reads a new object. */
static void
check_new_constraint(Oid conoid)
{
	Relation	rel = table_open(ConstraintRelationId, AccessShareLock);
	ScanKeyData key;
	SysScanDesc scan;
	HeapTuple	tuple;

	ScanKeyInit(&key, Anum_pg_constraint_oid, BTEqualStrategyNumber, F_OIDEQ, ObjectIdGetDatum(conoid));
	scan = systable_beginscan(rel, ConstraintOidIndexId, true, SnapshotSelf, 1, &key);
	tuple = systable_getnext(scan);
	/* Refused unread: a foreign key kyber cannot read is one it cannot let through. */
	if (!HeapTupleIsValid(tuple))
		elog(ERROR, "could not read constraint %u as its command made it", conoid);
	(void) reference_allowed(tuple, ERROR);
	systable_endscan(scan);
	table_close(rel, AccessShareLock);
}

static void
references_object_access(ObjectAccessType access, Oid classId, Oid objectId, int subId, void *arg)
{
	if (prev_object_access != NULL)
		prev_object_access(access, classId, objectId, subId, arg);
	/* Every way a foreign key is made goes through CreateConstraintEntry, which calls this as it makes the row: CREATE TABLE, ALTER TABLE's ADD and ALTER COLUMN TYPE, which makes the key again, and a partition's copy of its parent's. */
	if (access == OAT_POST_CREATE && classId == ConstraintRelationId)
		check_new_constraint(objectId);
}

/* In every session kyber is loaded in, preloaded or not: a foreign key is made by whoever runs DDL, in any session. */
void
kyber_references_init(void)
{
	prev_object_access = object_access_hook;
	object_access_hook = references_object_access;
}

PG_FUNCTION_INFO_V1(kyber_check_references);

/*
 * An event trigger on ddl_command_start. The call loads kyber into a session that has not loaded it yet, before the command runs,
 * and with it the check above and what guard.c holds the command to, which looks at the table it names here.
 */
Datum
kyber_check_references(PG_FUNCTION_ARGS)
{
	if (!CALLED_AS_EVENT_TRIGGER(fcinfo))
		ereport(ERROR, (errcode(ERRCODE_E_R_I_E_TRIGGER_PROTOCOL_VIOLATED), errmsg("kyber.check_references is called as an event trigger only")));
	kyber_guard_begin(((EventTriggerData *) fcinfo->context)->parsetree);
	PG_RETURN_NULL();
}

PG_FUNCTION_INFO_V1(kyber_check_existing_references);

/*
 * The update from 0.2.0's: every foreign key onto kyber's tables made before, held to the rule above. Each that breaks it is
 * named, and the update refuses while any is there.
 */
Datum
kyber_check_existing_references(PG_FUNCTION_ARGS)
{
	Relation	rel = table_open(ConstraintRelationId, AccessShareLock);
	SysScanDesc scan = systable_beginscan(rel, InvalidOid, false, NULL, 0, NULL);
	HeapTuple	tuple;
	int			refused = 0;

	while (HeapTupleIsValid(tuple = systable_getnext(scan)))
		if (!reference_allowed(tuple, WARNING))
			refused++;
	systable_endscan(scan);
	table_close(rel, AccessShareLock);
	if (refused > 0)
		ereport(ERROR,
				(errcode(ERRCODE_DATATYPE_MISMATCH),
				 errmsg_plural("%d foreign key onto kyber's tables needs a column of the type it references",
							   "%d foreign keys onto kyber's tables need a column of the type they reference", refused, refused),
				 errhint("Drop each one named above, or make its column of the type it references, then update kyber again.")));
	PG_RETURN_VOID();
}
