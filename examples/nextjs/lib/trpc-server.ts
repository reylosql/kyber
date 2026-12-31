import { initTRPC, TRPCError } from "@trpc/server";
import { generator } from "kybersql";
import { z } from "zod";
import { asPerson, type Claims } from "./session";
import type { Note } from "./types";

const t = initTRPC.context<{ claims: Claims | null }>().create();

const signedIn = t.procedure.use(({ ctx, next }) => {
  if (!ctx.claims) throw new TRPCError({ code: "UNAUTHORIZED" });
  return next({ ctx: { claims: ctx.claims, sql: asPerson(ctx.claims) } });
});

export const appRouter = t.router({
  notes: t.router({
    // The conversation on one job, live while its drawer is open.
    onJob: signedIn
      .input(z.object({ jobId: z.uuid() }))
      .subscription(({ input, ctx, signal }) => {
        return generator(
          ctx.sql<Note[]>`
            select id, person_id, body, at from notes where job_id = ${input.jobId} order by at, id
          `,
          { signal },
        );
      }),

    add: signedIn
      .input(z.object({ jobId: z.uuid(), body: z.string().trim().min(1).max(2000) }))
      .mutation(async ({ input, ctx }) => {
        await ctx.sql`
          insert into notes (job_id, person_id, body)
          values (${input.jobId}, ${ctx.claims.sub}, ${input.body})
        `;
      }),
  }),
});

export type AppRouter = typeof appRouter;
