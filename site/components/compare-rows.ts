// The homepage's comparison table, judged by the same rules as the whitepaper's (related-work.ts), with yes
// and no only. "No polling" means changes are found as they commit, not by checking on a timer; how a
// client connects doesn't count. A yes with an exception says so in its note.

export type Cell = true | { ok: true; note: string } | { ok: false; note: string };

export interface ToolCol {
  id: string;
  name: string;
  lines?: [string, string];
  self?: boolean;
}

export interface FeatureRow {
  label: string;
  cells: Record<string, Cell>;
}

export const TOOLS: ToolCol[] = [
  { id: 'kyber', name: 'Kyber', self: true },
  { id: 'polling', name: 'Polling' },
  { id: 'notify', name: 'LISTEN / NOTIFY', lines: ['LISTEN /', 'NOTIFY'] },
  { id: 'supabase', name: 'Supabase' },
  { id: 'neon', name: 'Neon' },
  { id: 'electric', name: 'Electric' },
  { id: 'zero', name: 'Zero' },
  { id: 'convex', name: 'Convex' },
  { id: 'hasura', name: 'Hasura' },
];

export const ROWS: FeatureRow[] = [
  {
    label: 'No polling',
    cells: {
      kyber: { ok: true, note: 'Reads commits from the WAL. On Postgres 14 and 15, it checks every 10 ms unless preloaded.' },
      polling: { ok: false, note: 'Refetches the whole query on a timer.' },
      notify: true,
      supabase: { ok: false, note: 'Postgres Changes polls a replication slot, every 500 ms when idle by default.' },
      neon: true,
      electric: { ok: true, note: 'Streams the WAL and answers waiting clients when a change arrives.' },
      zero: { ok: true, note: 'Streams the WAL and pushes changes over WebSocket.' },
      convex: true,
      hasura: { ok: false, note: 'Reruns the query on a timer, every second by default.' },
    },
  },
  {
    label: 'No manual triggers',
    cells: {
      kyber: true,
      polling: true,
      notify: { ok: false, note: 'Each write needs a trigger or a NOTIFY call in the app.' },
      supabase: true,
      neon: true,
      electric: true,
      zero: true,
      convex: true,
      hasura: true,
    },
  },
  {
    label: 'Any Postgres SELECT',
    cells: {
      kyber: { ok: true, note: 'Deterministic, read-only SELECTs, up to 100,000 rows by default.' },
      polling: true,
      notify: { ok: true, note: 'The app picks the query to rerun on each signal.' },
      supabase: { ok: false, note: 'Subscribes to tables with column filters, not to queries.' },
      neon: { ok: true, note: 'Deterministic, read-only SELECTs, except on tables with row-level security.' },
      electric: { ok: false, note: 'One table per shape, with a WHERE clause that can hold subqueries. Joins run in the client.' },
      zero: { ok: false, note: 'Queries are written in ZQL, not SQL.' },
      convex: { ok: false, note: 'Queries are TypeScript functions over Convex’s own database.' },
      hasura: { ok: false, note: 'Clients send GraphQL. Raw SQL has to be set up first as a Native Query.' },
    },
  },
  {
    label: 'Query results as row diffs',
    cells: {
      kyber: true,
      polling: { ok: false, note: 'Returns the whole result every time.' },
      notify: { ok: false, note: 'Sends a text payload under 8,000 bytes, not a query’s rows.' },
      supabase: { ok: false, note: 'Sends changes to a table’s rows, not to a query’s result.' },
      neon: { ok: true, note: 'Sends changed rows, but in testing, ORDER BY queries got the full result on every change.' },
      electric: { ok: true, note: 'Sends each row that enters, changes in, or leaves a shape.' },
      zero: true,
      convex: { ok: false, note: 'Re-sends the full query result, compressed, on each update.' },
      hasura: { ok: false, note: 'Pushes the whole result whenever it changes.' },
    },
  },
  {
    label: 'Runs inside vanilla Postgres',
    cells: {
      kyber: true,
      polling: true,
      notify: true,
      supabase: { ok: false, note: 'Runs as a separate Realtime service, on Supabase or self-hosted.' },
      neon: { ok: false, note: 'The engine runs inside Neon’s own Postgres, so it works only on Neon.' },
      electric: { ok: false, note: 'Runs as a separate sync service beside Postgres.' },
      zero: { ok: false, note: 'Runs as a separate zero-cache service with a SQLite replica.' },
      convex: { ok: false, note: 'Runs on Convex’s own database and backend.' },
      hasura: { ok: false, note: 'Runs as a separate GraphQL service beside Postgres.' },
    },
  },
  {
    label: 'Postgres roles & RLS',
    cells: {
      kyber: true,
      polling: true,
      notify: true,
      supabase: { ok: true, note: 'Checked for inserts and updates. Deletes skip RLS and send only the primary key.' },
      neon: { ok: false, note: 'Tables with row-level security enabled are rejected.' },
      electric: { ok: false, note: 'Access control goes in a proxy or API you run, not in Postgres policies.' },
      zero: { ok: false, note: 'Access control goes in your app’s endpoints, not in Postgres policies.' },
      convex: { ok: false, note: 'Access control is written in TypeScript functions, not in Postgres.' },
      hasura: { ok: false, note: 'Uses Hasura’s own permission rules.' },
    },
  },
];
