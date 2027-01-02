// The Related work matrix on /whitepaper: one list for the table the page draws and the Markdown
// /whitepaper.md and /llms-full.txt serve in its place.

export type RwState = 'yes' | 'partial' | 'no' | 'na';
export interface RwCell {
  s: RwState;
  note?: string;
}
export interface RwRow {
  name: string;
  /** Set in code type, as a program name. */
  code?: boolean;
  self?: boolean;
  cells: [RwCell, RwCell, RwCell, RwCell, RwCell];
}

export const RW_COLS = ['In PG', 'Any SQL', 'Row diffs', 'PG RLS', 'Browser'] as const;

// Only a system that picks up changes to a database whoever makes them gets a row, though not every one
// that does has one. Convex is the one exception, as a whole database with live queries built in.
//
// Every row is judged by the same rule, whoever it favors:
//   In PG      the live-query engine runs inside Postgres. Partial: inside one host's Postgres only.
//   Any SQL    general SELECTs. Partial: a subset with joins and aggregates, or SQL through another layer.
//              No: one table, or a language that isn't SQL.
//   Row diffs  a query's changed rows, however limited the query language is. Partial: a table's changes,
//              or diffs for some queries only. No: whole results, or a signal.
//   PG RLS     Postgres policies decide what each subscriber sees.
//   Browser    ships or documents a browser client.
// N/A is only for a Postgres column on a system that isn't Postgres. An exception goes in the note.
export const RW_ROWS: RwRow[] = [
  {
    name: 'Oracle CQN / SQL Server QN',
    cells: [
      { s: 'na', note: 'Built into Oracle and SQL Server, not Postgres' },
      { s: 'partial', note: 'Ordinary SQL with limits; SQL Server refuses subqueries, outer joins, and most aggregates' },
      { s: 'no', note: 'A signal, with changed ROWIDs as an option in Oracle; the app reruns the query' },
      { s: 'na', note: 'Not Postgres; Oracle and SQL Server have row-level security of their own' },
      { s: 'no', note: 'Notifications go to server-side callbacks and listeners' },
    ],
  },
  {
    name: 'Postgres LISTEN / NOTIFY',
    cells: [
      { s: 'yes', note: 'Built into Postgres' },
      { s: 'yes', note: 'The app picks the query to rerun on each signal' },
      { s: 'no', note: 'Sends a text payload under 8,000 bytes, not a query’s rows' },
      { s: 'yes', note: 'Policies apply when the app reruns the query' },
      { s: 'no', note: 'Listening takes a Postgres connection, which a browser can’t open' },
    ],
  },
  {
    name: 'pg_ivm',
    code: true,
    cells: [
      { s: 'yes', note: 'Postgres C extension' },
      { s: 'partial', note: 'Joins, five aggregates, and simple subqueries and CTEs; no windows, HAVING, or LIMIT' },
      { s: 'no', note: 'Updates a table inside the writing transaction; nothing is pushed to clients' },
      { s: 'partial', note: 'Base tables are read as the view’s owner; the view can carry policies for its readers' },
      { s: 'no', note: 'The result is a table to query with SQL; no browser client' },
    ],
  },
  {
    name: 'Materialize / Feldera',
    cells: [
      { s: 'no', note: 'Separate streaming engines, fed from Postgres or other sources' },
      { s: 'yes', note: 'Most SQL, in each engine’s own dialect, kept up to date incrementally' },
      { s: 'yes', note: 'Materialize streams changed rows through SUBSCRIBE, Feldera over HTTP or a connector' },
      { s: 'no', note: 'Neither applies Postgres policies to the rows it streams' },
      { s: 'no', note: 'Neither publishes a browser client' },
    ],
  },
  {
    name: 'Readyset',
    cells: [
      { s: 'no', note: 'Caching proxy in front of Postgres' },
      { s: 'partial', note: 'Caches a subset of SQL and passes other queries through to Postgres' },
      { s: 'no', note: 'Answers from its cache when the app asks; nothing is pushed' },
      { s: 'partial', note: 'Works with simple policies in its timed caches; its WAL-fed caches refuse RLS tables' },
      { s: 'no', note: 'Apps connect to it as they would to Postgres; no browser client' },
    ],
  },
  {
    name: 'Convex',
    cells: [
      { s: 'na', note: 'Own database and TypeScript runtime, not Postgres' },
      { s: 'no', note: 'Queries are TypeScript functions, not SQL' },
      { s: 'no', note: 'Re-sends the full query result, compressed, on each update' },
      { s: 'na', note: 'Not Postgres; access checks are written in TypeScript functions' },
      { s: 'yes', note: 'Browser client over WebSocket, with optimistic updates' },
    ],
  },
  {
    name: 'Supabase Postgres Changes',
    cells: [
      { s: 'no', note: 'Separate Elixir service that polls Postgres and runs its filters and RLS checks there' },
      { s: 'no', note: 'Subscribes to tables with column filters, not to queries' },
      { s: 'partial', note: 'Sends changes to a table’s rows; a row that stops matching the filter sends nothing' },
      { s: 'yes', note: 'Policies are checked for inserts and updates; deletes skip them and send only the key' },
      { s: 'yes', note: 'Browser client over WebSocket' },
    ],
  },
  {
    name: 'Electric',
    cells: [
      { s: 'no', note: 'Separate Elixir service that serves changes over cacheable HTTP' },
      { s: 'no', note: 'One table per shape, with a WHERE clause that can hold subqueries; clients do the joins' },
      { s: 'yes', note: 'Sends inserts, updates, and deletes as rows enter, change in, or leave a shape' },
      { s: 'no', note: 'Access control goes in the app’s proxy or API, not in Postgres policies' },
      { s: 'yes', note: 'TypeScript client, often paired with TanStack DB for local queries and optimistic writes' },
    ],
  },
  {
    name: 'Rocicorp Zero',
    cells: [
      { s: 'no', note: 'Separate zero-cache service that keeps a SQLite replica' },
      { s: 'no', note: 'Queries are written in ZQL, a TypeScript query builder, not SQL' },
      { s: 'yes', note: 'Sends the changed rows a client’s queries need, over WebSocket' },
      { s: 'no', note: 'Access control goes in the app’s query and mutator endpoints, not in Postgres policies' },
      { s: 'yes', note: 'Client store that runs ZQL locally, with optimistic mutators' },
    ],
  },
  {
    name: 'PowerSync',
    cells: [
      { s: 'no', note: 'Separate sync service that keeps bucket storage in Postgres or MongoDB' },
      { s: 'no', note: 'Each stream query returns one table’s rows, with inner joins but no aggregates or sorting' },
      { s: 'yes', note: 'Sends puts and removes as rows enter, change in, or leave a stream’s queries' },
      { s: 'no', note: 'Sync Streams control downloads, not Postgres policies; uploaded writes can still use RLS' },
      { s: 'yes', note: 'Browser SQLite with offline reads and queued writes, or in-memory sync through TanStack DB' },
    ],
  },
  {
    name: 'Hasura Live Queries',
    cells: [
      { s: 'no', note: 'Separate GraphQL server' },
      { s: 'partial', note: 'Clients send GraphQL; a Native Query can put raw read-only SQL behind a field' },
      { s: 'no', note: 'Reruns the query every second by default and pushes the whole result when it changes' },
      { s: 'no', note: 'Access control is Hasura’s own permission rules' },
      { s: 'yes', note: 'Works in the browser through GraphQL clients such as Apollo Client' },
    ],
  },
  {
    name: 'Neon Realtime',
    cells: [
      { s: 'partial', note: 'The engine runs inside Neon’s own Postgres, behind a separate WebSocket API' },
      { s: 'yes', note: 'Deterministic, read-only SELECTs, except on tables with RLS enabled' },
      { s: 'partial', note: 'Sends changed rows; in testing, ORDER BY queries got the full result on every change' },
      { s: 'no', note: 'Not supported; the backend seals each query into a short-lived token' },
      { s: 'yes', note: 'Browser client with optimistic mutations' },
    ],
  },
  {
    name: 'Kyber',
    self: true,
    cells: [
      { s: 'yes', note: 'Standard C extension for Postgres 14–19' },
      { s: 'yes', note: 'Deterministic, read-only SELECTs, up to 100,000 rows by default' },
      { s: 'yes', note: 'Sends the full result first, then the rows that changed' },
      { s: 'yes', note: 'Each query runs with its subscriber’s role, settings, and policies' },
      { s: 'yes', note: 'React hook and plain JavaScript client, fed by the app’s own server' },
    ],
  },
];

export const RW_STATE_LABEL: Record<RwState, string> = {
  yes: 'Supported',
  partial: 'Partial',
  no: 'Not supported',
  na: 'Does not apply',
};

/** Each mark as a word in a Markdown cell, where the legend's labels would repeat the note after them. */
export const RW_STATE_WORD: Record<RwState, string> = { yes: 'Yes', partial: 'Partial', no: 'No', na: 'N/A' };

const cell = (s: string) => s.replaceAll('|', '\\|');

/** The matrix as a Markdown table, each mark followed by its note. */
export function relatedWorkMarkdown(): string {
  const lines = [`| System | ${RW_COLS.join(' | ')} |`, `| --- |${' --- |'.repeat(RW_COLS.length)}`];
  for (const row of RW_ROWS) {
    const name = row.code ? `\`${row.name}\`` : row.self ? `**${row.name}**` : cell(row.name);
    const marks = row.cells.map((c) => cell(c.note ? `${RW_STATE_WORD[c.s]}: ${c.note}` : RW_STATE_WORD[c.s]));
    lines.push(`| ${name} | ${marks.join(' | ')} |`);
  }
  return lines.join('\n');
}
