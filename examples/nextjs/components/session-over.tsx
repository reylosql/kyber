import type { ServedError } from "kybersql/react";
import { leave } from "@/lib/leave";

/** A route answered 4xx, so nothing on the page will update again. */
export function SessionOver({ error }: { error: ServedError }) {
  const signedOut = error.status === 401;
  return (
    <main className="grid h-dvh place-items-center px-6">
      <div className="max-w-sm text-center">
        <h1 className="slate mb-2 text-3xl">{signedOut ? "Your shift timed out" : "The board won't load"}</h1>
        <p className="mb-6 text-ink-2">
          {signedOut ? "Sign in again to pick up where the crew is now." : `The server answered ${error.status}.`}
        </p>
        <form action={leave}>
          <button className="h-10 rounded-md bg-ink px-5 font-semibold text-desk">Sign in</button>
        </form>
      </div>
    </main>
  );
}
