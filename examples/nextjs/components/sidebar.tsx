import { leave } from "@/lib/leave";
import type { Presence } from "@/lib/types";
import { useHome } from "@/lib/use-home";
import { Avatar } from "./avatar";
import { Feed } from "./feed";

type Props = {
  me: string;
  crew: string | null;
  onCrew: (crew: string | null) => void;
  others: Presence[];
};

export function Sidebar({ me, crew, onCrew, others }: Props) {
  const { data: home } = useHome();
  if (!home) return <aside className="hidden md:block" />;

  const self = home.people.find((person) => person.id === me);
  const here = home.people.filter((person) => person.id !== me && others.some((tab) => tab.person_id === person.id));
  const open = home.crews.reduce((sum, c) => sum + c.open, 0);

  return (
    <aside className="flex min-h-0 shrink-0 flex-col gap-6 px-3 pb-4 max-md:contents">
      <nav className="flex gap-1 max-md:overflow-x-auto max-md:px-3 max-md:pb-3 md:flex-col">
        <CrewButton
          name="All crews"
          open={open}
          chosen={crew === null}
          onClick={() => {
            onCrew(null);
          }}
        />
        {home.crews.map((c) => (
          <CrewButton
            key={c.id}
            name={c.name}
            open={c.open}
            tint={`var(--${c.id})`}
            chosen={crew === c.id}
            onClick={() => {
              onCrew(c.id);
            }}
          />
        ))}
      </nav>

      <section className="px-2 max-md:hidden">
        <h2 className="mb-2 font-semibold">On the board now</h2>
        {here.length === 0 && <p className="text-[13px] text-ink-2">Just you.</p>}
        <ul className="flex flex-wrap gap-1.5">
          {here.map((person) => (
            <li key={person.id} className="flex">
              <Avatar person={person} size={28} />
            </li>
          ))}
        </ul>
      </section>

      <Feed />

      <footer className="flex items-center gap-2.5 px-2 max-md:hidden">
        <Avatar person={self} size={32} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-semibold">{self?.name}</span>
          <span className="block truncate text-[13px] text-ink-2">{self?.job}</span>
        </span>
        <form action={leave} className="flex">
          <button className="h-7 rounded px-2 text-[13px] text-ink-2 hover:bg-well">Leave</button>
        </form>
      </footer>
    </aside>
  );
}

type CrewButtonProps = { name: string; open: number; tint?: string; chosen: boolean; onClick: () => void };

function CrewButton({ name, open, tint, chosen, onClick }: CrewButtonProps) {
  return (
    <button
      onClick={onClick}
      aria-pressed={chosen}
      className={`flex h-9 shrink-0 items-center gap-2.5 rounded-md px-2 text-left ${chosen ? "bg-sheet font-semibold" : "hover:bg-well"}`}
    >
      <span className="h-4 w-1.5 rounded-xs" style={{ background: tint ?? "var(--ink)" }} aria-hidden />
      <span className="flex-1">{name}</span>
      <span className="text-[13px] tabular-nums text-ink-2">{open}</span>
    </button>
  );
}
