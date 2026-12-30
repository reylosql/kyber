import { createCollection } from "@tanstack/react-db";
import { kyberCollectionOptions } from "kybersql/tanstack-db";
import type { GET } from "@/app/api/jobs/route";
import { addJob, saveJob, strikeJob } from "./actions";

/** Every job you can see. Writes show at once, and roll back if the server refuses them. */
export const allJobs = createCollection(
  kyberCollectionOptions<typeof GET>({
    url: "/api/jobs",
    getKey: (job) => job.id,
    onInsert: ({ transaction }) => {
      return addJob(transaction.mutations[0].modified);
    },
    onUpdate: ({ transaction }) => {
      const { original, changes } = transaction.mutations[0];
      return saveJob(original.id, changes);
    },
    onDelete: ({ transaction }) => {
      return strikeJob(transaction.mutations[0].original.id);
    },
  }),
);
