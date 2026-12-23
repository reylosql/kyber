// The Related work matrix on /whitepaper: one list for the table the page draws and the Markdown
// /whitepaper.md and /llms.txt serve in its place.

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

export const RW_ROWS: RwRow[] = [
  {
    name: 'Oracle CQN / SQL Server QN',
    cells: [
      { s: 'na', note: 'In-database inside Oracle or SQL Server, not Postgres' },
      { s: 'no', note: 'Restricted query subsets (indexed-view rules in SQL Server)' },
      { s: 'no', note: 'Invalidation signal only; the application refetches' },
      { s: 'na', note: 'Oracle VPD or SQL Server RLS, not Postgres' },
      { s: 'no', note: 'Server-side refetch' },
    ],
  },
  {
    name: 'Postgres LISTEN / NOTIFY',
    cells: [
      { s: 'yes', note: 'Built into Postgres' },
      { s: 'yes', note: 'Application chooses which SQL to rerun on each signal' },
      { s: 'no', note: 'Commit-locked signal only (8 KB payload cap)' },
      { s: 'yes', note: 'Evaluated when the application refetches' },
      { s: 'no', note: 'Server-side listener' },
    ],
  },
  {
    name: 'pg_ivm',
    code: true,
    cells: [
      { s: 'yes', note: 'Postgres C extension' },
      { s: 'no', note: 'Restricted SELECT subset for static materialized views' },
      { s: 'no', note: 'Updates a materialized table synchronously via triggers; no client push' },
      { s: 'no', note: 'Not supported on IVM views' },
      { s: 'na', note: 'In-database materialized view queried via SQL, not a client transport' },
    ],
  },
  {
    name: 'Materialize / Feldera',
    cells: [
      { s: 'no', note: 'Separate stateful streaming cluster' },
      { s: 'yes', note: 'Streaming SQL with full algebraic IVM (Z-sets)' },
      { s: 'yes', note: 'Streams incremental Z-set diffs via SUBSCRIBE' },
      { s: 'no', note: 'No native Postgres RLS evaluation' },
      { s: 'no', note: 'Server-side streams' },
    ],
  },
  {
    name: 'ReadySet / Noria',
    cells: [
      { s: 'no', note: 'External read-cache proxy' },
      { s: 'partial', note: 'Cached SQL subset over partially stateful WAL dataflow' },
      { s: 'no', note: 'Accelerates cached reads rather than pushing live diffs' },
      { s: 'partial', note: 'Limited Postgres RLS support' },
      { s: 'na', note: 'Server-side SQL read-cache proxy, not a browser client' },
    ],
  },
  {
    name: 'Convex',
    cells: [
      { s: 'na', note: 'Own database and TypeScript runtime, not Postgres' },
      { s: 'no', note: 'TypeScript query functions with runtime index-range read sets' },
      { s: 'no', note: 'Re-sends the full query result, compressed, on each update' },
      { s: 'na', note: 'Own database; authorization lives in TypeScript functions' },
      { s: 'yes', note: 'Browser WebSocket client with optimistic updates' },
    ],
  },
  {
    name: 'Supabase Postgres Changes',
    cells: [
      { s: 'no', note: 'External Elixir Realtime cluster' },
      { s: 'no', note: 'Single-table column filters' },
      { s: 'partial', note: 'Streams single-table row changes rather than query diffs' },
      { s: 'yes', note: 'Evaluates RLS per subscriber per event on one thread' },
      { s: 'yes', note: 'Browser WebSocket client' },
    ],
  },
  {
    name: 'Electric',
    cells: [
      { s: 'no', note: 'External Elixir service serving CDN-cacheable HTTP shape logs' },
      { s: 'no', note: 'Single-table Shapes (WHERE + subqueries); joins run client-side (e.g. TanStack DB)' },
      { s: 'partial', note: 'Streams incremental shape row changes rather than arbitrary query diffs' },
      { s: 'no', note: 'Access control lives in an auth proxy in front of shape endpoints' },
      { s: 'yes', note: 'HTTP shape sync into browser stores (often paired with TanStack DB for local queries and optimistic UI)' },
    ],
  },
  {
    name: 'Rocicorp Zero',
    cells: [
      { s: 'no', note: 'External zero-cache service with a SQLite replica beside Postgres' },
      { s: 'no', note: 'Queries are written in ZQL (TypeScript query builder), not SQL' },
      { s: 'yes', note: 'Streams incremental ZQL query diffs from zero-cache over WebSocket' },
      { s: 'no', note: 'Access control lives in backend query and mutator endpoints' },
      { s: 'yes', note: 'Built-in client store with local ZQL queries and optimistic mutators' },
    ],
  },
  {
    name: 'Hasura Live Queries',
    cells: [
      { s: 'no', note: 'External GraphQL server' },
      { s: 'no', note: 'GraphQL subscriptions (cohort-batched 1 s poll default)' },
      { s: 'no', note: 'Pushes the full latest result whenever a poll finds it changed' },
      { s: 'no', note: 'Uses Hasura permission rules' },
      { s: 'yes', note: 'Browser GraphQL WebSocket client' },
    ],
  },
  {
    name: 'Neon Realtime',
    cells: [
      { s: 'no', note: 'Managed live-query service on Neon' },
      { s: 'yes', note: 'Deterministic read-only SQL' },
      { s: 'partial', note: 'Sends row diffs, except with ORDER BY, where every change resends the full result' },
      { s: 'no', note: 'Server-sealed capability tokens; Postgres RLS unsupported' },
      { s: 'yes', note: 'Browser client with optimistic UI' },
    ],
  },
  {
    name: 'Kyber',
    self: true,
    cells: [
      { s: 'yes', note: 'Standard C extension inside Postgres 14–19' },
      { s: 'yes', note: 'Any deterministic SELECT (joins, aggregates, CTEs, windows)' },
      { s: 'yes', note: 'Runtime read sets + checked probes; row-level diffs over SQL' },
      { s: 'yes', note: 'Per-subscriber role, session settings, and RLS inside Postgres' },
      { s: 'yes', note: 'kybersql/react and kybersql/browser, served through your own backend' },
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
