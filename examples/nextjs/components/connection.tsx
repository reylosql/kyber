import type { CollectionStatus } from "@tanstack/react-db";

type Props = {
  home: Live;
  board: CollectionStatus;
  stale: boolean; // The board stays "ready" while its connection is tried again.
  presence: Live;
  className: string;
};
type Live = "connecting" | "live" | "error";

/** Says plainly whether what is on screen is current. */
export function Connection({ home, board, stale, presence, className }: Props) {
  const current = home === "live" && board === "ready" && !stale && presence === "live";
  return (
    <span role="status" className={`flex items-center gap-2 text-[13px] text-ink-2 ${className}`}>
      <span
        className={`size-2 rounded-full ${current ? "bg-live" : "animate-pulse bg-lamp"}`}
        aria-hidden
      />
      {current ? "Live" : "Reconnecting"}
    </span>
  );
}
