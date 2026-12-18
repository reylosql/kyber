// Short seeded histories of ordinary SQL: two small tables, live queries whose sub-selects and windows stop part-way through their matches, and transactions that take those matches away in the order a query reads them.
//
// The hazard each looks for: a write that changes which rows a query reads. An EXISTS whose first match goes reads on to the second, and is as true as it was; the write that takes the second is the first to show. A worker that did not learn the query had read on takes that write for one to a row the query never read.
//
// A plan is data, made from its seed alone with no database: the same seed is the same plan, and what a reduction leaves of one is still a plan.
import { randomFrom, unordered } from "../helpers.ts";

export type Value = string | number | null;
export type Query = { shape: string; text: string; params: Value[]; identity: { role?: string; settings?: Record<string, string> } };
/** The match a commit changes, the one its query read first, and the one it reads first from then on. */
export type Takes = { query: number; note: number; next: number | null };
export type Step =
  /** A statement of a transaction, which begins with its first one; `undone` runs it in a savepoint and rolls back to it. */
  | { tx: number; sql: string; undone?: boolean }
  | { tx: number; end: "commit" | "rollback"; takes?: Takes }
  | { watch: number }
  /** A live query closed, and the same one watched again: a first run where the last left off. */
  | { rewatch: number }
  /** Every live query catches up, and must equal its statement run now. */
  | { sync: true };
export type Table = "items" | "notes";
export type Plan = {
  seed: number;
  shape: string;
  schema: string[];
  /** Indexes, replica identities and the like, which a reduction may leave out. */
  extras: string[];
  rows: Record<Table, Value[][]>;
  queries: Query[];
  steps: Step[];
};

/** The role the queries under row-level security run as, which owns nothing. */
export const READER = "kyber_stateful_reader";

export type Shape = {
  name: string;
  /** `owner` takes ($1 an items owner, $2 a floor for v), `group` ($1 a value of g, $2 a floor), `whole` ($1 a value of g) and `floor` ($1 a floor). */
  args: "owner" | "group" | "whole" | "floor";
  text: string;
  /** How the worker answers a write to a match: by a probe, by its group (probed, or folded again into the aggregates the worker keeps), by a run, or, under a LIMIT, by a probe and by a run where that leaves the window short. */
  path: "probe" | "group" | "window" | "run";
  /** Taking its first match away changes its answer; without this, another match leaves the answer as it was. */
  shows?: true;
  /** It reads a group's matches from the greatest, in (v, id) order, not the least. */
  greatest?: true;
  /** How many matches it takes for a first one to go and the next to matter, when not two. */
  matches?: number;
  /** Its queries differ in this alone: a role's own rows, or a setting the statement reads. */
  by?: "reader" | "setting";
  /** A wrong result this shape is known to give, until its fix lands: the tests leave it out, and the hunt draws it. Deleting this puts it in the tests. */
  pending?: string;
};

const match = "n.g = i.g and n.v > $2::int";
const items = (select: string, where = "true", from = "items i") => `select i.id, ${select} from ${from} where i.owner = $1::int and ${where} order by i.id`;
const one = "n.g = $1::int and n.v > $2::int";
const early = "once a probe stops early, a write to the row it stopped at is missed";
export const shapes: readonly Shape[] = [
  { name: "exists", args: "owner", text: items("i.title", `exists (select 1 from notes n where ${match})`), path: "probe" },
  { name: "not exists", args: "owner", text: items("i.title", `not exists (select 1 from notes n where ${match})`), path: "probe" },
  { name: "in", args: "owner", text: items("i.g", "i.g in (select n.g from notes n where n.v > $2::int)"), path: "probe" },
  { name: "not in", args: "owner", text: items("i.g", "i.g not in (select n.g from notes n where n.v > $2::int)"), path: "probe" },
  { name: "any", args: "owner", text: items("i.n", `i.n < any (select n.v from notes n where ${match})`), path: "probe" },
  { name: "all", args: "owner", text: items("i.n", `i.n >= all (select n.v from notes n where ${match})`), path: "probe" },
  { name: "either", args: "owner", text: items("i.title", `(i.n > 50 or exists (select 1 from notes n where ${match}))`), path: "probe" },
  { name: "case", args: "owner", text: items(`case when exists (select 1 from notes n where ${match}) then 'some' else 'none' end as has`), path: "probe" },
  { name: "min", args: "owner", text: items(`(select min(n.v) from notes n where ${match}) as least`), path: "probe" },
  { name: "max", args: "owner", text: items(`(select max(n.v) from notes n where ${match}) as greatest`), path: "probe", greatest: true },
  { name: "limit", args: "owner", text: items(`(select n.v from notes n where ${match} order by n.v, n.id limit 1) as first`), path: "probe" },
  { name: "offset", args: "owner", text: items(`(select n.v from notes n where ${match} order by n.v, n.id limit 1 offset 1) as second`), path: "probe", matches: 3 },
  { name: "last", args: "owner", text: items(`(select n.body from notes n where ${match} order by n.v desc, n.id desc limit 1) as last`), path: "probe", shows: true, greatest: true },
  { name: "count", args: "owner", text: items(`(select count(*)::int from notes n where ${match}) as several`), path: "probe", shows: true },
  { name: "array", args: "owner", text: items(`array(select n.id from notes n where ${match} order by n.id)::text as ids`), path: "probe", shows: true },
  { name: "lateral", args: "owner", text: items("f.id as note, f.body", "true", `items i left join lateral (select n.id, n.body from notes n where ${match} order by n.v, n.id limit 1) f on true`), path: "run", shows: true },
  { name: "join", args: "owner", text: `select i.id, n.id as note, n.v from items i join notes n on ${match} where i.owner = $1::int order by i.id, n.id`, path: "probe", shows: true },
  { name: "left join", args: "owner", text: `select i.id, n.id as note, n.body from items i left join notes n on ${match} where i.owner = $1::int order by i.id, n.id nulls first`, path: "probe", shows: true },
  { name: "joined groups", args: "owner", text: `select i.g, min(n.v) as least, count(*)::int as several from items i join notes n on ${match} where i.owner = $1::int group by i.g order by i.g`, path: "group", shows: true },
  { name: "union", args: "owner", text: "select i.g from items i where i.owner = $1::int union select n.g from notes n where n.v > $2::int order by g", path: "probe" },
  { name: "one", args: "group", text: `select n.id, n.body from notes n where ${one} order by n.v, n.id limit 1`, path: "window", shows: true },
  { name: "top", args: "group", text: `select n.id, n.v, n.body from notes n where ${one} order by n.v desc, n.id desc limit 3`, path: "probe", shows: true, greatest: true },
  { name: "some", args: "group", text: `select exists (select 1 from notes n where ${one}) as some`, path: "run" },
  // With no floor, as the planner sees it, a group is worth stopping early in. An aggregate alone is then probed, and stops; the two together, each a scan of its own, always run.
  { name: "extremes", args: "whole", text: "select min(n.v) as least, max(n.v) as greatest from notes n where n.g = $1::int", path: "run", shows: true, matches: 5 },
  { name: "min of one", args: "whole", text: "select min(n.v) as least from notes n where n.g = $1::int", path: "group", pending: early },
  { name: "max of one", args: "whole", text: "select max(n.v) as greatest from notes n where n.g = $1::int", path: "group", greatest: true, pending: early },
  { name: "distinct of one", args: "whole", text: "select distinct n.g from notes n where n.g = $1::int", path: "group", pending: early },
  { name: "distinct on one", args: "group", text: `select distinct on (n.g) n.g, n.id, n.v from notes n where ${one} order by n.g, n.v, n.id`, path: "probe", shows: true, pending: early },
  { name: "distinct on one, exists", args: "group", text: `select distinct on (n.g) n.g, n.id, n.v from notes n where ${one} and exists (select 1 from items i where i.g = n.g) order by n.g, n.v, n.id`, path: "probe", shows: true, pending: early },
  { name: "ranked in one", args: "group", text: `select s.id, s.g from (select n.id, n.g, row_number() over (partition by n.g order by n.v, n.id) as place from notes n where ${one}) s where s.place <= 2`, path: "probe", shows: true, matches: 5, pending: early },
  // Subscriptions alike but for where each starts, which one write reaches together.
  { name: "above", args: "floor", text: "select n.id, n.v, n.body from notes n where n.v > $1::int order by n.v desc, n.id desc limit 4", path: "window", shows: true, greatest: true, },
  { name: "groups", args: "floor", text: "select n.g, min(n.v) as least, max(n.v) as greatest from notes n where n.v > $1::int group by n.g order by n.g", path: "group" },
  { name: "having", args: "floor", text: "select n.g from notes n group by n.g having max(n.v) > $1::int order by n.g", path: "group", greatest: true },
  { name: "distinct", args: "floor", text: "select distinct n.g from notes n where n.v > $1::int order by n.g", path: "group" },
  { name: "distinct on", args: "floor", text: "select distinct on (n.g) n.g, n.id, n.body from notes n where n.v > $1::int order by n.g, n.v, n.id", path: "run", shows: true },
  { name: "ranked", args: "floor", text: "select s.g, s.id, s.body from (select n.g, n.id, n.body, row_number() over (partition by n.g order by n.v, n.id) as place from notes n where n.v > $1::int) s where s.place = 1 order by s.g", path: "probe", shows: true },
  // Row-level security reads items for notes: each owner sees its own items, and the notes of any group it has an item in.
  { name: "policy", args: "floor", text: "select n.id, n.body from notes n where n.v > $1::int order by n.id", path: "probe", shows: true, by: "reader" },
  { name: "policy exists", args: "floor", text: "select i.id, i.title from items i where exists (select 1 from notes n where n.g = i.g and n.v > $1::int) order by i.id", path: "run", by: "reader" },
  { name: "setting", args: "owner", text: items("i.title", "exists (select 1 from notes n where n.g = i.g and n.v > greatest($2::int, current_setting('app.floor')::int))"), path: "probe", by: "setting" },
];
export const shapeOf = (name: string): Shape => shapes.find((s) => s.name === name)!;
/** The shapes of a sub-select that stops at its first match, which the tests give the most seeds. */
export const fast = ["exists", "not exists", "in", "min", "max", "limit"];
/** The shapes with no wrong result known. */
export const settled = shapes.filter((s) => !s.pending);

const GROUPS = 6;
const OWNERS = 3;
const FLOORS = [0, 10, 25, 35, 45, 55];
/** The group of the first chain of matches, which no other write touches, and the least v of them, above every floor. */
const CHAIN = GROUPS;
const ABOVE = 56;
/** Reading an index in order is what leaves the rest of a query's matches unread; the planner reads tables this small whole unless told not to. */
const INDEXED = { enable_seqscan: "off", enable_bitmapscan: "off", enable_hashjoin: "off", enable_mergejoin: "off", enable_hashagg: "off", enable_material: "off" };

type Item = { owner: number; g: number; n: number | null; title: string };
type Note = { g: number | null; v: number; body: string };
type Tables = { items: Map<number, Item>; notes: Map<number, Note> };
type Change = { table: "items"; id: number; row: Item | undefined } | { table: "notes"; id: number; row: Note | undefined };
type Write = { sql: string; changes: Change[] };
type Transaction = { id: number; undo: Change[] };
/** What a query's matches are: those of one group, or of any group its owner has an item in, over a floor. */
type Focus = { owner?: number; g?: number; floor: number; of: Shape };

/** The history a seed makes. Seeds take the shapes in turn, so that as many seeds as there are shapes cover every one. */
export const makePlan = (seed: number, from: readonly Shape[] = settled): Plan => {
  // Seeds one apart would draw alike at first.
  const rand = randomFrom(Math.imul(seed + 1, 0x9e3779b1));
  for (let i = 0; i < 4; i++) rand(2);
  const chance = (percent: number) => rand(100) < percent;
  const pick = <T>(xs: readonly T[]): T => xs[rand(xs.length)]!;
  const shape = from[((seed % from.length) + from.length) % from.length]!;

  // Queries of the history's shape, alike but for their parameters, or for whom they run as: the worker runs and probes those together.
  const queries: Query[] = [];
  const focuses: Focus[] = [];
  const planner: Record<string, string> = pick([INDEXED, INDEXED, { ...INDEXED, plan_cache_mode: "force_generic_plan" }, { enable_seqscan: "off", enable_bitmapscan: "off" }]);
  const add = (s: Shape, count: number, group: number) => {
    const start = rand(OWNERS);
    const floor = pick(FLOORS);
    // With no ORDER BY, a result is a multiset.
    const text = s.text.endsWith("order by i.id") && chance(25) ? unordered(s.text) : s.text;
    for (let k = 0; k < count; k++) {
      const owner = s.by === "setting" ? start : (start + k) % OWNERS;
      const g = k ? rand(GROUPS) : group;
      const own = s.args === "whole" ? 0 : s.by === "reader" || k === 0 ? floor : pick(FLOORS);
      const settings = { ...planner, ...(s.by === "reader" && { "app.owner": String(owner) }), ...(s.by === "setting" && { "app.floor": String(own) }) };
      const query: Query = {
        shape: s.name,
        text,
        params: s.args === "owner" ? [owner, s.by === "setting" ? 0 : own] : s.args === "group" ? [g, own] : s.args === "whole" ? [g] : [own],
        identity: { ...(s.by === "reader" && { role: READER }), settings },
      };
      if (queries.some((q) => JSON.stringify(q) === JSON.stringify(query))) continue;
      queries.push(query);
      focuses.push({ ...((s.args === "owner" || s.by === "reader") && { owner }), ...((s.args === "group" || s.args === "whole") && { g }), floor: own, of: s });
    }
  };
  add(shape, shape.by ? 2 + rand(2) : pick([1, 1, 2, 3, 4, 6]), CHAIN);
  if (chance(20)) for (let k = 0; k < 2; k++) add(pick(from), 1, rand(GROUPS));

  // The tables as the last statement left them. A transaction still open has changed them too, and holds the rows it changed: the others leave those alone, so that no statement waits and none fails.
  const tables: Tables = { items: new Map(), notes: new Map() };
  const holders = new Map<string, number>();
  let nextId = 100;
  let nextBody = 1;
  const body = () => `b${nextBody++}`;
  for (let id = 1; id <= 30 + rand(12); id++) tables.items.set(id, { owner: rand(OWNERS), g: rand(GROUPS), n: chance(10) ? null : rand(70), title: `t${id}` });
  for (let id = 1; id <= 24 + rand(12); id++) tables.notes.set(id, { g: rand(GROUPS), v: 1 + rand(ABOVE - 1), body: body() });
  // The first chain: matches of the first query, alike but for their ids where another can stand in for the first unseen, and the item they decide, if it has one.
  if (shape.name !== "union") tables.items.set(90, { owner: focuses[0]!.owner ?? 0, g: CHAIN, n: shape.name === "any" || shape.name === "either" ? 0 : 30, title: "t90" });
  const chain = () => Array.from({ length: shape.matches ?? 2 }, (_, i): Note => ({ g: CHAIN, v: ABOVE + (shape.shows ? i : 0), body: body() }));
  for (const [i, note] of chain().entries()) tables.notes.set(91 + i, note);
  const rows: Plan["rows"] = { items: [...tables.items].map(([id, i]) => [id, i.owner, i.g, i.n, i.title]), notes: [...tables.notes].map(([id, n]) => [id, n.g, n.v, n.body]) };

  // An unlogged table that a sub-select reads, or a join, sends every change to a run.
  const layout = pick(["plain", "plain", "plain", "plain", "full", "partitioned", shape.args === "owner" ? "plain" : "unlogged"]);
  // No autovacuum: its invalidations would cost a query runs at moments of its own.
  const still = "with (autovacuum_enabled = false)";
  const schema = [
    `create table items (id int primary key, owner int not null, g int not null, n int, title text not null) ${still}`,
    `create ${layout === "unlogged" ? "unlogged " : ""}table notes (id int primary key, g int, v int not null, body text not null) ${layout === "partitioned" ? "partition by hash (id)" : still}`,
    ...(layout === "partitioned" ? [0, 1].map((r) => `create table notes_${r} partition of notes for values with (modulus 2, remainder ${r}) ${still}`) : []),
  ];
  if (queries.some((q) => q.identity.role))
    schema.push(
      `grant select on items, notes to ${READER}`,
      "alter table items enable row level security",
      "create policy own on items using (owner = current_setting('app.owner')::int)",
      "alter table notes enable row level security",
      "create policy seen on notes using (exists (select 1 from items i where i.g = notes.g and i.owner = current_setting('app.owner')::int))",
    );
  const extras = ["create index on items (owner, g)", pick(["create index on notes (g, v, id)", "create index on notes (g, v, id)", "create index on notes (g, v)"])];
  if (layout === "full") extras.push("alter table notes replica identity full");
  if (layout === "unlogged") extras.push("select kyber.track('notes')");

  const steps: Step[] = [{ watch: 0 }];
  let pace = "each";
  let transactions = 0;
  let open = 0;
  const begin = (): Transaction => (open++, { id: ++transactions, undo: [] });
  const set = (c: Change) => {
    if (c.row === undefined) tables[c.table].delete(c.id);
    else if (c.table === "items") tables.items.set(c.id, c.row);
    else tables.notes.set(c.id, c.row);
  };
  const run = (t: Transaction, { sql, changes }: Write, undone = false) => {
    steps.push({ tx: t.id, sql, ...(undone && { undone }) });
    if (undone) return;
    for (const c of changes) {
      t.undo.unshift({ table: c.table, id: c.id, row: tables[c.table].get(c.id) } as Change);
      holders.set(`${c.table}:${c.id}`, t.id);
      set(c);
    }
  };
  const end = (t: Transaction, how: "commit" | "rollback" = "commit", takes?: Takes) => {
    open--;
    if (how === "rollback") t.undo.forEach(set);
    for (const [row, holder] of holders) if (holder === t.id) holders.delete(row);
    steps.push({ tx: t.id, end: how, ...(takes && { takes }) });
    if (pace === "each" || (pace === "some" && chance(40))) steps.push({ sync: true });
  };

  // Statements. Each names its rows by id, or every row of a group while no other transaction is open.
  const free = (table: Table, t: Transaction) => [...tables[table].keys()].filter((id) => [undefined, t.id].includes(holders.get(`${table}:${id}`)));
  const text = (v: Value) => (typeof v === "string" ? `'${v}'` : v === null ? "null" : String(v));
  const assign = (to: object) => Object.entries(to).map(([c, v]) => `${c} = ${text(v as Value)}`).join(", ");
  const insert = (...notes: Note[]): Write => {
    const changes: (Change & { table: "notes" })[] = [];
    for (const row of notes) {
      // Now and then an id that was there and went: another row, under a key the query knew.
      const old = 1 + rand(40);
      const reuse = chance(25) && !tables.notes.has(old) && !holders.has(`notes:${old}`) && !changes.some((c) => c.id === old);
      changes.push({ table: "notes", id: reuse ? old : nextId++, row });
    }
    return { sql: `insert into notes (id, g, v, body) values ${changes.map(({ id, row }) => `(${[id, row!.g, row!.v, row!.body].map(text).join(", ")})`).join(", ")}`, changes };
  };
  const remove = (...ids: number[]): Write => ({ sql: `delete from notes where ${ids.length === 1 ? `id = ${ids[0]}` : `id in (${ids.join(", ")})`}`, changes: ids.map((id) => ({ table: "notes", id, row: undefined })) });
  const update = (id: number, to: Partial<Note>): Write => ({ sql: `update notes set ${assign(to)} where id = ${id}`, changes: [{ table: "notes", id, row: { ...tables.notes.get(id)!, ...to } }] });
  /** A match of no query any more: gone, or under this one's floor. */
  const drop = (id: number, f: Focus): Write => (f.floor > 0 && chance(35) ? update(id, { v: rand(f.floor + 1) }) : remove(id));
  /** A match taken away from a query: dropped, or in another group, where another query may have it. */
  const take = (id: number, f: Focus): Write => (chance(25) ? update(id, { g: chance(10) ? null : ((tables.notes.get(id)!.g ?? 0) + 1 + rand(GROUPS - 1)) % GROUPS }) : drop(id, f));
  /** One no longer first: taken away, past the others, or under another key. */
  const displace = (id: number, f: Focus): Write => {
    if (chance(70)) return take(id, f);
    if (chance(50)) return update(id, { v: f.of.greatest ? f.floor + 1 : 61 + rand(20) });
    const to = nextId++;
    return { sql: `update notes set id = ${to} where id = ${id}`, changes: [{ table: "notes", id, row: undefined }, { table: "notes", id: to, row: tables.notes.get(id) }] };
  };
  const alter = (id: number, f: Focus): Write => (chance(60) ? displace(id, f) : chance(50) ? update(id, { body: body() }) : update(id, { v: 1 + rand(60) }));
  const anything = (t: Transaction): Write => {
    const notes = free("notes", t);
    const kind = rand(10);
    if (kind < 2 || !notes.length) return insert({ g: chance(5) ? null : rand(GROUPS), v: 1 + rand(60), body: body() });
    if (kind < 5) return alter(pick(notes), pick(focuses));
    if (kind < 6 && open === 1) {
      const g = rand(GROUPS);
      return { sql: `update notes set v = v + 1 where g = ${g}`, changes: [...tables.notes].filter(([, n]) => n.g === g).map(([id, n]) => ({ table: "notes", id, row: { ...n, v: n.v + 1 } })) };
    }
    const items = free("items", t);
    if (kind < 7 || !items.length) {
      const [id, row] = [nextId++, { owner: rand(OWNERS), g: rand(GROUPS), n: rand(70), title: body() }];
      return { sql: `insert into items (id, owner, g, n, title) values (${[id, row.owner, row.g, row.n, row.title].map(text).join(", ")})`, changes: [{ table: "items", id, row }] };
    }
    const id = pick(items);
    if (kind < 8) return { sql: `delete from items where id = ${id}`, changes: [{ table: "items", id, row: undefined }] };
    const to = pick<Partial<Item>>([{ g: rand(GROUPS) }, { owner: rand(OWNERS) }, { title: body() }, { n: rand(70) }]);
    return { sql: `update items set ${assign(to)} where id = ${id}`, changes: [{ table: "items", id, row: { ...tables.items.get(id)!, ...to } }] };
  };
  const other = () => {
    const t = begin();
    for (let k = 1 + rand(3); k > 0; k--) run(t, anything(t), chance(10));
    end(t, chance(12) ? "rollback" : "commit");
  };

  /** A group's matches that no open transaction holds, in the order a query reads them. */
  const matches = (g: number, f: Focus): number[] => {
    const ids = [...tables.notes].filter(([id, n]) => n.g === g && n.v > f.floor && !holders.has(`notes:${id}`)).sort(([a, x], [b, y]) => x.v - y.v || a - b).map(([id]) => id);
    return f.of.greatest ? ids.reverse() : ids;
  };
  /** A commit that changes the match a query reads first, after what else its transaction writes. */
  const succeed = (query: number, g: number, how: (id: number, f: Focus) => Write, t = begin()) => {
    const f = focuses[query]!;
    const note = matches(g, f)[0]!;
    run(t, how(note, f));
    const next = [...tables.notes].filter(([, n]) => n.g === g && n.v > f.floor).sort(([a, x], [b, y]) => x.v - y.v || a - b).map(([id]) => id).at(f.of.greatest ? -1 : 0) ?? null;
    end(t, "commit", { query, note, next });
  };

  // While one query is live, so that what the worker counts is its own, and before three measured probes let what they cost send changes to runs: a write for the worker to learn the rows from, then the chain, one match at a time until none is left. And once more, since a stray invalidation can send one of those to a run. The first time, each is deleted: the log then gives its id alone, and only what the worker noted as a probe read the row says which group it was in, where an update's log gives the new row, its group among the rest.
  for (const again of [false, true]) {
    const t = begin();
    const first = matches(CHAIN, focuses[0]!)[0];
    run(t, again ? insert(...chain()) : { sql: `update notes set v = v where id = ${first}`, changes: [] });
    end(t);
    while (matches(CHAIN, focuses[0]!).length) succeed(0, CHAIN, again ? drop : (id) => remove(id));
  }
  for (let watch = 1; watch < queries.length; watch++) steps.push({ watch });
  pace = pick(["each", "each", "some", "end"]);

  /** A query's first matches go, and the one after them changes, in transactions drawn many ways. */
  const succession = () => {
    const query = rand(queries.length);
    const f = focuses[query]!;
    const owned = [...new Set([...tables.items.values()].filter((i) => f.owner === undefined || i.owner === f.owner).map((i) => i.g))];
    const all = f.g !== undefined ? [f.g] : owned.length ? owned : [rand(GROUPS)];
    // The fewest matches first: an answer that holds while any match is left shows a missed one only once the last has gone.
    const several = all.map((g) => [g, matches(g, f).length] as const).filter(([, n]) => n > 1).sort(([, a], [, b]) => a - b).map(([g]) => g);
    const g = pick(several.length ? several.slice(0, 2) : all);
    if (matches(g, f).length < 2) {
      const t = begin();
      run(t, insert(...Array.from({ length: 2 + rand(3) }, () => ({ g, v: f.floor + 1 + rand(60 - f.floor), body: body() }))));
      end(t);
    }
    if (matches(g, f).length < 6 && chance(45)) {
      // One after another, until none is left.
      while (matches(g, f).length && !chance(8)) {
        succeed(query, g, chance(85) ? take : displace);
        if (chance(15)) other();
      }
      return;
    }
    for (let rounds = 1 + rand(3); rounds > 0; rounds--) {
      const [first, next] = matches(g, f);
      if (first === undefined || next === undefined) return;
      const a = begin();
      switch (rand(8)) {
        case 0:
          // Both at once.
          run(a, displace(first, f));
          if (chance(50)) run(a, anything(a));
          if (tables.notes.has(next)) run(a, alter(next, f));
          end(a);
          break;
        case 1: {
          // The first goes and comes back, by a savepoint or a rollback; then the second changes with the first still there.
          const undone = chance(50);
          run(a, displace(first, f), undone);
          end(a, undone ? "commit" : "rollback");
          const b = begin();
          run(b, alter(next, f));
          end(b);
          break;
        }
        case 2: {
          // Two transactions at once, which commit in either order.
          const b = begin();
          run(a, displace(first, f));
          run(b, alter(next, f));
          for (const t of chance(50) ? [a, b] : [b, a]) end(t, chance(10) ? "rollback" : "commit");
          break;
        }
        case 3:
          // A new first arrives, and goes again.
          run(a, insert({ g, v: f.of.greatest ? 61 + rand(20) : f.floor + 1, body: body() }));
          end(a);
          succeed(query, g, displace);
          succeed(query, g, alter);
          break;
        case 4:
          // The first two go together.
          run(a, remove(first, next));
          end(a);
          if (matches(g, f).length) succeed(query, g, alter);
          break;
        default:
          if (chance(25)) run(a, anything(a), true);
          succeed(query, g, displace, a);
          if (chance(20)) other();
          else if (chance(20)) steps.push({ rewatch: query });
          if (matches(g, f).length) succeed(query, g, alter);
      }
    }
  };
  for (let motifs = 2 + rand(3); motifs > 0; motifs--) {
    // Now and then another transaction is open throughout, and commits after those it began before.
    const long = chance(20) ? begin() : undefined;
    if (long) run(long, anything(long));
    (chance(75) ? succession : other)();
    if (!long) continue;
    if (chance(50)) run(long, anything(long));
    end(long, chance(15) ? "rollback" : "commit");
  }
  steps.push({ sync: true });
  return { seed, shape: shape.name, schema, extras, rows, queries, steps };
};

const literal = (v: Value) => (typeof v === "string" ? `'${v.replaceAll("'", "''")}'` : v === null ? "null" : String(v));
export const insertRows = (plan: Plan): string[] =>
  Object.entries(plan.rows).filter(([, rows]) => rows.length).map(([table, rows]) => `insert into ${table} values ${rows.map((row) => `(${row.map(literal).join(", ")})`).join(", ")}`);

/** A plan as SQL a person can read, and run by hand with a session for each transaction that overlaps another. */
export const planSql = (plan: Plan): string => {
  const lines = [...(plan.queries.some((q) => q.identity.role) ? [`create role ${READER}`] : []), ...plan.schema, ...insertRows(plan), ...plan.extras, "analyze"].map((s) => `${s};`);
  for (const [i, { shape, text, params, identity }] of plan.queries.entries()) {
    const as = [identity.role && `role ${identity.role}`, ...Object.entries(identity.settings ?? {}).map(([k, v]) => `${k} = ${v}`)].filter(Boolean);
    lines.push("", `-- Live query ${i}, ${shape}, with parameters ${JSON.stringify(params)}${as.length ? `, as ${as.join(", ")}` : ""}:`, `--   ${text}`);
  }
  lines.push("");
  const begun = new Set<number>();
  for (const step of plan.steps) {
    if ("watch" in step) lines.push(`-- watch live query ${step.watch}`);
    else if ("rewatch" in step) lines.push(`-- close live query ${step.rewatch}, and watch it again`);
    else if ("sync" in step) lines.push("-- every live query catches up, and equals its statement run now");
    else {
      const sql = "end" in step ? `${step.end};` : step.undone ? `savepoint s; ${step.sql}; rollback to savepoint s;` : `${step.sql};`;
      lines.push(`/* session ${step.tx} */ ${begun.has(step.tx) ? "" : "begin; "}${sql}`);
      begun.add(step.tx);
    }
  }
  return `${lines.join("\n")}\n`;
};
