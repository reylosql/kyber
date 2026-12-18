/*
 * Which of a live query's maps a probe's turn fills, for worker.c's notes_turn: on its own so that test/noted.c, which `make check-noted` runs, holds the rule the worker compiles to every set of maps a query can hold.
 *
 * The maps say what the log leaves out of a table's old rows (DeltaQuery.members, corr). A map's target is 0 for the driving table, whose rows' groups it says, and s + 1 for secondary s's; a set of them is a bit for each.
 */
#ifndef KYBER_NOTED_H
#define KYBER_NOTED_H

#define NOTE_TARGETS (KYBER_DELTA_MAX_SEC + 1)

StaticAssertDecl(NOTE_TARGETS <= sizeof(uint8) * BITS_PER_BYTE, "a set of maps has a bit for each");

/*
 * A map says of a row it does not hold that the query never read it, so every row a probe reads goes to its table's map, whichever table's change the probe answers: a change brings in other rows of its own table too, where a scan that had stopped at the changed row (an EXISTS at its first match, a max through an index, a LIMIT) reads on to the row after it. Only a map that holds its tables whole has none to add. Which tables changed is no argument, so that the answer cannot come to depend on it.
 */
static inline uint8
notes_due(const KyberMembers *members, KyberMembers *const *corr, int nsec, uint8 whole)
{
	uint8		due = members != NULL ? 1 : 0;
	int			s;

	for (s = 0; s < nsec; s++)
		if (corr[s] != NULL)
			due |= 1 << (s + 1);
	return due & ~whole;
}

#endif
