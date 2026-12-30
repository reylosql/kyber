"use client";

import { useLiveQuery } from "@tanstack/react-db";
import { useCallback, useEffect, useState } from "react";
import { allJobs } from "@/lib/jobs";
import { leave } from "@/lib/leave";
import { startTabBadge } from "@/lib/tab-badge";
import { TrpcProvider } from "@/lib/trpc";
import { useHome } from "@/lib/use-home";
import { usePresence } from "@/lib/use-presence";
import { Board } from "./board";
import { Connection } from "./connection";
import { CrewList } from "./crew-list";
import { JobDrawer } from "./job-drawer";
import { SessionOver } from "./session-over";
import { Sidebar } from "./sidebar";
import { ToastArea } from "./toast";

export function Callsheet({ me }: { me: string }) {
  const [crew, setCrew] = useState<string | null>(null);
  const [openJob, setOpenJob] = useState<string | null>(null);
  const [editingCrews, setEditingCrews] = useState(false);

  const home = useHome();
  const board = useLiveQuery((q) => {
    return q.from({ job: allJobs }).orderBy(({ job }) => job.rank).orderBy(({ job }) => job.id);
  });
  const open = board.data.find((job) => job.id === openJob); // Not once somebody has struck it.
  const presence = usePresence(open?.id ?? null);

  useEffect(() => {
    return startTabBadge();
  }, []);

  const closeJob = useCallback(() => {
    setOpenJob(null);
  }, []);
  const closeCrews = useCallback(() => {
    setEditingCrews(false);
  }, []);

  if (home.status === "error") return <SessionOver error={home.error} />;

  // A crew you were taken off disappears from the sidebar, so its filter goes too.
  const chosen = home.data?.crews.some((c) => c.id === crew) ? crew : null;
  const shown = board.data.filter((job) => !chosen || job.crew_id === chosen);
  const lead = home.data?.me[0]?.lead;

  return (
    <TrpcProvider>
      <div className="flex h-dvh flex-col md:grid md:grid-cols-[256px_1fr] md:grid-rows-[56px_1fr]">
        <header className="flex h-14 shrink-0 items-center gap-4 px-5 md:col-span-2">
          <h1 className="slate text-xl">Callsheet</h1>
          <span className="hidden text-ink-2 sm:inline">Harbor Lights, day 14 of 32</span>
          {lead && (
            <button
              onClick={() => {
                setEditingCrews(true);
              }}
              className="ml-auto h-8 rounded-md bg-sheet px-3 font-medium hover:bg-well"
            >
              Edit crews
            </button>
          )}
          <Connection className={lead ? "" : "ml-auto"} home={home.status} board={board.status} stale={!!board.health?.hasErrors} presence={presence.status} />
          <form action={leave} className="flex md:hidden">
            <button className="-mr-2 h-8 rounded px-2 text-ink-2">Leave</button>
          </form>
        </header>
        <Sidebar me={me} crew={chosen} onCrew={setCrew} others={presence.others} />
        <Board
          me={me}
          crew={chosen}
          jobs={shown}
          loading={board.isLoading}
          others={presence.others}
          onOpen={setOpenJob}
        />
      </div>
      {open && <JobDrawer key={open.id} job={open} me={me} others={presence.others} onClose={closeJob} />}
      {editingCrews && <CrewList onClose={closeCrews} />}
      <ToastArea />
    </TrpcProvider>
  );
}

export function CallsheetSkeleton() {
  return (
    <div className="flex h-dvh flex-col">
      <header className="flex h-14 items-center px-5">
        <h1 className="slate text-xl">Callsheet</h1>
      </header>
    </div>
  );
}
