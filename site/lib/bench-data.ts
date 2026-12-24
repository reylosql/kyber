// Every benchmark chart the site draws: the homepage's cards, the pages under /benchmarks, their share cards and the Markdown they serve.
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
  title: string;
  sub: string;
  unit: BenchUnit;
  /** The large figure: Kyber's lead over one row, or Kyber's own value where no row is named. */
  lead: { over?: string; text: string; /** The same on a share card, whose title names the rival. */ short?: string };
  /** The value a full bar stands for, where that isn't the largest. A row past it fades out at its end. */
  max?: number;
  /** Best first, which is Kyber on each. */
  rows: readonly BenchRow[];
}

const SUPABASE = { name: 'Supabase', detail: 'self-hosted', info: 'Supabase Realtime, Postgres Changes' };

export const BENCH_CHARTS = {
  throughput: {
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
} as const satisfies Record<string, BenchChart>;

export type BenchChartId = keyof typeof BENCH_CHARTS;

export interface BenchVersus {
  /** The rival, as the page and its share card name it. */
  name: string;
  /** What a share card calls the rival, where its figures are against one product of several. */
  shareName?: string;
  metrics: readonly BenchChart[];
}

const UPDATES = { title: 'Live updates per second', sub: 'A live top 10, with 1,920 writes a second from eight writers.', unit: 'per-second' } as const;
const JOINS = { title: 'Write-to-update latency', sub: 'One write that changes three of 1,000 live joins.', unit: 'ms' } as const;
const BYTES = { title: 'Network traffic per update', sub: 'When the leader drops off a 1,000-row result.', unit: 'bytes' } as const;

/** Kyber against one rival, each pair measured in the same session on the same terms. Keyed by the page under /benchmarks. */
export const BENCH_VERSUS = {
  neon: {
    name: 'Neon Realtime',
    metrics: [
      { ...UPDATES, lead: { over: 'Neon Realtime', text: 'more updates' }, rows: [{ name: 'Kyber', value: 1666.7 }, { name: 'Neon Realtime', value: 325.6 }] },
      { ...JOINS, lead: { over: 'Neon Realtime', text: 'faster' }, rows: [{ name: 'Kyber', value: 2.17 }, { name: 'Neon Realtime', value: 11.36 }] },
      { ...BYTES, lead: { over: 'Neon Realtime', text: 'fewer bytes' }, rows: [{ name: 'Kyber', value: 221.5 }, { name: 'Neon Realtime', value: 116820.2 }] },
    ],
  },
  convex: {
    name: 'Convex',
    metrics: [
      { ...UPDATES, lead: { over: 'Convex', text: 'more updates' }, rows: [{ name: 'Kyber', value: 1687.4 }, { name: 'Convex', value: 48.4 }] },
      { ...JOINS, lead: { over: 'Convex', text: 'faster' }, rows: [{ name: 'Kyber', value: 2.01 }, { name: 'Convex', value: 26.39 }] },
      { ...BYTES, lead: { over: 'Convex', text: 'fewer bytes' }, rows: [{ name: 'Kyber', value: 195.9 }, { name: 'Convex', value: 8128.7 }] },
    ],
  },
  supabase: {
    name: 'Supabase Realtime',
    shareName: 'Supabase Postgres Changes',
    metrics: [
      {
        ...UPDATES,
        lead: { over: 'Postgres Changes', text: 'more than Postgres Changes', short: 'more updates' },
        rows: [{ name: 'Kyber', value: 1687.4 }, { name: 'Broadcast', value: 1156.2 }, { name: 'Postgres Changes', value: 59.8 }],
      },
      {
        ...JOINS,
        sub: 'One write that changes a live top 10.',
        lead: { over: 'Postgres Changes', text: 'faster than Postgres Changes', short: 'faster' },
        rows: [{ name: 'Kyber', value: 1.78 }, { name: 'Broadcast', value: 2.4 }, { name: 'Postgres Changes', value: 491.92 }],
      },
      {
        ...BYTES,
        lead: { over: 'Postgres Changes', text: 'fewer than Postgres Changes', short: 'fewer bytes' },
        rows: [{ name: 'Kyber', value: 195.9 }, { name: 'Broadcast', value: 213.7 }, { name: 'Postgres Changes', value: 510.5 }],
      },
    ],
  },
  firestore: {
    name: 'Cloud Firestore',
    metrics: [
      { ...UPDATES, lead: { over: 'Cloud Firestore', text: 'more updates' }, rows: [{ name: 'Kyber', value: 1666.7 }, { name: 'Cloud Firestore', value: 842 }] },
      { ...JOINS, lead: { over: 'Cloud Firestore', text: 'faster' }, rows: [{ name: 'Kyber', value: 2.17 }, { name: 'Cloud Firestore', value: 30.13 }] },
      { ...BYTES, lead: { over: 'Cloud Firestore', text: 'fewer bytes' }, rows: [{ name: 'Kyber', value: 221.5 }, { name: 'Cloud Firestore', value: 201307.2 }] },
    ],
  },
  'sql-connect': {
    name: 'Firebase SQL Connect',
    metrics: [
      {
        title: 'Live updates delivered',
        sub: 'A live top 10, at 60 writes a second.',
        unit: 'percent',
        lead: { over: 'SQL Connect', text: 'more updates' },
        rows: [{ name: 'Kyber', value: 100 }, { name: 'SQL Connect', value: 2.1 }],
      },
      { ...JOINS, lead: { over: 'SQL Connect', text: 'faster' }, rows: [{ name: 'Kyber', value: 1.59 }, { name: 'SQL Connect', value: 38.38 }] },
      { ...BYTES, lead: { over: 'SQL Connect', text: 'fewer bytes' }, rows: [{ name: 'Kyber', value: 235.3 }, { name: 'SQL Connect', value: 88895.8 }] },
    ],
  },
  'listen-notify': {
    name: 'LISTEN/NOTIFY',
    metrics: [
      {
        title: 'Postgres writes per second',
        sub: '64 concurrent writers on one server.',
        unit: 'per-second',
        lead: { over: 'NOTIFY trigger', text: 'more writes' },
        rows: [{ name: 'Kyber', detail: '1,000 live queries', value: 20775 }, { name: 'NOTIFY trigger', detail: 'no refetch', value: 1520 }],
      },
      {
        title: 'Commit latency',
        sub: 'Median, with 64 concurrent writers.',
        unit: 'ms',
        lead: { over: 'NOTIFY trigger', text: 'faster commits' },
        rows: [{ name: 'Kyber', detail: '1,000 live queries', value: 2.66 }, { name: 'NOTIFY trigger', detail: 'no refetch', value: 35.78 }],
      },
    ],
  },
} as const satisfies Record<string, BenchVersus>;

export type BenchVersusId = keyof typeof BENCH_VERSUS;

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
  return `${times.toFixed(times < 20 ? 1 : 0)}×`;
}

/** What a page's share card says: the matchup, and Kyber's lead on each measurement. */
export function benchShare(href: string): { title: string; stats: { figure: string; text: string }[] } | undefined {
  const versus: BenchVersus | undefined = Object.entries(BENCH_VERSUS).find(([id]) => href === `/benchmarks/${id}`)?.[1];
  if (!versus) return undefined;
  return {
    title: `Kyber vs. ${versus.shareName ?? versus.name}`,
    stats: versus.metrics.map((chart) => ({ figure: benchLead(chart), text: chart.lead.short ?? chart.lead.text })),
  };
}

/** Each matchup's page, and Kyber's leads in a line, for the cards on /benchmarks. */
export function benchMatchups(): { id: BenchVersusId; href: string; title: string; leads: string }[] {
  return (Object.entries(BENCH_VERSUS) as [BenchVersusId, BenchVersus][]).map(([id, { name, shareName }]) => {
    const href = `/benchmarks/${id}`;
    const leads = benchShare(href)!.stats.map(({ figure, text }) => `${figure} ${text}`).join(', ');
    return { id, href, title: name, leads: shareName ? `Against ${shareName.replace('Supabase ', '')}: ${leads}.` : `${leads}.` };
  });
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

/** A matchup as one Markdown table, a measurement a row. */
export function versusMarkdown({ metrics }: BenchVersus): string {
  const [first] = metrics;
  if (!first) throw new Error('A matchup with no measurements');
  const line = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
  return [
    line(['', ...first.rows.map(benchRowKey), "Kyber's lead"]),
    line(['---', ...first.rows.map(() => '---:'), '---']),
    ...metrics.map((chart) =>
      line([`${chart.title}. ${chart.sub}`, ...chart.rows.map((row) => benchLabel(row.value, chart.unit)), `${benchLead(chart)} ${chart.lead.text}`]),
    ),
  ].join('\n');
}
