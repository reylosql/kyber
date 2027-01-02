// The browser's connections (source.ts), with no server and no clock: what a page does in one turn, in every order.
import assert from "node:assert/strict";
import { test } from "node:test";

// Before source.ts is read, which takes the page as it finds it then.
const heard = new Map<string, Set<(e: { persisted?: boolean }) => void>>();
Object.assign(globalThis, {
  addEventListener(event: string, f: () => void, { signal }: { signal: AbortSignal }) {
    if (signal.aborted) return;
    const all = heard.get(event) ?? new Set();
    heard.set(event, all.add(f));
    signal.addEventListener("abort", () => all.delete(f));
  },
});
const { confirm, keyOf, subscribe } = await import("../src/source.ts");

const page = (event: string, e = {}) => [...(heard.get(event) ?? [])].forEach((f) => f(e));
/** What is under way goes as far as it can with the clock where it is. */
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** A request for a live query, and its answer, which this test writes. */
interface Asked {
  url: string;
  open: boolean;
  send(): void;
  lose(): void;
}

test("whatever happens in the turn a page's last reader goes, what reads next is live, a neighbour keeps its connection, and nothing is left", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  // Node's mock loses its order where a timer is given no delay.
  const { setTimeout } = globalThis;
  globalThis.setTimeout = ((f: () => void, ms = 0) => setTimeout(f, ms)) as typeof setTimeout;
  // Put in place by hand: a mock keeps every call, and there are thousands.
  const { fetch } = globalThis;
  const { digest } = crypto.subtle;
  t.after(() => Object.assign(globalThis, { fetch }) && Object.assign(crypto.subtle, { digest }));
  crypto.subtle.digest = async () => new ArrayBuffer(32);
  let asked: Asked[] = [];
  let refusing = false;
  globalThis.fetch = (async (url: string, { signal }: { signal: AbortSignal }) => {
    if (refusing) return new Response(null, { status: 403 });
    let to!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (to = c) });
    const end = (error: unknown) => {
      if (it.open) to.error(error);
      it.open = false;
    };
    const it: Asked = { url, open: true, send: () => it.open && to.enqueue(new TextEncoder().encode("event: value\ndata: [1]\n\n")), lose: () => end(new TypeError("terminated")) };
    signal.addEventListener("abort", () => end(signal.reason));
    asked.push(it);
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }) as typeof globalThis.fetch;

  /** One page: readers of `/page`, and one of `/neighbour`, whose first event is still to come. */
  const open = async (run: number) => {
    const [at, next] = [`http://app/page/${run}`, `http://app/neighbour/${run}`];
    const readers: { stop: () => void; status: string; hears?: (() => void) | undefined }[] = [];
    const waits: { done: boolean }[] = [];
    let came = 0;
    const come = () => {
      came++;
      // One dropped while it is made, by what another hears of it, goes as soon as there is a way to.
      let gone = false;
      const reader: (typeof readers)[number] = { stop: () => void (gone = true), status: "" };
      readers.push(reader);
      reader.stop = subscribe(at, ({ status }) => ((reader.status = status), reader.hears?.()), () => ({}));
      if (gone) reader.stop();
    };
    const go = () => readers.splice(0).forEach((r) => r.stop());
    const of = (url: string) => asked.filter((a) => a.url === url && a.open);
    const neighbour = { status: "", stop: () => {} };
    neighbour.stop = subscribe(next, ({ status }) => void (neighbour.status = status), () => ({}));
    const does = {
      "the last reader goes": go,
      "a reader comes": come,
      "the last reader goes as it hears": () => readers.forEach((r) => (r.hears = go)),
      "the last reader goes as it hears, and another comes": () => readers.forEach((r) => (r.hears = () => (r.hears = undefined, go(), come()))),
      "the network returns": () => page("online"),
      "the page is shown again": () => page("pageshow", { persisted: true }),
      "the neighbour hears": () => of(next).forEach((a) => a.send()),
      "the connection hears": () => of(at).forEach((a) => a.send()),
      "the connection is lost": () => of(at).forEach((a) => a.lose()),
      "a result from now on is asked for": () => {
        if (!readers.length) return;
        const wait = { done: false };
        waits.push(wait);
        void confirm(keyOf(at, {}))!.then(() => (wait.done = true));
      },
    };
    return { at, next, readers, waits, come, came: () => came, go, of, neighbour, does };
  };
  type Page = Awaited<ReturnType<typeof open>>;
  type Step = keyof Page["does"];

  const starts: Record<string, (p: Page) => unknown> = {
    "before its first event": () => {},
    "before its first event, with a result asked for": (p) => p.does["a result from now on is asked for"](),
    live: (p) => p.does["the connection hears"](),
    "waiting to connect again": (p) => p.does["the connection is lost"](),
    refused: async (p) => {
      refusing = true;
      p.does["the connection is lost"]();
      await settle();
      t.mock.timers.tick(300);
      await settle();
      refusing = false;
    },
  };

  let runs = 0;
  /** What goes wrong in a page where these happen in one turn, if anything does. */
  const problem = async (start: string, steps: Step[]): Promise<string | undefined> => {
    asked = [];
    const p = await open(runs++);
    const during = async () => {
      p.come();
      await settle();
      await starts[start]!(p);
      await settle();
      const before = asked.filter((a) => a.url === p.next).length;
      const came = p.came();
      for (const step of steps) {
        p.does[step]();
        await settle();
        if (p.of(p.at).length > 1) return "two connections at once";
      }
      if (!steps.includes("the page is shown again") && asked.filter((a) => a.url === p.next).length !== before) return "the neighbour's connection was made again";
      // The turn ends, and a working server answers. Well before a silent connection is given up, which would hide one never made.
      for (const ms of [250, 250, 500, 1_000, 2_000, 4_000]) {
        for (const url of [p.at, p.next]) p.of(url).forEach((a) => a.send());
        await settle();
        t.mock.timers.tick(ms);
        await settle();
      }
      const refused = start === "refused" && p.came() === came;
      if (!refused && p.readers.some((r) => r.status !== "live")) return `a reader is ${p.readers.map((r) => r.status)}`;
      if (!refused && p.readers.length && p.waits.some((w) => !w.done)) return "a result asked for never came";
      if (p.of(p.at).length !== (p.readers.length && !refused ? 1 : 0)) return `${p.of(p.at).length} connections for ${p.readers.length} readers`;
      return p.neighbour.status === "live" ? undefined : `the neighbour is ${p.neighbour.status}`;
    };
    const ending = async () => {
      p.go();
      p.neighbour.stop();
      t.mock.timers.tick(0);
      await settle();
      const count = asked.length;
      t.mock.timers.tick(60_000);
      await settle();
      return asked.some((a) => a.open) || asked.length !== count ? "a connection outlived its readers" : undefined;
    };
    const threw = (e: Error) => `threw ${e.message}`;
    const [found, left] = [await during().catch(threw), await ending().catch(threw)];
    return found ?? left;
  };

  const spare = await open(runs++);
  spare.neighbour.stop();
  t.mock.timers.tick(0);
  const steps = Object.keys(spare.does) as Step[];
  const problems: string[] = [];
  const began = process.hrtime.bigint();
  for (const start of Object.keys(starts))
    for (const first of steps)
      for (const second of steps)
        for (const third of steps) {
          const found = await problem(start, [first, second, third]);
          if (found) problems.push(`${start}: ${[first, second, third].join(", ")}: ${found}`);
        }
  t.diagnostic(`${runs} turns in ${Number((process.hrtime.bigint() - began) / 1_000_000n)} ms`);
  assert.equal(problems.length, 0, `${problems.length} of ${runs}, such as\n${problems.slice(0, 12).join("\n")}`);
});
