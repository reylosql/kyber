import { useHome } from "@/lib/use-home";

/** The last things that happened in your crews, whoever or whatever did them. */
export function Feed() {
  const { data: home } = useHome();
  if (!home) return null;

  return (
    <section className="flex min-h-0 flex-1 flex-col px-2 max-md:hidden">
      <h2 className="mb-2 font-semibold">Lately</h2>
      <ol
        className="min-h-0 flex-1 space-y-2.5 overflow-y-auto pb-6 text-[13px] leading-[18px]"
        style={{ maskImage: "linear-gradient(#000 calc(100% - 28px), transparent)" }}
      >
        {home.activity.length === 0 && <li className="text-ink-2">Nothing yet today.</li>}
        {home.activity.map((item) => {
          const person = home.people.find((p) => p.id === item.person_id);
          return (
            <li key={item.id} className="text-ink-2">
              <span className="font-semibold text-ink">{person?.name.split(" ")[0] ?? "Production office"}</span>{" "}
              {item.verb} {item.title}
              <time className="ml-1.5 whitespace-nowrap text-ink-3 tabular-nums" dateTime={item.at}>
                {new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </time>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
