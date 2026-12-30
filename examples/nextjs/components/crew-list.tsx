"use client";

import { useEffect, useRef } from "react";
import { setMember } from "@/lib/actions";
import { useHome } from "@/lib/use-home";
import { toast } from "./toast";

/** Who is on which crew. Unticking someone takes that crew's jobs off their screen at once. */
export function CrewList({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { data: home } = useHome();

  useEffect(() => dialog.current?.showModal(), []);
  if (!home) return null;

  function change(crewId: string, personId: string, member: boolean) {
    setMember(crewId, personId, member).catch(() => toast("That was not saved."));
  }

  return (
    <dialog
      ref={dialog}
      onClose={onClose}
      className="m-auto max-w-[calc(100vw-24px)] overflow-auto rounded-lg bg-sheet p-6 text-ink backdrop:bg-shade"
    >
      <form method="dialog" className="mb-4 flex items-center justify-between">
        <h2 className="slate text-2xl">Crews</h2>
        <button className="-mr-2 h-8 rounded px-2 text-ink-2 hover:bg-well">Close</button>
      </form>
      <table>
        <thead>
          <tr className="text-[13px] text-ink-2">
            <th className="sr-only">Person</th>
            {home.crews.map((crew) => (
              <th key={crew.id} className="w-20 pb-2 font-medium">
                {crew.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {home.people.map((person) => (
            <tr key={person.id} className="border-t border-line">
              <th className="h-10 pr-6 text-left font-medium whitespace-nowrap">{person.name}</th>
              {home.crews.map((crew) => {
                const member = home.members.some((m) => m.crew_id === crew.id && m.person_id === person.id);
                return (
                  <td key={crew.id} className="text-center">
                    <input
                      type="checkbox"
                      checked={member}
                      disabled={person.lead}
                      onChange={(event) => {
                        change(crew.id, person.id, event.target.checked);
                      }}
                      aria-label={`${person.name} in ${crew.name}`}
                      className="size-4 align-middle accent-(--lamp)"
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </dialog>
  );
}
