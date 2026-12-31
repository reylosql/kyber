import type { Person } from "@/lib/types";

/** A color of their own, the same on every screen, dark enough for white initials. */
function toneOf(id: string) {
  let hash = 0;
  for (const letter of id) hash = (hash * 37 + letter.charCodeAt(0)) >>> 0;
  return `oklch(0.47 0.11 ${hash % 360})`;
}

export function Avatar({ person, size = 24, title }: { person: Person | undefined; size?: number; title?: string }) {
  const initials = person ? person.name.split(" ").map((word) => word[0]).join("") : "?";
  return (
    <span
      title={title ?? person?.name}
      className="inline-grid shrink-0 place-items-center rounded-full font-semibold text-white"
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.4),
        lineHeight: 1,
        background: person ? toneOf(person.id) : "#6b757b",
      }}
    >
      {initials}
    </span>
  );
}
