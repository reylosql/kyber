import { createCollection } from "@tanstack/react-db";
import { kyberCollectionOptions } from "kybersql/tanstack-db";
import type { GET } from "@/app/api/jobs/route";
import { addJob, saveJob, strikeJob, type Written } from "./actions";

/** Every job you can see. Writes show at once, and roll back if the server refuses them. */
export const allJobs = createCollection(
  kyberCollectionOptions<typeof GET>({
    url: "/api/jobs",
    getKey: (job) => job.id,
    onInsert: ({ transaction }) => {
      return each(transaction.mutations, (m) => addJob(m.modified));
    },
    onUpdate: ({ transaction }) => {
      return each(transaction.mutations, (m) => saveJob(m.original.id, m.changes));
    },
    onDelete: ({ transaction }) => {
      return each(transaction.mutations, (m) => strikeJob(m.original.id));
    },
  }),
);

/** One edit can change several rows, and each is a write of its own. */
async function each<M>(mutations: M[], write: (mutation: M) => Promise<Written>) {
  const written = await Promise.all(mutations.map(write));
  return { txid: written.map((row) => row.txid) };
}
