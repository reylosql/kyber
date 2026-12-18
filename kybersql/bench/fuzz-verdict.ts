import { writeFileSync } from "node:fs";

/** A failed setup, write or sync is not a result comparison. Report only after teardown. */
export function finish(stats: {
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
}): never {
  if (process.env.KYBER_MUTANT_REPORT) writeFileSync(process.env.KYBER_MUTANT_REPORT, JSON.stringify(stats));
  if (stats.failed || stats.refused || !stats.compared || !stats.commits ||
      (stats.tie && (!stats.tie.probes || stats.tie.reruns + stats.tie.deltas !== 1))) {
    console.error("incomplete fuzz run", stats);
    process.exit(2);
  }
  process.exit(stats.bad || stats.repairs || stats.tie?.deltas ? 1 : 0);
}
