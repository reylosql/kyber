"use client";

import { useMutation } from "@tanstack/react-query";
import { useSubscription } from "@trpc/tanstack-react-query";
import { useEffect, useState, type FormEvent } from "react";
import { allJobs } from "@/lib/jobs";
import { useTRPC } from "@/lib/trpc";
import type { Job, Presence } from "@/lib/types";
import { useHome } from "@/lib/use-home";
import { Avatar } from "./avatar";
import { COLUMNS } from "./board";
import { toast } from "./toast";

type Props = { job: Job; me: string; others: Presence[]; onClose: () => void };

export function JobDrawer({ job, me, others, onClose }: Props) {
  const { data: home } = useHome();
  const [title, setTitle] = useState<string | null>(null);
  const crew = home?.crews.find((c) => c.id === job.crew_id);
  const crewmates = home?.people.filter((p) => {
    return home.members.some((m) => m.crew_id === job.crew_id && m.person_id === p.id);
  });
  const looking = home?.people.filter((p) => {
    return p.id !== me && others.some((tab) => tab.job_id === job.id && tab.person_id === p.id);
  });

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  function change(edit: (draft: Job) => void) {
    const write = allJobs.update(job.id, edit);
    write.when("settled").catch(() => toast("That change was not saved, so it was undone."));
  }

  function saveTitle() {
    const next = title?.trim();
    setTitle(null);
    if (next && next !== job.title) {
      change((draft) => {
        draft.title = next;
      });
    }
  }

  function strike() {
    onClose();
    const write = allJobs.delete(job.id);
    write.when("settled").catch(() => toast("That job was not struck, so it is back."));
  }

  return (
    <>
      <div className="fixed inset-0 z-10 bg-shade" onClick={onClose} aria-hidden />
      <aside
        role="dialog"
        aria-label={job.title}
        className="fixed inset-y-0 right-0 z-20 flex w-full max-w-[440px] flex-col bg-sheet"
      >
        <header className="flex h-14 shrink-0 items-center gap-2.5 px-6">
          <span className="h-4 w-1.5 rounded-xs" style={{ background: `var(--${job.crew_id})` }} aria-hidden />
          <span>{crew?.name}</span>
          <button onClick={onClose} className="-mr-2 ml-auto h-8 rounded px-2 text-ink-2 hover:bg-well">
            Close
          </button>
        </header>

        <div className="shrink-0 px-6 pb-5">
          <textarea
            value={title ?? job.title}
            onChange={(event) => {
              setTitle(event.target.value);
            }}
            onBlur={saveTitle}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
            rows={2}
            maxLength={200}
            aria-label="Title"
            className="slate -mx-2 mb-4 block w-[calc(100%+16px)] resize-none rounded px-2 py-1 text-2xl leading-7 hover:bg-well"
          />
          <div className="mb-3 grid grid-cols-3 gap-1 rounded-md bg-well p-1" role="radiogroup" aria-label="Status">
            {COLUMNS.map((column) => (
              <button
                key={column.status}
                role="radio"
                aria-checked={job.status === column.status}
                onClick={() => {
                  change((draft) => {
                    draft.status = column.status;
                  });
                }}
                className={`h-8 rounded ${job.status === column.status ? "bg-sheet font-semibold" : "text-ink-2"}`}
              >
                {column.name}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-4">
            <select
              aria-label="Owner"
              value={job.owner_id ?? ""}
              onChange={(event) => {
                const owner = event.target.value || null;
                change((draft) => {
                  draft.owner_id = owner;
                });
              }}
              className="h-9 min-w-0 flex-1 rounded-md border border-line bg-sheet px-2"
            >
              <option value="">Nobody yet</option>
              {crewmates?.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={job.urgent}
                onChange={(event) => {
                  const urgent = event.target.checked;
                  change((draft) => {
                    draft.urgent = urgent;
                  });
                }}
                className="size-4 accent-(--lamp)"
              />
              Urgent
            </label>
            <button onClick={strike} className="h-8 rounded px-2 text-lamp hover:bg-well">
              Strike
            </button>
          </div>
          {looking && looking.length > 0 && (
            <p className="mt-3 text-[13px] text-ink-2">
              {looking.map((p) => p.name.split(" ")[0]).join(" and ")} {looking.length > 1 ? "are" : "is"} here too.
            </p>
          )}
        </div>

        <Notes jobId={job.id} me={me} />
      </aside>
    </>
  );
}

function Notes({ jobId, me }: { jobId: string; me: string }) {
  const trpc = useTRPC();
  const { data: home } = useHome();
  const [body, setBody] = useState("");
  const { data: notes, status, error, reset } = useSubscription(trpc.notes.onJob.subscriptionOptions({ jobId }));
  const add = useMutation(trpc.notes.add.mutationOptions());

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!body.trim()) return;
    const text = body;
    setBody("");
    add.mutate(
      { jobId, body: text },
      {
        onError: () => {
          setBody(text);
          toast("That note was not sent.");
        },
      },
    );
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col border-t border-line">
      <ol className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5" aria-label="Notes">
        {status === "error" && (
          <li>
            Notes stopped: {error.message}{" "}
            <button onClick={reset} className="font-semibold underline">
              Try again
            </button>
          </li>
        )}
        {!notes && status !== "error" && <li className="text-ink-2">Loading notes</li>}
        {notes?.length === 0 && <li className="text-ink-2">No notes yet.</li>}
        {notes?.map((note) => {
          const person = home?.people.find((p) => p.id === note.person_id);
          return (
            <li key={note.id} className="flex gap-3">
              <Avatar person={person} size={28} />
              <div className="min-w-0 flex-1">
                <p className="text-[13px] text-ink-2">
                  <span className="font-semibold text-ink">{note.person_id === me ? "You" : (person?.name ?? "Production office")}</span>{" "}
                  <time className="tabular-nums" dateTime={note.at}>
                    {new Date(note.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </time>
                </p>
                <p className="break-words whitespace-pre-wrap">{note.body}</p>
              </div>
            </li>
          );
        })}
      </ol>
      <form onSubmit={submit} className="flex shrink-0 gap-2 border-t border-line p-4">
        <input
          value={body}
          onChange={(event) => {
            setBody(event.target.value);
          }}
          placeholder="Write a note"
          aria-label="Note"
          maxLength={2000}
          className="h-10 min-w-0 flex-1 rounded-md bg-well px-3 placeholder:text-ink-3"
        />
        <button className="h-10 rounded-md bg-ink px-4 font-semibold text-desk">Send</button>
      </form>
    </section>
  );
}
