import { BenchChart } from './bench-chart';

/** Homepage benchmark beat: three of the charts under /benchmarks, one card per measurement, with fewer systems. */
export function BenchmarkLedger() {
  return (
    <div className="kh-bench">
      <BenchChart id="throughput" home />
      <BenchChart id="latency" home />
      <BenchChart id="bandwidth" home />
      <a className="kh-bench-link" href="/benchmarks">
        Full benchmarks, methodology, and raw data <span aria-hidden="true">→</span>
      </a>
    </div>
  );
}
