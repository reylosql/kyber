/*
 * Which columns an update changed, included by decoder.c.
 *
 * The log says an update's new row and, under any replica identity but FULL, nothing of its old one
 * while its key stays. But the changes of a row are decoded in the order they were made, so its old row
 * is the one its last change wrote. The decoder keeps that one for the rows live queries read, and
 * an update of no column a query's statement reads is none of that query's (changes_nothing_read).
 *
 * A row is kept as its columns' values in order, each a tag and its bytes, or their hash where they are
 * many, under its table and the hash of its replica identity's key. What is kept is the last change
 * decoded, or it is gone: a change takes its row's entry out before it is matched and puts the new one in
 * after. A change not committed yet (a streamed transaction's) puts none, and every entry of a table goes at
 * its DDL, at a TRUNCATE, and where its replica identity or its columns are not those the entries were kept by.
 */

/* The bytes kept at most for all tables: past it, the rows changed longest ago go. */
#define VERSIONS_MAX_BYTES (8 * 1024 * 1024)
/* A value of more bytes than this is kept as its hash. */
#define VERSION_INLINE 24

#define VERSION_NULL 0xFF		/* or a dropped column's */
#define VERSION_UNSAID 0xFE		/* TOASTed and unchanged: the change does not hold it */
#define VERSION_REWRITTEN 0xFD	/* TOASTed and written again: taken as another value */
#define VERSION_HASHED 0xFC
/* any other: so many bytes follow */

typedef struct VersionKey
{
	KyberRowHash key;			/* of the replica identity's packed key, under this process's secret */
	Oid			relid;
	uint32		pad;
} VersionKey;

typedef struct Version
{
	VersionKey	key;
	dlist_node	recent;			/* in State.versions_recent, the last written first */
	dlist_node	node;			/* in its table's */
	struct ByRel *br;
	int			len;
	unsigned char *row;
} Version;

#define VERSION_BYTES(len) ((Size) (len) + sizeof(Version) + 2 * sizeof(void *) + 16)

static inline int
version_part(const unsigned char *p)
{
	if (*p == VERSION_HASHED)
		return 1 + sizeof(KyberRowHash);
	return *p >= VERSION_REWRITTEN ? 1 : 1 + *p;
}

/* A row's values as they are kept. Where one is unsaid and `was`, the row before, has it, it is that row's. */
static void
version_write(StringInfo out, TupleDesc desc, const Datum *values, const bool *nulls, const unsigned char *was)
{
	int			i;

	StaticAssertStmt(VERSION_INLINE < VERSION_HASHED, "a length is no tag");
	resetStringInfo(out);
	for (i = 0; i < desc->natts; i++)
	{
		Form_pg_attribute a = TupleDescAttr(desc, i);
		const unsigned char *old = was;
		unsigned char tag;
		char		fixed[sizeof(Datum)];
		const char *bytes;
		Size		len;

		if (was != NULL)
			was += version_part(was);
		if (a->attisdropped || nulls[i])
		{
			appendStringInfoChar(out, (char) VERSION_NULL);
			continue;
		}
		if (a->attbyval)
		{
			store_att_byval(fixed, values[i], a->attlen);
			bytes = fixed;
			len = a->attlen;
		}
		else
		{
			bytes = DatumGetPointer(values[i]);
			if (a->attlen == -1 && VARATT_IS_EXTERNAL(bytes))
			{
				if (!VARATT_IS_EXTERNAL_ONDISK(bytes))
					appendStringInfoChar(out, (char) VERSION_REWRITTEN);
				else if (old != NULL && *old != VERSION_REWRITTEN)
					appendBinaryStringInfo(out, (const char *) old, version_part(old));
				else
					appendStringInfoChar(out, (char) VERSION_UNSAID);
				continue;
			}
			/* As stored, its header and compression included: an update leaves a value it does not set as it was. */
			len = a->attlen == -1 ? VARSIZE_ANY(bytes) : a->attlen == -2 ? strlen(bytes) + 1 : a->attlen;
		}
		if (len <= VERSION_INLINE)
		{
			tag = (unsigned char) len;
			appendStringInfoChar(out, (char) tag);
			appendBinaryStringInfo(out, bytes, len);
		}
		else
		{
			KyberRowHash hash = kyber_row_hash(bytes, len);

			appendStringInfoChar(out, (char) VERSION_HASHED);
			appendBinaryStringInfo(out, (char *) &hash, sizeof(hash));
		}
	}
}

/* The columns two rows as kept differ in, one written over the other (version_write). */
static void
version_changes(const unsigned char *was, const unsigned char *now, int natts, uint64 *changed)
{
	int			i;

	for (i = 0; i < natts; i++)
	{
		int			a = version_part(was);
		int			b = version_part(now);

		/* Two unsaid values are one, and what a value written again was is not kept. */
		if (*now != VERSION_UNSAID && (*now == VERSION_REWRITTEN || a != b || memcmp(was, now, a) != 0))
			changed[(i + 1) / 64] |= UINT64CONST(1) << ((i + 1) % 64);
		was += a;
		now += b;
	}
}

static void
version_drop(State *st, Version *v)
{
	dlist_delete(&v->recent);
	dlist_delete(&v->node);
	st->versions_bytes -= VERSION_BYTES(v->len);
	v->br->nversions--;
	pfree(v->row);
	hash_search(st->versions, &v->key, HASH_REMOVE, NULL);
}

/* Every row kept of a table. */
static void
versions_drop(State *st, ByRel *br)
{
	dlist_mutable_iter iter;

	if (br->nversions > 0)
		dlist_foreach_modify(iter, &br->versions)
			version_drop(st, dlist_container(Version, node, iter.cur));
	if (br->versions_desc != NULL && --br->versions_desc->tdrefcount == 0)
		FreeTupleDesc(br->versions_desc);
	br->versions_desc = NULL;
}

static void
versions_drop_all(State *st)
{
	while (!dlist_is_empty(&st->versions_recent))
	{
		Version    *v = dlist_head_element(Version, recent, &st->versions_recent);

		versions_drop(st, v->br);
	}
}

/* Whether a table's rows are kept by the replica identity and columns it has in this change: entries kept by others go first. */
static bool
versions_settle(State *st, ByRel *br, Relation relation)
{
	Oid			index = RelationGetReplicaIndex(relation);
	TupleDesc	desc = RelationGetDescr(relation);
	Bitmapset  *key;
	int			x = -1;

	if (br->versions_desc != NULL && br->versions_index == index && br->versions_desc == desc)
		return true;
	versions_drop(st, br);
	if (!OidIsValid(index) || desc->natts >= KYBER_COLUMN_WORDS * 64)
		return false;
	key = RelationGetIndexAttrBitmap(relation, INDEX_ATTR_BITMAP_IDENTITY_KEY);
	br->vnkeyatts = 0;
	while ((x = bms_next_member(key, x)) >= 0)
	{
		AttrNumber	att = x + FirstLowInvalidHeapAttributeNumber;

		if (att <= 0 || br->vnkeyatts == INDEX_MAX_KEYS)
			return false;
		br->vkeyatts[br->vnkeyatts] = att;
		br->vkeytypes[br->vnkeyatts++] = TupleDescAttr(desc, att - 1)->atttypid;
	}
	if (br->vnkeyatts == 0)
		return false;
	br->vkeysend_ready = false;
	/* Held, so that the columns of another shape never have its address. As the caches hold one: no resource owner's. */
	desc->tdrefcount++;
	br->versions_desc = desc;
	br->versions_index = index;
	return true;
}
