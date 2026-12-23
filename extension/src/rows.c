/*
 * Rows a query remembers
 *
 * Under a replica identity that is not FULL, an update or a delete says which row but not what the row was. A query that needs to know keeps a map of each such table: every row it has read, by a keyed hash of the row's replica identity, with the row's values in the columns the statement reads of it (delta.c, RowShape). A run leaves them as it reads (kyber_capture_note), a probe adds the rows it read that another table's change can have brought in, and they follow every change the result takes. So a map holds every row the result came of, as it is, and a row it does not hold is one the query never read, of which nothing it returned came.
 *
 * It costs memory by the row, so a row's values lie in its entry, beside its hash: those of a fixed length one after another, and the others in one piece of memory of their own.
 */
#include "postgres.h"

#include "access/tupmacs.h"
#include "utils/datum.h"
#include "utils/hsearch.h"
#include "utils/memutils.h"

#include "kyber.h"

/* A map may take this many bytes of values that are not of a fixed length for each row it may hold, whichever rows they are of. */
#define ROW_VAR_BYTES 256

/* An entry is the row's hash, a pointer to its values of no fixed length where the table has such columns, a bit for each column that is null and one more for a row that is gone, and the other values. */
#define VAR_AT(entry) ((char *) (entry) + sizeof(KyberRowHash))

struct KyberRows
{
	MemoryContext cxt;
	HTAB	   *rows;
	bool		limited;		/* it holds kyber.delta_members rows at most */
	int			ncols;
	const KyberRowCol *cols;
	bool		var;			/* a column of no fixed length is among them */
	int			bits_at;
	int			fixed_at;
	Size		var_bytes;
};

KyberRows *
kyber_rows_make(MemoryContext parent, int ncols, const KyberRowCol *cols, bool limited)
{
	MemoryContext cxt = AllocSetContextCreate(parent, "kyber rows", ALLOCSET_SMALL_SIZES);
	KyberRows  *m = MemoryContextAllocZero(cxt, sizeof(KyberRows));
	KyberRowCol *own = MemoryContextAlloc(cxt, sizeof(KyberRowCol) * Max(ncols, 1));
	HASHCTL		ctl;
	int			i;

	/* The classification the columns are of can go before the map does. */
	memcpy(own, cols, sizeof(KyberRowCol) * ncols);
	m->cxt = cxt;
	m->limited = limited;
	m->ncols = ncols;
	m->cols = own;
	for (i = 0; i < ncols; i++)
		m->var |= cols[i].len < 0;
	m->bits_at = sizeof(KyberRowHash) + (m->var ? sizeof(char *) : 0);
	m->fixed_at = m->bits_at + ncols / BITS_PER_BYTE + 1;
	memset(&ctl, 0, sizeof(ctl));
	ctl.keysize = sizeof(KyberRowHash);
	ctl.entrysize = m->fixed_at;
	for (i = 0; i < ncols; i++)
		if (cols[i].len > 0)
			ctl.entrysize += cols[i].len;
	ctl.hcxt = cxt;
	m->rows = hash_create("kyber rows", 64, &ctl, HASH_ELEM | HASH_BLOBS | HASH_CONTEXT);
	return m;
}

void
kyber_rows_free(KyberRows *m)
{
	if (m != NULL)
		MemoryContextDelete(m->cxt);
}

/* They live as long as this memory from here on. */
void
kyber_rows_move(KyberRows *m, MemoryContext parent)
{
	MemoryContextSetParent(m->cxt, parent);
}

long
kyber_rows_count(KyberRows *m)
{
	return m ? hash_get_num_entries(m->rows) : 0;
}

Size
kyber_rows_bytes(KyberRows *m)
{
	return MemoryContextMemAllocated(m->cxt, true);
}

static inline bool
has_bit(const KyberRows *m, const char *entry, int i)
{
	return (entry[m->bits_at + i / BITS_PER_BYTE] >> (i % BITS_PER_BYTE)) & 1;
}

static void
free_var(KyberRows *m, char *entry)
{
	char	   *var;

	if (!m->var)
		return;
	memcpy(&var, VAR_AT(entry), sizeof(var));
	if (var == NULL)
		return;
	m->var_bytes -= GetMemoryChunkSpace(var);
	pfree(var);
}

/* The row's entry, its old values gone, those of no fixed length now `var`, and its null bits clear. */
static char *
enter(KyberRows *m, const KyberRowHash *row, char *var)
{
	bool		found;
	char	   *entry = hash_search(m->rows, row, HASH_ENTER, &found);

	if (found)
		free_var(m, entry);
	if (m->var)
		memcpy(VAR_AT(entry), &var, sizeof(var));
	if (var != NULL)
		m->var_bytes += GetMemoryChunkSpace(var);
	memset(entry + m->bits_at, 0, m->fixed_at - m->bits_at);
	return entry;
}

/* The row is as these values say from here on; false when the map is full. A value may be a pointer into TOAST, and is kept as one. */
bool
kyber_rows_put(KyberRows *m, const KyberRowHash *row, const Datum *values, const bool *nulls)
{
	char	   *entry;
	char	   *fixed;
	char	   *var = NULL;
	Size		size = 0;
	int			i;

	/* The memory they take is had before the entry is, which so never lacks them. */
	for (i = 0; m->var && i < m->ncols; i++)
		if (m->cols[i].len < 0 && !nulls[i])
			size = INTALIGN(size) + VARSIZE_ANY(DatumGetPointer(values[i]));
	if (size > 0)
		var = MemoryContextAllocExtended(m->cxt, size, MCXT_ALLOC_HUGE);
	for (size = 0, i = 0; var != NULL && i < m->ncols; i++)
		if (m->cols[i].len < 0 && !nulls[i])
		{
			Size		n = VARSIZE_ANY(DatumGetPointer(values[i]));

			size = INTALIGN(size);
			memcpy(var + size, DatumGetPointer(values[i]), n);
			size += n;
		}
	entry = enter(m, row, var);
	fixed = entry + m->fixed_at;
	for (i = 0; i < m->ncols; i++)
	{
		int			len = m->cols[i].len;

		if (nulls[i])
			entry[m->bits_at + i / BITS_PER_BYTE] |= 1 << (i % BITS_PER_BYTE);
		if (len < 0)
			continue;
		if (nulls[i])
			memset(fixed, 0, len);
		else if (m->cols[i].byval)
		{
			Datum		aligned = 0;

			store_att_byval(&aligned, values[i], len);
			memcpy(fixed, &aligned, len);
		}
		else
			memcpy(fixed, DatumGetPointer(values[i]), len);
		fixed += len;
	}
	return !m->limited || (hash_get_num_entries(m->rows) <= kyber_delta_members && m->var_bytes <= (Size) kyber_delta_members * ROW_VAR_BYTES);
}

/* The row is no more: a map that is to be merged into another says so of it (kyber_rows_merge). */
void
kyber_rows_put_gone(KyberRows *m, const KyberRowHash *row)
{
	char	   *entry = enter(m, row, NULL);

	entry[m->bits_at + m->ncols / BITS_PER_BYTE] |= 1 << (m->ncols % BITS_PER_BYTE);
}

/* What an entry holds: its values, each that is passed by reference in the current memory, aligned as its type's code reads it, or, unless it is to be a copy, one of no fixed length where the entry has it. */
static void
entry_values(KyberRows *m, const char *entry, Datum *values, bool *nulls, bool copy)
{
	const char *fixed = entry + m->fixed_at;
	char	   *var = NULL;
	Size		at = 0;
	int			i;

	if (m->var)
		memcpy(&var, VAR_AT(entry), sizeof(var));
	for (i = 0; i < m->ncols; i++)
	{
		int			len = m->cols[i].len;

		nulls[i] = has_bit(m, entry, i);
		values[i] = (Datum) 0;
		if (len < 0)
		{
			if (nulls[i])
				continue;
			at = INTALIGN(at);
			values[i] = copy ? datumCopy(PointerGetDatum(var + at), false, -1) : PointerGetDatum(var + at);
			at += VARSIZE_ANY(var + at);
			continue;
		}
		if (!nulls[i] && m->cols[i].byval)
		{
			Datum		aligned = 0;

			memcpy(&aligned, fixed, len);
			values[i] = fetch_att(&aligned, true, len);
		}
		else if (!nulls[i])
		{
			char	   *aligned = palloc(len);

			memcpy(aligned, fixed, len);
			values[i] = PointerGetDatum(aligned);
		}
		fixed += len;
	}
}

/* What the map says of a row: its values, in the current memory, that it is gone, or nothing. */
KyberRowState
kyber_rows_get(KyberRows *m, const KyberRowHash *row, Datum *values, bool *nulls)
{
	char	   *entry = m != NULL ? hash_search(m->rows, row, HASH_FIND, NULL) : NULL;

	if (entry == NULL)
		return KYBER_ROW_UNREAD;
	if (has_bit(m, entry, m->ncols))
		return KYBER_ROW_GONE;
	entry_values(m, entry, values, nulls, true);
	return KYBER_ROW_HELD;
}

/* Every row of `from` is as it says there from here on; false when the map is full. */
bool
kyber_rows_merge(KyberRows *m, KyberRows *from)
{
	Datum	   *values = palloc(sizeof(Datum) * Max(m->ncols, 1));
	bool	   *nulls = palloc(sizeof(bool) * Max(m->ncols, 1));
	MemoryContext row_cxt = AllocSetContextCreate(CurrentMemoryContext, "kyber merged row", ALLOCSET_SMALL_SIZES);
	MemoryContext old = MemoryContextSwitchTo(row_cxt);
	HASH_SEQ_STATUS seq;
	char	   *entry;
	bool		room = true;
	uint32		n = 0;

	Assert(m->ncols == from->ncols);
	hash_seq_init(&seq, from->rows);
	while (room && (entry = hash_seq_search(&seq)) != NULL)
	{
		const KyberRowHash *row = (const KyberRowHash *) entry;

		if (has_bit(from, entry, from->ncols))
		{
			char	   *held = hash_search(m->rows, row, HASH_FIND, NULL);

			if (held != NULL)
			{
				free_var(m, held);
				(void) hash_search(m->rows, row, HASH_REMOVE, NULL);
			}
			continue;
		}
		entry_values(from, entry, values, nulls, false);
		room = kyber_rows_put(m, row, values, nulls);
		if (++n % 64 == 0)
			MemoryContextReset(row_cxt);
	}
	if (!room)
		hash_seq_term(&seq);
	MemoryContextSwitchTo(old);
	MemoryContextDelete(row_cxt);
	pfree(values);
	pfree(nulls);
	return room;
}

/* Hands each value that is a pointer into TOAST, of a row that is not gone, to `fetch`, and keeps what it answers in its place: the value, or the pointer again. */
void
kyber_rows_fetch(KyberRows *m, Datum (*fetch) (Datum pointer, void *context), void *context)
{
	Datum	   *values = palloc(sizeof(Datum) * Max(m->ncols, 1));
	bool	   *nulls = palloc(sizeof(bool) * Max(m->ncols, 1));
	HASH_SEQ_STATUS seq;
	char	   *entry;

	if (!m->var)
		return;
	hash_seq_init(&seq, m->rows);
	while ((entry = hash_seq_search(&seq)) != NULL)
	{
		bool		fetched = false;
		int			i;

		if (has_bit(m, entry, m->ncols))
			continue;
		entry_values(m, entry, values, nulls, true);
		for (i = 0; i < m->ncols; i++)
			if (m->cols[i].len < 0 && !nulls[i] && VARATT_IS_EXTERNAL_ONDISK(DatumGetPointer(values[i])))
			{
				values[i] = fetch(values[i], context);
				fetched = true;
			}
		if (fetched)
		{
			/* The entry is there, so putting it again adds none and moves nothing the scan is at. */
			KyberRowHash row = *(const KyberRowHash *) entry;

			(void) kyber_rows_put(m, &row, values, nulls);
		}
	}
}
