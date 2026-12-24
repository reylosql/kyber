/*
 * Which kind of the queries waiting for a turn a batch begins with, for worker.c's run_batch: on its own so that test/turns.c, which `make check-turns` runs, holds the rule the worker compiles to every order of batches a few queries can make.
 */
#ifndef KYBER_TURNS_H
#define KYBER_TURNS_H

/* The kinds of a query waiting for a turn, in the order a batch takes them behind the kind that leads it. A query is of one kind at a time. */
typedef enum TurnKind
{
	TURN_BACK,					/* its last run came to nothing, and leading, with what it held locked before the snapshot, can change that */
	TURN_CHEAP,
	TURN_FIRST,					/* it has not run yet, so of no known cost */
	TURN_EXPENSIVE,
	TURN_KINDS
} TurnKind;

/*
 * The kind that leads a batch: of those with a query that has waited long enough to (`waited`), the one that has gone longest without a turn, the first of them where two have gone as long; TURN_KINDS where none has one. `there` says which kinds have a query at all, and `came_up` is the last batch each kind led, or had a query run in.
 *
 * A batch can end after any of its runs, so only what it begins with is sure of a turn. This gives each kind that waits a batch in as many as there are kinds, whatever the others do. Within a kind the query that has waited longest is first, and one that has had its turn goes behind the others (go_behind), so every query that waits comes to the front of its kind.
 *
 * What a first run waits for is the queries known to be quick. With none there it leads as soon as its kind's turn comes: held to its wait then too, it waited while an expensive query that had just run had the next turn as well.
 */
static inline TurnKind
turn_leads(const bool *there, const bool *waited, const uint64 *came_up)
{
	TurnKind	leads = TURN_KINDS;
	int			kind;

	for (kind = 0; kind < TURN_KINDS; kind++)
	{
		bool		may = waited[kind] || (kind == TURN_FIRST && there[TURN_FIRST] && !there[TURN_CHEAP]);

		if (may && (leads == TURN_KINDS || came_up[kind] < came_up[leads]))
			leads = (TurnKind) kind;
	}
	return leads;
}

#endif
