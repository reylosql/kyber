"use client";

import { useEffect, useState, type DragEvent, type FormEvent, type ReactNode } from "react";
import { allJobs } from "@/lib/jobs";
import type { Job, Presence, Status } from "@/lib/types";
import { useHome } from "@/lib/use-home";
import { Avatar } from "./avatar";
import { toast } from "./toast";

export const COLUMNS: { status: Status; name: string; empty: string }[] = [
  { status: "todo", name: "To do", empty: "Nothing waiting." },
  { status: "doing", name: "On it", empty: "Nobody has started anything." },
  { status: "done", name: "Wrapped", empty: "Nothing wrapped yet." },
];

type Props = {
  me: string;
  crew: string | null;
  jobs: Job[];
  loading: boolean;
  others: Presence[];
  onOpen: (id: string) => void;
};

export function Board({ me, crew, jobs, loading, others, onOpen }: Props) {
  // Strips that turn up after the board has settled are tinted for a moment. The first ones aren't.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (loading) return;
    const timer = setTimeout(() => setSettled(true), 500);
    return () => {
      clearTimeout(timer);
    };
  }, [loading]);

  return (
    <main className="grid min-h-0 flex-1 auto-rows-max grid-cols-1 gap-3 md:auto-rows-fr overflow-y-auto px-5 pb-5 md:grid-cols-3 md:overflow-hidden md:pl-2">
      {COLUMNS.map((column) => (
        <Column
          key={column.status}
          {...column}
          jobs={jobs.filter((job) => job.status === column.status)}
          loading={loading}
          settled={settled}
          others={others}
          onOpen={onOpen}
        >
          {column.status === "todo" && <AddJob me={me} crew={crew} jobs={jobs} />}
        </Column>
      ))}
    </main>
  );
}

type ColumnProps = {
  status: Status;
  name: string;
  empty: string;
  jobs: Job[];
  loading: boolean;
  settled: boolean;
  others: Presence[];
  onOpen: (id: string) => void;
  children?: ReactNode;
};

function Column({ status, name, empty, jobs, loading, settled, others, onOpen, children }: ColumnProps) {
  const [over, setOver] = useState(false);

  function drop(event: DragEvent, before: Job | null) {
    event.preventDefault();
    event.stopPropagation();
    setOver(false);
    const id = event.dataTransfer.getData("text/plain");
    if (id && id !== before?.id) moveJob(id, status, rankBefore(jobs, before, id));
  }

  return (
    <section
      aria-label={name}
      className={`flex flex-col rounded-lg md:min-h-0 bg-well p-2 ${over ? "outline-2 outline-lamp" : ""}`}
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => {
        setOver(false);
      }}
      onDrop={(event) => {
        drop(event, null);
      }}
    >
      <h2 className="slate flex h-9 shrink-0 items-center justify-between px-2 text-base">
        {name}
        <span className="text-[13px] font-medium tabular-nums text-ink-2">{loading ? "" : jobs.length}</span>
      </h2>
      <ol className="flex-1 space-y-1.5 md:min-h-0 md:overflow-y-auto">
        {loading && [0, 1, 2].map((n) => <li key={n} className="h-16 animate-pulse rounded-md bg-sheet opacity-60" />)}
        {!loading && jobs.length === 0 && <li className="px-2 py-1 text-[13px] text-ink-2">{empty}</li>}
        {jobs.map((job) => (
          <Strip
            key={job.id}
            job={job}
            arriving={settled}
            looking={others.filter((tab) => tab.job_id === job.id)}
            onOpen={onOpen}
            onDrop={(event) => {
              drop(event, job);
            }}
          />
        ))}
      </ol>
      {children}
    </section>
  );
}

type StripProps = {
  job: Job;
  arriving: boolean;
  looking: Presence[];
  onOpen: (id: string) => void;
  onDrop: (event: DragEvent) => void;
};

function Strip({ job, arriving, looking, onOpen, onDrop }: StripProps) {
  const [arrived] = useState(arriving);
  const { data: home } = useHome();
  const person = (id: string | null) => home?.people.find((p) => p.id === id);
  const names = [...new Set(looking.map((tab) => person(tab.person_id)?.name.split(" ")[0]))];

  return (
    <li
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData("text/plain", job.id);
      }}
      onDrop={onDrop}
      className={`relative rounded-md bg-sheet ${arrived ? "arrived" : ""}`}
    >
      <button
        onClick={() => {
          onOpen(job.id);
        }}
        className="flex min-h-16 w-full items-center gap-3 rounded-md py-2.5 pr-3 pl-5 text-left"
      >
        <span
          className="absolute inset-y-2 left-2 w-1.5 rounded-xs"
          style={{ background: `var(--${job.crew_id})` }}
          aria-hidden
        />
        <span className="min-w-0 flex-1">
          <span className={`block leading-[19px] ${job.status === "done" ? "text-ink-2" : "font-medium"}`}>{job.title}</span>
          {(job.urgent || names.length > 0) && (
            <span className="mt-0.5 flex gap-3 text-[13px] leading-[18px]">
              {job.urgent && job.status !== "done" && <span className="font-semibold text-lamp">Urgent</span>}
              {names.length > 0 && <span className="truncate text-ink-2">{names.join(", ")} looking</span>}
            </span>
          )}
        </span>
        {job.owner_id && <Avatar person={person(job.owner_id)} size={26} />}
      </button>
    </li>
  );
}

function AddJob({ me, crew, jobs }: { me: string; crew: string | null; jobs: Job[] }) {
  const { data: home } = useHome();
  const [title, setTitle] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const crews = home?.crews ?? [];
  const into = crew ?? (crews.some((c) => c.id === picked) ? picked : crews[0]?.id);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || !into) return;
    const last = jobs.reduce((max, job) => Math.max(max, job.rank), 0);
    const write = allJobs.insert({
      id: crypto.randomUUID(),
      crew_id: into,
      title: title.trim(),
      status: "todo",
      rank: last + 1,
      owner_id: me,
      urgent: false,
    });
    write.when("settled").catch(() => toast("That job was not added. Try again."));
    setTitle("");
  }

  return (
    <form onSubmit={submit} className="mt-2 flex h-10 shrink-0 items-center rounded-md bg-sheet pr-1.5 pl-3">
      <input
        value={title}
        onChange={(event) => {
          setTitle(event.target.value);
        }}
        placeholder="Add a job"
        aria-label="New job"
        maxLength={200}
        className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-ink-3"
      />
      {!crew && crews.length > 1 && (
        <select
          value={into ?? ""}
          onChange={(event) => {
            setPicked(event.target.value);
          }}
          aria-label="Crew"
          className="h-7 rounded bg-transparent text-[13px] text-ink-2"
        >
          {crews.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      )}
    </form>
  );
}

/** A rank that puts a job just above `before`, or last where there is none. */
function rankBefore(jobs: Job[], before: Job | null, moving: string) {
  const rest = jobs.filter((job) => job.id !== moving);
  if (!before) return (rest.at(-1)?.rank ?? 0) + 1;
  const at = rest.findIndex((job) => job.id === before.id);
  const above = rest[at - 1]?.rank ?? before.rank - 2;
  return (above + before.rank) / 2;
}

function moveJob(id: string, status: Status, rank: number) {
  const write = allJobs.update(id, (job) => {
    job.status = status;
    job.rank = rank;
  });
  write.when("settled").catch(() => toast("That move was not saved, so the job went back."));
}
