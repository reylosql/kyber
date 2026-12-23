// Every benchmark chart the site draws: the homepage's cards, the pages under /benchmarks and the Markdown they serve.
// benchmarks/verify.mjs imports this file and recomputes each value from the raw samples, so a figure here is typed once
// and labels and multiples are worked out from it. Only erasable TypeScript: Node runs it as it is.

export type BenchUnit = 'per-second' | 'ms' | 'bytes' | 'percent';

export interface BenchRow {
  name: string;
  detail?: string;
  /** Shown in a popover from an info icon after the detail. */
  info?: string;
  value: number;
}

export interface BenchChart {
  /** Its page under /benchmarks. */
  href: string;
  title: string;
  sub: string;
  unit: BenchUnit;
  /** The large figure: Kyber's lead over one row, or Kyber's own value where no row is named. */
  lead: { over?: string; text: string };
  /** The value a full bar stands for, where that isn't the largest. A row past it fades out at its end. */
  max?: number;
  /** Best first, which is Kyber on each. */
  rows: readonly BenchRow[];
}

const SUPABASE = { name: 'Supabase', detail: 'self-hosted', info: 'Supabase Realtime, Postgres Changes' };

export const BENCH_CHARTS = {
  throughput: {
    href: '/benchmarks/throughput',
    title: 'Sustained live-query updates',
    sub: 'Top-10 leaderboard results delivered under 8 concurrent writers at 1,920 writes per second.',
    unit: 'per-second',
    lead: { over: 'Neon Realtime', text: 'more updates per second than Neon Realtime' },
    rows: [
      { name: 'Kyber', value: 1666.7 },
      { name: 'Cloud Firestore', value: 842 },
      { name: 'Neon Realtime', value: 325.6 },
      { name: 'Convex Cloud', value: 66.2 },
      { ...SUPABASE, value: 59.8 },
      { name: 'Convex', detail: 'self-hosted', value: 48.4 },
    ],
  },
  latency: {
    href: '/benchmarks/latency',
    title: 'Write-to-update latency',
    sub: 'Time from an author rename until all three affected chat rooms update.',
    unit: 'ms',
    lead: { over: 'Convex (self-hosted)', text: 'faster than self-hosted Convex' },
    max: 100,
    rows: [
      { name: 'Kyber', value: 2.17 },
      { name: 'Neon Realtime', value: 11.36 },
      { name: 'Convex', detail: 'self-hosted', value: 26.39 },
      { name: 'Cloud Firestore', value: 30.13 },
      { name: 'Convex Cloud', value: 87.08 },
      { ...SUPABASE, value: 491.74 },
    ],
  },
  bandwidth: {
    href: '/benchmarks/bandwidth',
    title: 'Network traffic per update',
    sub: 'Inbound bytes for one demotion in a 1,000-row leaderboard.',
    unit: 'bytes',
    lead: { over: 'Supabase (self-hosted)', text: 'fewer bytes per update than Supabase' },
    max: 10000,
    rows: [
      { name: 'Kyber', value: 221.5 },
      { ...SUPABASE, value: 510.5 },
      { name: 'Convex', value: 8128.7 },
      { name: 'Neon Realtime', value: 116820.2 },
      { name: 'Cloud Firestore', value: 201307.2 },
    ],
  },
  '60hz': {
    href: '/benchmarks/60hz',
    title: '60 updates a second',
    sub: 'Share of 1/60-second intervals that brought a new top 10, with one write due in each.',
    unit: 'percent',
    lead: { text: 'of intervals brought a new result' },
    rows: [
      { name: 'Kyber', value: 100 },
      { name: 'Neon Realtime', value: 99.7 },
      { name: 'Convex', detail: 'self-hosted', value: 98.3 },
      { name: 'Convex Cloud', value: 89.8 },
      { ...SUPABASE, detail: 'Free tier', value: 50.3 },
      { name: 'Cloud Firestore', value: 49.8 },
      { ...SUPABASE, value: 4.1 },
    ],
  },
  'listen-notify': {
    href: '/benchmarks/listen-notify',
    title: 'Concurrent writes',
    sub: 'Rows updated per second by 64 writers on one Postgres server.',
    unit: 'per-second',
    lead: { over: 'NOTIFY trigger', text: 'more writes per second than with a NOTIFY trigger' },
    rows: [
      { name: 'Kyber', detail: '1,000 live queries', value: 20775 },
      { name: 'NOTIFY trigger', detail: 'no refetch', value: 1520 },
    ],
  },
} as const satisfies Record<string, BenchChart>;

export type BenchChartId = keyof typeof BENCH_CHARTS;

export const benchRowKey = (row: BenchRow): string => (row.detail ? `${row.name} (${row.detail})` : row.name);

const whole = (n: number) => Math.round(n).toLocaleString('en-US');

export function benchLabel(value: number, unit: BenchUnit): string {
  if (unit === 'per-second') return `${whole(value)}/s`;
  if (unit === 'ms') return `${value.toFixed(2)} ms`;
  if (unit === 'percent') return `${value.toFixed(1)}%`;
  return value >= 1000 ? `${(value / 1000).toFixed(1)} KB` : `${whole(value)} B`;
}

/** The chart's large figure: how many times better Kyber is than the row its lead names, or Kyber's own label. */
export function benchLead(chart: BenchChart): string {
  const [kyber] = chart.rows;
  if (!kyber) throw new Error(`${chart.title}: no rows`);
  if (!chart.lead.over) return benchLabel(kyber.value, chart.unit);
  const other = chart.rows.find((row) => benchRowKey(row) === chart.lead.over || row.name === chart.lead.over);
  if (!other) throw new Error(`${chart.title}: no row named ${chart.lead.over}`);
  const lowerIsBetter = chart.unit === 'ms' || chart.unit === 'bytes';
  const times = lowerIsBetter ? other.value / kyber.value : kyber.value / other.value;
  return `${times.toFixed(1)}×`;
}

/** The claim a page's chart makes, for its social card: none on a page with no chart, or whose chart names no rival. */
export function benchClaim(href: string): string | undefined {
  const chart = Object.values<BenchChart>(BENCH_CHARTS).find((c) => c.href === href);
  return chart?.lead.over ? `${benchLead(chart)} ${chart.lead.text}` : undefined;
}

/** The chart as a Markdown table, for the pages' `.md` addresses and /llms.txt. */
export function benchMarkdown(chart: BenchChart): string {
  return [
    `**${chart.title}: ${benchLead(chart)}** ${chart.lead.text}. ${chart.sub}`,
    '',
    '| System | Result |',
    '| --- | ---: |',
    ...chart.rows.map((row) => `| ${benchRowKey(row)} | ${benchLabel(row.value, chart.unit)} |`),
  ].join('\n');
}
