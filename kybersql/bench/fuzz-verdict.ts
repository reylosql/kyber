import { writeFileSync } from "node:fs";

type Counters = {
  shape: string;
  seed: number;
  rounds: number;
  commits: number;
  compared: number;
  deltas: number;
  probes: number;
  refused: number;
  failed: number;
  bad: number;
  repairs: number;
  tie?: { probes: number; deltas: number; reruns: number };
};

/** A failed setup, write, sync or teardown is not a result comparison. */
export async function runFuzz(run: (cleanup: AsyncDisposableStack) => Promise<Counters>): Promise<never> {
  try {
    let stats;
    {
      await using cleanup = new AsyncDisposableStack();
      stats = await run(cleanup);
    }
    return finish(stats);
  } catch (error) {
    console.error("incomplete fuzz run", error);
    process.exit(2);
  }
}

export function finish(stats: Counters): never {
  if (process.env.KYBER_MUTANT_REPORT) writeFileSync(process.env.KYBER_MUTANT_REPORT, JSON.stringify(stats));
  if (stats.failed || stats.refused || !stats.compared || !stats.commits ||
      (stats.tie && (!stats.tie.probes || stats.tie.reruns + stats.tie.deltas !== 1))) {
    console.error("incomplete fuzz run", stats);
    process.exit(2);
  }
  process.exit(stats.bad || stats.repairs || stats.tie?.deltas ? 1 : 0);
}
