import { BenchChart } from './bench-chart';

/** Homepage benchmark beat: three of the charts under /benchmarks, one card per measurement, which show Cloud Firestore too. */
export function BenchmarkLedger() {
  return (
    <div className="kh-bench">
      <BenchChart id="throughput" omit="Cloud Firestore" />
      <BenchChart id="latency" omit="Cloud Firestore" />
      <BenchChart id="bandwidth" omit="Cloud Firestore" />
      <a className="kh-bench-link" href="/benchmarks">
        Full benchmarks, methodology, and raw data <span aria-hidden="true">→</span>
      </a>
    </div>
  );
}
