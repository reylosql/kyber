/*
 * The rule for which maps a probe's turn fills (src/noted.h, the one the worker compiles), held to what a map is for, for every set of maps a query can hold. No server:
 *
 *   make -C extension check-noted PG_CONFIG=<pg_config>
 *
 * Each of a query's tables has no map, a map of part of it or a map of all of it. The rule is given no more than that, so one answer for a set of maps is its answer whichever tables changed, and the sets are all there is to enumerate.
 */
#include "kyber.h"
#include "noted.h"

#include <stdio.h>

/* Postgres's headers name its own, in a library this does not link. */
#undef printf

typedef enum MapState
{
	ABSENT,
	PARTIAL,
	WHOLE
} MapState;

/* What a probe's turn fills, by target, for the maps of `n` tables, after a change to the tables in `changed`. */
typedef uint8 (*Rule) (const MapState *maps, int n, uint8 changed);

/* The worker's own function. `left` are the maps let go of after they were said to hold their tables whole, of which that is still said (maps_drop). */
static uint8
due(const MapState *maps, int n, uint8 left)
{
	static char map;			/* it looks only at whether one is there */
	KyberMembers *held[NOTE_TARGETS] = {NULL};
	uint8		whole = left;
	int			t;

	for (t = 0; t < n; t++)
	{
		if (maps[t] != ABSENT)
			held[t] = (KyberMembers *) &map;
		if (maps[t] == WHOLE)
			whole |= 1 << t;
	}
	return notes_due(held[0], held + 1, n - 1, whole);
}

static uint8
the_workers(const MapState *maps, int n, uint8 changed)
{
	return due(maps, n, 0);
}

/* Two rules that look at which tables changed, and miss changes: `lost` has to find that they do. The first was the worker's until 8dbfb181. */
static uint8
where_another_changed(const MapState *maps, int n, uint8 changed)
{
	uint8		asked = due(maps, n, 0);
	int			t;

	for (t = 0; t < n; t++)
		if ((changed & ~(1 << t)) == 0)
			asked &= ~(1 << t);
	return asked;
}

static uint8
where_it_changed(const MapState *maps, int n, uint8 changed)
{
	return due(maps, n, 0) & changed;
}

/* The changes a history holds. One that follows a run and one that follows a probe are all there are: a rule keeps nothing from one turn to the next. */
#define CHANGES 2

/*
 * The table whose change is lost in some history of changes, which is left in `history`, the tables of each; -1 for none.
 *
 * Each table is read as an EXISTS, a max through an index or a LIMIT 1 reads it, as far as the first row still there. A change takes that row, and the probe reads on to the next. It reads on in the tables that did not change too, as where a changed row's value is what they are looked up by. So at the change numbered `at` each table's scan stands on its row of that number, the run having read row 0, and that row goes. `rows` are those each map of part of its table holds. A change is lost where such a map does not hold the row: it is taken as one the query never read, and nothing is probed.
 */
static int
lost(Rule rule, const MapState *maps, int n, int at, const uint8 *rows, uint8 *history)
{
	int			changed;

	if (at == CHANGES)
		return -1;
	for (changed = 1; changed < 1 << n; changed++)
	{
		uint8		then[NOTE_TARGETS];
		uint8		asked;
		bool		runs = false;
		int			gone = -1;
		int			t;

		history[at] = changed;
		for (t = 0; t < n; t++)
			if (changed & (1 << t))
			{
				if (maps[t] == ABSENT)
					runs = true;
				else if (maps[t] == PARTIAL && !(rows[t] & (1 << at)))
					gone = t;
			}
		/* With no map to say what its old row was, the query runs, which makes its maps again: a history of its own. */
		if (runs)
			continue;
		if (gone >= 0)
			return gone;
		asked = rule(maps, n, changed);
		for (t = 0; t < n; t++)
			then[t] = rows[t] | (asked & (1 << t) ? 1 << (at + 1) : 0);
		gone = lost(rule, maps, n, at + 1, then, history);
		if (gone >= 0)
			return gone;
	}
	return -1;
}

/* A failure: the set of maps, and for a change lost, the history that loses it. */
static void
say(const char *what, const MapState *maps, int n, const uint8 *history, int table)
{
	static const char *const states[] = {"none", "part", "whole"};
	int			t,
				at;

	printf("%s: maps", what);
	for (t = 0; t < n; t++)
		printf(" %s", states[maps[t]]);
	if (history != NULL)
	{
		printf("; tables changed");
		for (at = 0; at < CHANGES; at++)
		{
			printf("%s", at > 0 ? ", then" : "");
			for (t = 0; t < n; t++)
				if (history[at] & (1 << t))
					printf(" %d", t);
		}
		printf("; the last change to table %d is lost", table);
	}
	printf("\n");
}

int
main(void)
{
	static const struct
	{
		const char *what;
		Rule		rule;
	}			broken[] = {
		{"only where another table changed, the rule before 8dbfb181", where_another_changed},
		{"only where its own table changed", where_it_changed},
	};
	uint8		run[NOTE_TARGETS];	/* a run leaves each map the row its scan came to, row 0 */
	int			caught[lengthof(broken)] = {0};
	int			sets = 0;
	int			failures = 0;
	int			n,
				i;

	memset(run, 1, sizeof(run));
	for (n = 1; n <= NOTE_TARGETS; n++)
	{
		MapState	maps[NOTE_TARGETS] = {ABSENT};
		bool		more = true;

		while (more)
		{
			uint8		history[CHANGES];
			uint8		asked = due(maps, n, 0);
			uint8		absent = 0;
			uint8		add = 0;	/* the maps a probe has rows to add to */
			uint8		left;
			int			t;

			sets++;
			for (t = 0; t < n; t++)
			{
				if (maps[t] == ABSENT)
					absent |= 1 << t;
				if (maps[t] == PARTIAL)
					add |= 1 << t;
			}
			t = lost(the_workers, maps, n, 0, run, history);
			if (t >= 0)
			{
				say("a change is lost", maps, n, history, t);
				failures++;
			}
			/* Nothing more than that takes: a map noted for nothing costs every row read. */
			if (asked & ~add)
			{
				say("a map with no row to add is filled", maps, n, NULL, 0);
				failures++;
			}
			for (left = absent; left != 0; left = (left - 1) & absent)
				if (due(maps, n, left) != asked)
				{
					say("what was said of a map let go of changes the answer", maps, n, NULL, 0);
					failures++;
				}
			for (i = 0; i < lengthof(broken); i++)
			{
				t = lost(broken[i].rule, maps, n, 0, run, history);
				if (t >= 0)
					caught[i]++;
			}
			/* The next set: the first table whose state is not the last one takes its next, and those before it start again. */
			for (t = 0; t < n && maps[t] == WHOLE; t++)
				maps[t] = ABSENT;
			more = t < n;
			if (more)
				maps[t]++;
		}
	}
	/* The check itself is checked: one that finds nothing wrong with these would find nothing wrong with the worker's. */
	for (i = 0; i < lengthof(broken); i++)
	{
		printf("a map filled %s: a change is lost for %d of %d sets\n", broken[i].what, caught[i], sets);
		if (caught[i] == 0)
			failures++;
	}
	printf("the worker's rule: %d sets of maps over up to %d tables, %d failures\n", sets, NOTE_TARGETS, failures);
	return failures > 0 ? 1 : 0;
}
