/*
 * The rule for which kind of waiting query a batch begins with (src/turns.h, the one the worker compiles), held to what it is for: every query that waits gets a turn, whatever the others do. No server:
 *
 *   make -C extension check-turns PG_CONFIG=<pg_config>
 *
 * One query waits, and the others do whatever keeps it waiting longest: come, go, run, come to nothing, be passed over, turn cheap or expensive, and end each batch after any of its runs. A few of them stand for any number, since all the rule sees of a query is its kind, whether it has waited, and who is ahead of it.
 */
#include "postgres.h"

#include "turns.h"

#include <stdio.h>

/* Postgres's headers name its own, in a library this does not link. */
#undef printf

#define OTHERS 3

/* What a rule is made of: the kind that leads, and what the worker counts as a turn (run_batch). */
typedef struct Rule
{
	const char *what;
	TurnKind	(*leads) (const bool *there, const bool *waited, const uint64 *came_up);
	bool		keeps_place;	/* a query put back keeps the place it had */
	bool		counts_runs;	/* a kind's turn is counted only where one of it runs, not where it leads and none does */
	bool		counts_passed;	/* it is counted where one is passed over too, though the kind does not lead */
} Rule;

/* The one that waits, between two batches: its kind, how many are ahead of it, and when each kind last had a turn, from 0 for the longest ago, alike for those that had it at once. The others' kinds are no part of it, nor how many are behind: both can change before the next batch. */
#define ORDERS 256				/* TURN_KINDS ^ TURN_KINDS */

typedef struct Wait
{
	int			mine;
	int			ahead;
	int			order;
} Wait;

/* How a batch can leave that query with no turn: as many ahead of it, and a bit for each kind that had one. */
typedef struct Ends
{
	bool		can[OTHERS + 1][1 << TURN_KINDS];
} Ends;

/* One batch, as run_batch lists it. Of the others, by their places, `ahead` are ahead of the one that waits, which is numbered OTHERS. */
typedef struct Batch
{
	const Rule *rule;
	bool		is_new;			/* the one that waits is a first run that has not waited, and none of the others is known to be quick */
	int			ahead;
	int			nothers;
	int			kinds[OTHERS + 1];
	bool		waited[OTHERS + 1]; /* long enough for its kind to lead: only a first run or an expensive query ever has not */
	int			leads;
	int			listed[OTHERS + 1];
	int			nlisted;
} Batch;

static void
list_kind(Batch *b, int kind, int but)
{
	int			i;

	for (i = 0; i <= b->nothers; i++)
	{
		int			who = i < b->ahead ? i : i == b->ahead ? OTHERS : i - 1;

		if (b->kinds[who] == kind && who != but)
			b->listed[b->nlisted++] = who;
	}
}

static void
list_batch(Batch *b, const uint64 *came_up)
{
	bool		there[TURN_KINDS] = {false};
	bool		waited[TURN_KINDS] = {false};
	int			lead = -1;
	int			kind,
				i;

	for (i = 0; i <= OTHERS; i++)
		if (i < b->nothers || i == OTHERS)
		{
			there[b->kinds[i]] = true;
			waited[b->kinds[i]] |= b->waited[i];
		}
	b->leads = b->rule->leads(there, waited, came_up);
	b->nlisted = 0;
	list_kind(b, b->leads, -1);
	if (b->leads == TURN_EXPENSIVE)
	{
		for (i = 0; !b->waited[b->listed[i]]; i++)
			;
		lead = b->listed[0] = b->listed[i];
		b->nlisted = 1;
	}
	for (kind = 0; kind < TURN_KINDS; kind++)
		if (kind != b->leads || lead >= 0)
			list_kind(b, kind, lead);
}

/* Every way the batch can go on from the query listed `at`, up to the turn of the one that waits, which is always listed. */
static void
go_on(const Batch *b, int at, bool ran, int ahead, int had, Ends *ends)
{
	int			who = b->listed[at];
	int			its = 1 << b->kinds[who];
	bool		was_ahead = who < b->ahead;

	/* It can end once one has run. Then others can join its end out of their turns, and go behind. */
	if (ran)
	{
		int			left;

		for (left = 0; left <= ahead; left++)
			ends->can[left][had] = true;
	}
	if (who == OTHERS)
		return;
	go_on(b, at + 1, true, ahead - (was_ahead && !b->rule->keeps_place), had | its, ends);
	/* Passed over, for what it still waits for: it keeps its place, unless it led alone. */
	go_on(b, at + 1, ran, ahead - (was_ahead && at == 0 && b->leads == TURN_EXPENSIVE), b->rule->counts_passed ? had | its : had, ends);
}

/* Takes the others numbered `from` and up through every kind they can be, and lists the batch of each. */
static void
every_batch(Batch *b, int from, const uint64 *came_up, Ends *ends)
{
	int			kind;

	if (from == b->nothers)
	{
		list_batch(b, came_up);
		go_on(b, 0, false, b->ahead, b->rule->counts_runs ? 0 : 1 << b->leads, ends);
		return;
	}
	for (kind = 0; kind < TURN_KINDS; kind++)
	{
		if (b->is_new && kind == TURN_CHEAP)
			continue;
		b->kinds[from] = kind;
		b->waited[from] = true;
		every_batch(b, from + 1, came_up, ends);
		b->waited[from] = false;
		if (kind == TURN_FIRST || kind == TURN_EXPENSIVE)
			every_batch(b, from + 1, came_up, ends);
	}
}

static void
came_up_of(int order, uint64 *came_up)
{
	int			kind;

	for (kind = 0; kind < TURN_KINDS; kind++, order /= TURN_KINDS)
		came_up[kind] = order % TURN_KINDS;
}

/* The order in which the kinds last had a turn, after a batch in which those in `had` did. */
static int
order_after(const uint64 *came_up, int had)
{
	uint64		last[TURN_KINDS];
	int			order = 0;
	int			kind,
				i;

	for (kind = 0; kind < TURN_KINDS; kind++)
		last[kind] = had & (1 << kind) ? TURN_KINDS : came_up[kind];
	for (kind = TURN_KINDS - 1; kind >= 0; kind--)
	{
		bool		before[TURN_KINDS + 1] = {false};
		int			rank = 0;

		for (i = 0; i < TURN_KINDS; i++)
			before[last[i]] = last[i] < last[kind];
		for (i = 0; i <= TURN_KINDS; i++)
			rank += before[i];
		order = order * TURN_KINDS + rank;
	}
	return order;
}

/* The most batches a query waits for its turn under a rule once it has waited long enough to lead, or, where it `is_new`, a first run from when it comes; 0 where it can wait for good, as `starved` does. */
static int
longest_wait(const Rule *rule, bool is_new, Wait *starved)
{
	static Ends ends[TURN_KINDS][OTHERS + 1][ORDERS];
	static int	within[TURN_KINDS][OTHERS + 1][ORDERS]; /* the batches it can take from each; 0 while that is not known */
	int			batches;
	Wait		w;

#define EACH_WAIT(w) \
	for ((w).mine = is_new ? TURN_FIRST : 0; (w).mine < (is_new ? TURN_FIRST + 1 : TURN_KINDS); (w).mine++) \
		for ((w).ahead = 0; (w).ahead <= OTHERS; (w).ahead++) \
			for ((w).order = 0; (w).order < ORDERS; (w).order++)

	memset(ends, 0, sizeof(ends));
	memset(within, 0, sizeof(within));
	EACH_WAIT(w)
	{
		Batch		b = {rule, is_new, w.ahead};
		uint64		came_up[TURN_KINDS];

		b.kinds[OTHERS] = w.mine;
		b.waited[OTHERS] = !is_new;
		came_up_of(w.order, came_up);
		for (b.nothers = w.ahead; b.nothers <= OTHERS; b.nothers++)
			every_batch(&b, 0, came_up, &ends[w.mine][w.ahead][w.order]);
	}
	for (batches = 1;; batches++)
	{
		bool		all = true;
		bool		more = false;

		EACH_WAIT(w)
		{
			uint64		came_up[TURN_KINDS];
			bool		known = true;
			int			left,
						had;

			if (within[w.mine][w.ahead][w.order] != 0)
				continue;
			came_up_of(w.order, came_up);
			for (left = 0; known && left <= OTHERS; left++)
				for (had = 0; known && had < 1 << TURN_KINDS; had++)
					if (ends[w.mine][w.ahead][w.order].can[left][had])
					{
						int			then = within[w.mine][left][order_after(came_up, had)];

						known = then != 0 && then < batches;
					}
			if (known)
			{
				within[w.mine][w.ahead][w.order] = batches;
				more = true;
			}
			else
			{
				all = false;
				*starved = w;
			}
		}
		if (all)
			return batches;
		if (!more)
			return 0;
	}
}

/* The first kind that waits, whichever led before. */
static TurnKind
first_that_waits(const bool *there, const bool *waited, const uint64 *came_up)
{
	int			kind;

	for (kind = 0; kind < TURN_KINDS && !waited[kind]; kind++)
		;
	return (TurnKind) kind;
}

/* The worker's, but a first run waits as long with no quick query there. */
static TurnKind
waits_for_none(const bool *there, const bool *waited, const uint64 *came_up)
{
	return turn_leads(waited, waited, came_up);
}

int
main(void)
{
	static const char *const kinds[] = {"put back", "cheap", "that has not run", "expensive"};
	static const Rule the_workers = {"the worker's", turn_leads};
	static const Rule broken[] = {
		{"the first kind that waits leads every batch", first_that_waits},
		{"a query put back keeps its place", turn_leads, .keeps_place = true},
		{"a kind leads until one of it runs", turn_leads, .counts_runs = true},
		{"a query passed over counts as its kind's turn", turn_leads, .counts_passed = true},
	};
	Wait		starved;
	int			batches = longest_wait(&the_workers, false, &starved);
	static const Rule waits = {"a first run waits out its time though no quick query is there", waits_for_none};
	int			new_batches = longest_wait(&the_workers, true, &starved);
	int			failures = 0;
	int			i;

	StaticAssertStmt(lengthof(kinds) == TURN_KINDS && ORDERS == TURN_KINDS * TURN_KINDS * TURN_KINDS * TURN_KINDS && TURN_KINDS == 4, "every kind is counted");
	/* The check itself is checked: one that finds nobody waiting under these would find nobody under the worker's. */
	for (i = 0; i <= lengthof(broken); i++)
	{
		bool		is_new = i == lengthof(broken);
		const Rule *rule = is_new ? &waits : &broken[i];
		bool		caught = longest_wait(rule, is_new, &starved) == 0;

		printf("where %s, %s\n", rule->what, caught ? "a query waits for good" : "no query is found to wait for good");
		failures += !caught;
	}
	if (batches > 0)
		printf("the worker's rule: a query with %d others has its turn within %d batches, whatever they do\n", OTHERS, batches);
	else
	{
		longest_wait(&the_workers, false, &starved);
		printf("the worker's rule: a query %s can wait for good behind %d others\n", kinds[starved.mine], starved.ahead);
		failures++;
	}
	if (new_batches > 0)
		printf("a new query with no quick one there has its turn within %d batches, however short its wait so far\n", new_batches);
	else
	{
		printf("a new query with no quick one there can wait for good\n");
		failures++;
	}
	printf("%d failures\n", failures);
	return failures > 0 ? 1 : 0;
}
