import {
  BENCH_CHARTS,
  BENCH_VERSUS,
  benchLabel,
  benchLead,
  benchMatchups,
  benchRowKey,
  type BenchChart as Chart,
  type BenchChartId,
  type BenchRow,
  type BenchVersus as Versus,
  type BenchVersusId,
} from '@/lib/bench-data';
import { LinkCard, LinkCards, type CardIconName } from './link-cards';
import './bench-chart.css';

function InfoIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 7.25v3.5" strokeLinecap="round" />
      <circle cx="8" cy="5" r="0.75" fill="currentColor" stroke="none" />
    </svg>
  );
}

function Bar({ row, max }: { row: BenchRow; max: number }) {
  const width = Math.min(100, Math.max(0.8, (row.value / max) * 100));
  return (
    <svg className="kh-bench-bar" viewBox="0 0 100 10" preserveAspectRatio="none" style={{ width: `${width}%` }} aria-hidden="true">
      <rect width="100" height="10" />
    </svg>
  );
}

/** One measurement: Kyber's lead as a large figure at its top right, and ranked bars across the card, Kyber purple and every other system gray. */
function Measurement({ chart, rows = chart.rows }: { chart: Chart; rows?: readonly BenchRow[] }) {
  const max = chart.max ?? Math.max(...rows.map((row) => row.value));
  return (
    <figure className="kh-bench-chart">
      <div className="kh-bench-head">
        <figcaption>
          <span className="kh-bench-title">{chart.title}</span>
          <span className="kh-bench-sub">{chart.sub}</span>
        </figcaption>
        <div className="kh-bench-figure">
          <div className="kh-bench-kpi">{benchLead(chart)}</div>
          <div className="kh-bench-kpi-sub">{chart.lead.text}</div>
        </div>
      </div>
      <div className="kh-bench-rows" role="table" aria-label={chart.title}>
        {rows.map((row) => (
          <div key={benchRowKey(row)} className="kh-bench-row" data-kyber={row.name === 'Kyber' || undefined} data-overflow={row.value > max || undefined} role="row">
            <span className="kh-bench-name" role="rowheader">
              {row.name}
              {row.detail && (
                <span className="kh-bench-detail">
                  {row.detail}
                  {row.info && (
                    <span className="kh-bench-info" tabIndex={0} role="button" aria-label={row.info}>
                      <InfoIcon />
                      <span className="kh-bench-pop" role="tooltip">
                        {row.info}
                      </span>
                    </span>
                  )}
                </span>
              )}
            </span>
            <span className="kh-bench-track" role="cell">
              <Bar row={row} max={max} />
              <span className="kh-bench-val">{benchLabel(row.value, chart.unit)}</span>
            </span>
          </div>
        ))}
      </div>
    </figure>
  );
}

/** One measurement across every system, or the rows and names the homepage has room for. */
export function BenchChart({ id, home }: { id: BenchChartId; home?: boolean }) {
  const chart: Chart = BENCH_CHARTS[id];
  const rows = home ? chart.rows.flatMap((row) => (row.home === false ? [] : [{ ...(row.home ?? row), value: row.value }])) : chart.rows;
  return (
    <div className="kh-bench-band not-prose">
      <Measurement chart={chart} rows={rows} />
    </div>
  );
}

/** Kyber against one rival: every measurement of the matchup in one card. */
export function BenchVersus({ id }: { id: BenchVersusId }) {
  const versus: Versus = BENCH_VERSUS[id];
  return (
    <div className="kh-bench-band kh-versus not-prose" role="group" aria-label={`Kyber vs. ${versus.name}`}>
      {versus.metrics.map((chart) => (
        <Measurement key={chart.title} chart={chart} />
      ))}
    </div>
  );
}

const MATCHUP_ICONS: Record<BenchVersusId, CardIconName> = {
  neon: 'neon',
  convex: 'convex',
  supabase: 'supabase',
  firestore: 'firebase',
  'sql-connect': 'firebase',
  'listen-notify': 'postgres',
};

/** A card for each matchup's page, with Kyber's leads on it. */
export function BenchCards() {
  return (
    <LinkCards>
      {benchMatchups().map(({ id, href, title, leads }) => (
        <LinkCard key={id} title={title} href={href} icon={MATCHUP_ICONS[id]} description={leads} />
      ))}
    </LinkCards>
  );
}
