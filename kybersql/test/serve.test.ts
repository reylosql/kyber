// `sse()`, `websocket()` and `generator()`, and what reads the first two in a browser (serve.ts, browser.ts, react.ts), end to end: a query's
// result over a fetch Response, a Node response and a WebSocket, held to what Postgres returns after
// every change, through lost connections, slow readers and a server's restart; whom it runs as; and
// what it leaves behind. A database of its own, kyber_test_serve.
import assert from "node:assert/strict";
import http from "node:http";
import { registerHooks } from "node:module";
import net, { type AddressInfo } from "node:net";
import { after, afterEach, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { asc, eq } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { WebSocketServer } from "ws";
import { watch, type LiveState, type ServedError } from "../src/browser.ts";
import { live as drizzled } from "../src/drizzle.ts";
import postgres, { generator, sse, websocket, type Sql, type StandardQueryV1 } from "../src/index.ts";
import { faults, tap } from "../src/live.ts";
import { Postgres } from "./reference/index.ts";
import { collect, dropWithWorker, liveSkip, randomFrom, relay, restartWorker, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);
const name = "kyber_test_serve";
const db = url ? Object.assign(new URL(url), { pathname: `/${name}` }).href : "";

type Todo = { id: number; title: string; owner: string };

/** The frames of a response's body, in order. */
function framesOf(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  const ready: [string, any][] = [];
  return {
    async next(): Promise<[string, any] | undefined> {
      while (!ready.length) {
        const { value, done } = await reader.read();
        if (done) return undefined;
        const blocks = (rest + decoder.decode(value, { stream: true })).split("\n\n");
        rest = blocks.pop()!;
        for (const block of blocks) {
          const [, event, data] = /^event: (.*)\ndata: ([^\n]*)$/.exec(block) ?? [];
          if (event) ready.push([event, JSON.parse(data!)]);
        }
      }
      return ready.shift();
    },
    cancel: () => reader.cancel(),
  };
}

async function until(what: () => boolean | Promise<boolean>, message: string): Promise<void> {
  for (let t = 0; t < 1000; t++) {
    if (await what()) return;
    await sleep(10);
  }
  assert.fail(message);
}

test("the first result of several queries waits for those behind the last to open, once", async () => {
  /** A live query that opens with `data`, and has `now` once it has caught up. */
  const lives: Record<string, { data: unknown[]; status: string; [tap]: boolean; subscription: object; caughtUp: number; sync(): Promise<void>; close(): Promise<void> }> = {};
  const opens = (name: string, data: unknown[], now = data): StandardQueryV1<undefined, unknown[], "postgres"> => {
    const live = (lives[name] ??= { data, status: "live", [tap]: true, subscription: {}, caughtUp: 0, async sync() { live.caughtUp++, (live.data = now); }, async close() {} });
    return { "~standard": { version: 1, vendor: "test", query: { dialect: "postgres", text: name, ordered: true, cardinality: "many", encode: () => [], decode: (rows) => [...rows] } } };
  };
  const client = Object.assign(() => {}, { watch: async (q: ReturnType<typeof opens>) => lives[q["~standard"].query.text] as never });
  const served = async (queries: Record<string, ReturnType<typeof opens>>, options = {}) => {
    const sent: string[] = [];
    await websocket({ readyState: 1, close() {}, send: (m) => sent.push(m) }, client, queries, options);
    assert.equal(sent.length, 1);
    return JSON.parse(sent[0]!).data;
  };
  // A commit wrote 1 to both after `todos` was first read, and before `lists` was.
  const both = { todos: opens("todos", [], [1]), lists: opens("lists", [1]) };
  assert.deepEqual(await served(both), { todos: [1], lists: [1] });
  assert.deepEqual([lives.todos!.caughtUp, lives.lists!.caughtUp], [1, 1]);
  await served(both);
  assert.equal(lives.todos!.caughtUp, 1, "queries that have been together stay so, whoever else comes");
  await served({ ...both, more: opens("more", [1]) });
  assert.equal(lives.todos!.caughtUp, 2, "a query that opens later may be ahead of them");
  assert.deepEqual(await served({ slow: opens("slow", [], [1]), other: opens("other", [1]) }, { throttle: 100 }), { slow: [], other: [1] }, "throttled, each has ticks of its own");
});

test("a client of another version, which would never say what changes, is refused", async () => {
  let closed = 0;
  const query = { "~standard": { version: 1, vendor: "test", query: { dialect: "postgres", text: "", ordered: true, cardinality: "many", encode: () => [], decode: (rows) => [...rows] } } } satisfies StandardQueryV1<undefined, unknown[], "postgres">;
  const client = Object.assign(() => {}, { watch: async () => ({ data: [], close: async () => void closed++ }) as never });
  const versions = { name: "TypeError", message: /another version of kybersql/ };
  await assert.rejects(sse(new Request("http://app/"), client, query), versions);
  await assert.rejects(generator(client, query).next(), versions);
  const heard: unknown[] = [];
  let refused: number | undefined;
  await websocket({ readyState: 1, send: () => {}, close: (code) => void (refused = code) }, client, query, undefined, { onError: (e) => heard.push(e) });
  await until(() => heard.length === 1, "onError hears it");
  assert.match(String(heard[0]), versions.message);
  assert.equal(refused, 1011);
  assert.equal(closed, 3);
});

describe("serve", { skip }, () => {
  const admin = new Postgres(url!, { max: 1 });
  let sql: Sql;
  const request = (headers: Record<string, string> = {}, signal?: AbortSignal) => new Request("http://app/todos", { headers, ...(signal && { signal }) });
  const todos = () => sql<Todo[]>`select id, title, owner from todos order by id`;
  const fresh = async () => JSON.parse(JSON.stringify(await todos()));
  const subscriptions = async () => JSON.parse((await sql<{ s: string }[]>`select kyber.server() as s`)[0]!.s).subscriptions as number;
  /** Every live query the test served has ended in the server too. */
  const nothingLeft = () => until(async () => (await subscriptions()) === 0, "a live query outlived the browser it was served to");

  /** What a generator gives next, which is never long in coming. */
  const soon = <T>(next: Promise<T>): Promise<T> => Promise.race([next, sleep(5000).then(() => assert.fail("the generator said nothing"))]);

  /** A Node server for one test, and its sockets, to cut. */
  const servers: http.Server[] = [];
  const listen = async (handler: http.RequestListener, port = 0) => {
    const server = http.createServer(handler).listen(port, "127.0.0.1");
    servers.push(server);
    await new Promise((resolve) => server.once("listening", resolve));
    return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };

  before(async () => {
    await dropWithWorker(admin, name);
    await admin.query(`create database ${name}`);
    sql = postgres(db, { onnotice: () => {} });
    await sql`create extension kyber`;
    await sql`create table todos (id int primary key, title text not null, owner text not null default current_user)`;
    await sql`do $$ begin if not exists (select from pg_roles where rolname = 'kyber_test_serve_user') then create role kyber_test_serve_user; end if; end $$`;
    await sql`grant select on todos to kyber_test_serve_user`;
    await sql`create table lists (id int primary key, name text not null)`;
    await sql`alter table todos enable row level security`;
    await sql`create policy mine on todos for select to kyber_test_serve_user using (owner = current_setting('app.user', true))`;
  });
  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections();
      s.close();
    }
    await nothingLeft();
    await sql`delete from todos`;
    await sql`delete from lists`;
  });
  after(async () => {
    await sql.end();
    await dropWithWorker(admin, name);
    await admin.query("drop role if exists kyber_test_serve_user");
    await admin.end();
  });

  test("a Request is answered with the result, then each change", async () => {
    await sql`insert into todos values (1, 'a', 'ada'), (2, 'b', 'ada')`;
    const response = await sse(request(), todos());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    const frames = framesOf(response);
    assert.deepEqual(await frames.next(), ["value", [{ id: 1, title: "a", owner: "ada" }, { id: 2, title: "b", owner: "ada" }]]);
    const [{ xid }] = (await sql`with w as (insert into todos values (3, 'c', 'ada')) select pg_current_xact_id()::text as xid`) as unknown as [{ xid: string }];
    assert.deepEqual(await frames.next(), ["changes", { events: [{ kind: "added", newIndex: 2, row: { id: 3, title: "c", owner: "ada" } }], txids: [xid] }]);
    await sql`delete from todos where id = 1`;
    assert.deepEqual((await frames.next())![1].events, [{ kind: "removed", oldIndex: 0 }]);
    await frames.cancel();
  });

  test("a request aborted while its query opens, or later, leaves nothing", async () => {
    const early = new AbortController();
    const opening = sse(request({}, early.signal), todos());
    early.abort();
    await (await opening).body!.cancel().catch(() => {});
    const late = new AbortController();
    const frames = framesOf(await sse(request({}, late.signal), todos()));
    await frames.next();
    late.abort();
    assert.equal(await frames.next(), undefined);
    const gone = AbortSignal.abort();
    await sse(request({}, gone), todos());
    // One of several still opening.
    const several = new AbortController();
    await sql`insert into todos values (1, 'a', 'ada')`;
    const slow = sql`select count(*)::int as n from todos, generate_series(1, 2000000)`;
    const both = sse(request({}, several.signal), { todos: todos(), slow });
    await sleep(40);
    several.abort();
    await both;
  });

  test("a browser that goes is heard, though nothing else keeps its request", async () => {
    const browser = new AbortController();
    const frames = framesOf(await sse(request({}, browser.signal), todos()));
    await frames.next();
    // As between a handler's return and the browser's going, which can be hours.
    for (let i = 0; i < 5; i++) {
      collect();
      await sleep(5);
    }
    browser.abort();
    assert.equal(await Promise.race([frames.next(), sleep(5000).then(() => "nothing")]), undefined);
  });

  test("a query that cannot start is the handler's to answer, and nobody else's to read", async () => {
    await assert.rejects(sse(request(), sql`select * from no_such_table`), { code: "42P01" });
    const heard: unknown[] = [];
    const { base } = await listen((_, res) => sse(res, sql`select * from no_such_table`, { onError: (e) => heard.push(e) }));
    const response = await fetch(base);
    assert.equal(response.status, 500);
    assert.equal(await response.text(), "");
    assert.equal((heard[0] as { code: string }).code, "42P01");
    await assert.rejects(sse({} as never, todos()), /sse\(\) takes a fetch Request or a Node ServerResponse/);
    await assert.rejects(sql.begin((tx) => sse(request(), tx`select 1` as unknown as ReturnType<typeof todos>)), /cannot start inside a transaction/);
  });

  test("a HEAD gets the headers and no live query", async () => {
    const { base } = await listen((_, res) => sse(res, todos()));
    assert.equal((await fetch(base, { method: "HEAD" })).headers.get("content-type"), "text/event-stream");
    assert.equal((await sse(new Request("http://app/", { method: "HEAD" }), todos())).body, null);
  });

  test("a browser that comes back with the result it holds is not sent it again", async () => {
    await sql`insert into todos values (1, 'a — ü', 'ada')`;
    const { HAVE } = await import("../src/wire.ts");
    const { createHash } = await import("node:crypto");
    const accept = `text/event-stream, ${HAVE}` + createHash("sha256").update(JSON.stringify(await fresh())).digest("hex");
    const same = framesOf(await sse(request({ accept }), todos()));
    assert.deepEqual(await same.next(), ["ok", {}]);
    await sql`insert into todos values (2, 'b', 'ada')`;
    assert.equal((await same.next())![0], "changes");
    await same.cancel();
    const changed = framesOf(await sse(request({ accept }), todos()));
    assert.equal((await changed.next())![0], "value");
    await changed.cancel();
  });

  test("every viewer of a query is served by one live query, and leaves alone", async () => {
    await sql`insert into todos values (1, 'a', 'ada')`;
    const viewers = await Promise.all(Array.from({ length: 20 }, async () => framesOf(await sse(request(), todos()))));
    for (const v of viewers) assert.equal((await v.next())![0], "value");
    assert.equal(await subscriptions(), 1);
    await sql`insert into todos values (2, 'b', 'ada')`;
    for (const v of viewers) assert.equal((await v.next())![1].events.length, 1);
    // One that comes later starts from every commit before it came.
    await sql`insert into todos values (3, 'c', 'ada')`;
    const late = framesOf(await sse(request(), todos()));
    assert.equal((await late.next())![1].length, 3);
    await Promise.all(viewers.map((v) => v.cancel()));
    await sql`insert into todos values (4, 'd', 'ada')`;
    assert.equal((await late.next())![1].events[0].row.id, 4);
    await late.cancel();
  });

  test("a viewer whose connection throws is dropped, and the others go on", async () => {
    let thrown = 0;
    const broken = { readyState: 1, close() {}, send() { if (thrown++) throw new Error("gone"); } };
    await websocket(broken, todos());
    const frames = framesOf(await sse(request(), todos()));
    await frames.next();
    for (const id of [1, 2]) {
      await sql`insert into todos values (${id}, 'a', 'ada')`;
      assert.equal((await frames.next())![1].events[0].row.id, id);
    }
    assert.equal(thrown, 2, "sent the result, then one change that threw");
    await frames.cancel();
  });

  test("a live query that ends by an error says so once, whoever sees it, and is asked for again", async () => {
    const warned: Error[] = [];
    const hear = (w: Error) => warned.push(w);
    process.on("warning", hear);
    await sql`create table brief (id int primary key)`;
    const query = () => sql<{ id: number }[]>`select id from brief order by id`;
    const { base } = await listen((_, res) => sse(res, query()));
    const states: LiveState<{ id: number }[]>[] = [];
    let rows: { id: number }[] = [];
    const stop = watch<{ id: number }[]>(base, (r) => (rows = r), { onStatus: (s) => states.push(s) });
    const frames = framesOf(await sse(request(), query()));
    await until(() => states.length === 1, "it is live");
    await sql`drop table brief`;
    assert.equal((await frames.next())![0], "value");
    assert.equal((await frames.next())![1].code, "42P01");
    await until(() => states.length > 2, "the browser heard why");
    assert.equal(states[1]!.status, "connecting");
    assert.equal(states[1]!.error!.code, "42P01");
    assert.equal(states[2]!.error!.status, 500);
    assert.equal(states[2]!.error!.code, "42P01", "why it ended is still said while it cannot start again");
    await sql`create table brief (id int primary key)`;
    await sql`insert into brief values (1)`;
    await until(() => rows.length === 1, "it came back with the table");
    assert.equal(states.at(-1)!.status, "live");
    process.off("warning", hear);
    assert.ok(warned.some((w) => /served live query ended/.test(w.message)));
    stop();
    await nothingLeft();
    await sql`drop table brief`;
  });

  test("several queries are one object, and what a commit changed of them is one event", async () => {
    await sql`insert into todos values (1, 'a', 'ada')`;
    const response = await sse(request(), { todos: todos(), again: todos(), count: sql<{ n: number }[]>`select count(*)::int as n from todos` });
    const frames = framesOf(response);
    assert.deepEqual(await frames.next(), ["value", { todos: await fresh(), again: await fresh(), count: [{ n: 1 }] }]);
    await sql`insert into todos values (2, 'b', 'ada')`;
    const [event, changes] = (await frames.next())!;
    assert.equal(event, "changes");
    assert.deepEqual(changes.map((c: { at: string }) => c.at).sort(), ["again", "count", "todos"]);
    // One that changes one of them names it alone.
    await sql`update todos set title = 'c' where id = 2`;
    assert.deepEqual((await frames.next())![1].map((c: { at: string }) => c.at).sort(), ["again", "todos"]);
    await frames.cancel();
    await assert.rejects(sse(request(), { todos: todos(), bad: sql`select * from no_such_table` }), { code: "42P01" });
    await assert.rejects(sse(request(), {}), /is a query, or an object of queries/);
  });

  // Each list has one todo, which one transaction writes with it: a result with one and not the other is none that Postgres ever held.
  type Home = { todos: Todo[]; lists: { id: number; name: string }[] };
  const home = () => ({ todos: todos(), lists: sql<Home["lists"]>`select id, name from lists order by id` });
  /** Transactions that write both tables: a list and its todo made, renamed and deleted. Returns their ids, in order. */
  const writeBoth = async (rounds: number, each?: (round: number) => unknown): Promise<string[]> => {
    const txids: string[] = [];
    for (let i = 1; i <= rounds; i++) {
      await sql.begin(async (tx) => {
        await tx`insert into lists values (${i}, ${`list ${i} — ü`})`;
        await tx`insert into todos values (${i}, ${`todo ${i} — ü`}, 'ada')`;
        if (i % 3 === 0) {
          await tx`delete from todos where id = ${i - 1}`;
          await tx`delete from lists where id = ${i - 1}`;
        }
        txids.push((await tx<{ x: string }[]>`select pg_current_xact_id()::text as x`)[0]!.x);
      });
      await each?.(i);
    }
    return txids;
  };
  /** The ids each table holds after the first `n` of them. */
  const held = (n: number) => Array.from({ length: n }, (_, i) => i + 1).filter((id) => id % 3 !== 2 || id === n);

  for (const over of ["a WebSocket", "server-sent events, however the network splits them"])
    test(`a browser never holds part of a commit that changed several queries, over ${over}`, async (t) => {
      let cut = () => {};
      let at = "http://app/home";
      if (over === "a WebSocket") {
        const { server, base } = await listen((_, res) => res.end());
        const sockets = new WebSocketServer({ server });
        t.after(() => sockets.close());
        sockets.on("connection", (ws) => void websocket(ws, home()));
        cut = () => sockets.clients.forEach((ws) => ws.terminate());
        at = base.replace("http", "ws");
      } else {
        // Sixteen bytes to a read, so that every frame is split, and no two are read together.
        t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => {
          const response = await sse(new Request(at, init), home());
          const split = new TransformStream<Uint8Array, Uint8Array>({
            start: (to) => void (cut = () => to.error(new TypeError("terminated"))),
            async transform(chunk, to) {
              for (let i = 0; i < chunk.length; i += 16) {
                to.enqueue(chunk.subarray(i, i + 16));
                await new Promise((resolve) => setImmediate(resolve));
              }
            },
          });
          return new Response(response.body!.pipeThrough(split), { headers: response.headers });
        });
      }
      // The commits whose two results the worker published apart, as it does where one takes it past a batch's 50 ms (docs/design.md).
      const apart = new Set<string>();
      const publications = new Map<string, number>();
      let publication = 0;
      faults.body = (_, body) => {
        for (const x of (body.txids as string[] | undefined) ?? []) {
          if ((publications.get(x) ?? publication) !== publication) apart.add(x);
          publications.set(x, publication);
        }
        if (body.continues !== true) publication++;
        return body;
      };
      t.after(() => void (faults.body = undefined));
      const seen: Home[] = [];
      const states: string[] = [];
      let txids: string[];
      const stop = watch<Home>(at, (home) => seen.push(home), { onStatus: (s) => states.push(s.status) });
      try {
        await until(() => seen.length === 1, "no result");
        txids = await writeBoth(60, async (i) => {
          // Each of the first by itself, then as they come.
          if (i <= 20) await until(() => seen.at(-1)!.lists.at(-1)?.id === i, "a commit was not shown");
          if (i % 20) return;
          cut();
          await until(() => states.at(-1) === "connecting", "a lost connection was not noticed");
          // After the second, commits go on while it is away.
          if (i === 20) await until(() => states.at(-1) === "live", "the browser did not come back");
        });
        const want = JSON.stringify({ todos: await fresh(), lists: await home().lists });
        await until(() => JSON.stringify(seen.at(-1)) === want, "the browser did not converge");
      } finally {
        stop();
      }
      for (const { todos, lists } of seen) {
        const [a, b] = [todos.at(-1)?.id ?? 0, lists.at(-1)?.id ?? 0];
        assert.deepEqual([todos.map((t) => t.id), lists.map((l) => l.id)], [held(a), held(b)], "each is its table as some commit left it");
        for (const x of txids.slice(Math.min(a, b), Math.max(a, b))) assert.ok(apart.has(x), "a todo without its list, or a list without its todo, which the worker published together");
      }
    });

  test("viewers of several queries, and of one of them, are each sent their own, its bytes made once", async () => {
    /** A Node response that keeps each chunk it is written, by reference. */
    const response = () => {
      const chunks: Uint8Array[] = [];
      let close = () => {};
      const to = { headersSent: false, writableLength: 0, writeHead: () => (to.headersSent = true), write: (c: Uint8Array) => (chunks.push(c), true), end() {}, on: (_: "close", f: () => void) => (close = f) };
      return { to, chunks, close: () => close(), data: (i: number) => JSON.parse(/^data: (.*)$/m.exec(new TextDecoder().decode(chunks[i]))![1]!) };
    };
    const viewers = [home(), home(), { lists: home().lists, tasks: todos() }].map((queries) => ({ queries, ...response() }));
    const alone = [response(), response()];
    for (const v of viewers) await sse(v.to, v.queries as ReturnType<typeof home>);
    for (const v of alone) await sse(v.to, todos());
    await writeBoth(1);
    const all = [...viewers, ...alone];
    await until(() => all.every((v) => v.chunks.length === 2), "each hears of the commit, once");
    const names = (v: (typeof all)[number]) => v.data(1).map((c: { at: string }) => c.at).sort();
    assert.deepEqual(viewers.map(names), [["lists", "todos"], ["lists", "todos"], ["lists", "tasks"]]);
    assert.equal(viewers[0]!.chunks[1], viewers[1]!.chunks[1], "one frame for both");
    assert.deepEqual(Object.keys(alone[0]!.data(1)), ["events", "txids"], "a query served alone is sent its own changes, and no name");
    assert.equal(alone[0]!.chunks[1], alone[1]!.chunks[1]);
    for (const v of all) v.close();
  });

  test("a browser of several queries that falls behind misses whole commits, and catches up with a whole result", async () => {
    let queued = 0;
    const data: unknown[][] = [];
    // Each message fills what it may leave unread, so that the next, whatever it holds, is one too many.
    const slow = { readyState: 1, close() {}, getBufferedAmount: () => queued, send: (m: string) => (data.push(Object.values(JSON.parse(m))), (queued = 8 * 1024 * 1024)) };
    await websocket(slow, home());
    try {
      queued = 0;
      const watchers = [await home().todos.watch(), await home().lists.watch()];
      // Each commit delivered to both before the next is made, as the worker may take several made together at once.
      await writeBoth(3, () => Promise.all(watchers.map((w) => w.sync())));
      for (const w of watchers) await w.close();
      assert.equal(data.length, 2, "the result, and the first commit it had room for");
      assert.deepEqual((data[1] as [string, { at: string }[]])[1].map((c) => c.at).sort(), ["lists", "todos"]);
      queued = 0;
      await until(() => data.length === 3, "it was not caught up");
      assert.deepEqual(data[2], ["value", JSON.parse(JSON.stringify({ todos: await todos(), lists: await home().lists }))]);
    } finally {
      slow.readyState = 3;
      queued = 0;
      await sql`insert into todos values (9, 'i', 'ada')`;
    }
  });

  test("an identity is served its own rows, until its deadline", async () => {
    await sql`insert into todos values (1, 'a', 'ada'), (2, 'b', 'bob')`;
    const as = (user: string, expiresAt?: Date) => sql.as({ role: "kyber_test_serve_user", settings: { "app.user": user }, ...(expiresAt && { expiresAt }) });
    const query = (s: Sql) => s<Todo[]>`select id, title, owner from todos order by id`;
    const ada = framesOf(await sse(request(), query(as("ada"))));
    const bob = framesOf(await sse(request(), query(as("bob"))));
    assert.deepEqual((await ada.next())![1].map((t: Todo) => t.id), [1]);
    assert.deepEqual((await bob.next())![1].map((t: Todo) => t.id), [2]);
    await sql`insert into todos values (3, 'c', 'ada')`;
    await sql`insert into todos values (4, 'd', 'bob')`;
    assert.equal((await ada.next())![1].events[0].row.id, 3);
    assert.equal((await bob.next())![1].events[0].row.id, 4, "bob is never sent ada's row");
    await Promise.all([ada.cancel(), bob.cancel()]);

    const heard: unknown[] = [];
    const brief = framesOf(await sse(request(), query(as("ada", new Date(Date.now() + 700))), { onError: (e) => heard.push(e) }));
    assert.equal((await brief.next())![0], "value");
    assert.deepEqual(await brief.next(), ["error", { code: "28000" }], "its code, and not its message");
    assert.equal(await brief.next(), undefined);
    assert.equal((heard[0] as { code: string }).code, "28000");
  });

  test("another library's query, a Standard Query and one value are served", async () => {
    await sql`insert into todos values (1, 'a', 'ada')`;
    const table = pgTable("todos", { id: integer().primaryKey(), title: text().notNull() });
    const orm = framesOf(await sse(request(), sql, drizzled(drizzle({ client: sql as never }).select().from(table).orderBy(asc(table.id)))));
    assert.deepEqual(await orm.next(), ["value", [{ id: 1, title: "a" }]]);
    await orm.cancel();

    const one: StandardQueryV1<{ id: number }, { title: string } | null, "postgres"> = {
      "~standard": { version: 1, vendor: "test", query: { dialect: "postgres", text: "select title from todos where id = $1", ordered: true, cardinality: "maybeOne", encode: ({ id }) => [String(id)], decode: (rows) => (rows[0] ? { title: rows[0][0]! } : null) } },
    };
    const value = framesOf(await sse(request(), sql, one, { id: 1 }));
    assert.deepEqual(await value.next(), ["value", { title: "a" }]);
    await sql`update todos set title = 'b' where id = 1`;
    assert.deepEqual((await value.next())![1].value, { title: "b" });
    await sql`delete from todos`;
    assert.equal((await value.next())![1].value, null);
    await value.cancel();

    // Both on one connection, with a query of the client's own.
    const mixed = framesOf(await sse(request(), sql, { orm: drizzled(drizzle({ client: sql as never }).select().from(table)), own: todos() }));
    assert.deepEqual(await mixed.next(), ["value", { orm: [], own: [] }]);
    await mixed.cancel();
    await assert.rejects(sse(request(), one as never), /names no client: .* sse\(req, sql, query\)/);
    await assert.rejects(sse(request(), { todos: todos(), one: one as never }), /names no client/);
  });

  test("what JSON has no form for arrives as Postgres's JSON writes it", async () => {
    const read = postgres(db, { types: { bigint: postgres.BigInt } });
    const frames = framesOf(await sse(request(), read`select 9007199254740993 as big, '\\x01ff'::bytea as bytes, 'NaN'::float8 as nan, '2026-01-02T03:04:05Z'::timestamptz as at, array[9007199254740993, null] as bigs, '{"a":[1,{"b":null}]}'::jsonb as doc`));
    assert.deepEqual(await frames.next(), ["value", [{ big: "9007199254740993", bytes: "\\x01ff", nan: "NaN", at: "2026-01-02T03:04:05.000Z", bigs: ["9007199254740993", null], doc: { a: [1, { b: null }] } }]]);
    await frames.cancel();
    await read.end();
  });

  test("a browser that stops reading is sent the result as it is, not every change it missed", async () => {
    const wide = "x".repeat(20_000);
    await sql`insert into todos select g, '', 'ada' from generate_series(1, 20) g`;
    const frames = framesOf(await sse(request(), todos()));
    const watcher = await todos().watch();
    // Three hundred changes of 20 kB, past what a viewer may leave unread, none of them read.
    for (let i = 0; i < 300; i++) await sql`update todos set title = ${`${i}${wide}`} where id = ${1 + (i % 20)}`;
    await watcher.sync();
    await watcher.close();
    let rows: Todo[] = [];
    let changes = 0;
    let values = 0;
    const want = JSON.stringify(await fresh());
    while (JSON.stringify(rows) !== want) {
      const [event, data] = (await frames.next())!;
      if (event === "value") [rows, values] = [data, values + 1];
      else {
        changes++;
        for (const e of data.events) {
          if (e.kind !== "added") rows.splice(e.oldIndex, 1);
          if (e.kind !== "removed") rows.splice(e.newIndex, 0, e.row);
        }
      }
    }
    assert.equal(values, 2, "the first result, and the one it was brought up to date with");
    assert.ok(changes < 150, `${changes} changes were kept for a browser that read none`);
    await frames.cancel();
  });

  test("a WebSocket is sent the same, and closing it ends its live query", async () => {
    await sql`insert into todos values (1, 'a', 'ada')`;
    const { server, base } = await listen((_, res) => res.end());
    const sockets = new WebSocketServer({ server });
    sockets.on("connection", (ws, req) => (req.url === "/bad" ? websocket(ws, sql`select * from no_such_table`, { onError() {} }) : websocket(ws, todos())));
    const seen: Todo[][] = [];
    const stop = watch<Todo[]>(base.replace("http", "ws"), (t) => seen.push(t));
    await until(() => seen.length === 1, "no result over the socket");
    await sql`insert into todos values (2, 'b', 'ada')`;
    await until(() => seen.length === 2, "no change over the socket");
    assert.deepEqual(seen[1], await fresh());
    assert.equal(seen[1]![0], seen[0]![0], "an unchanged row is the same object");
    stop();
    await nothingLeft();
    let failed: ServedError | undefined;
    const bad = watch(`${base.replace("http", "ws")}/bad`, () => {}, { onStatus: (s) => (failed ??= s.error) });
    await until(() => failed !== undefined, "a query that cannot start was not reported");
    assert.equal(failed!.code, "42P01");
    bad();
    sockets.close();
  });

  test("a browser that sends what is no frame loses its socket, and the server goes on", async () => {
    const { server } = await listen((_, res) => res.end());
    const sockets = new WebSocketServer({ server });
    const serving = new Promise<void>((resolve) => sockets.on("connection", (ws) => resolve(websocket(ws, todos()))));
    const raw = net.connect((server.address() as AddressInfo).port, "127.0.0.1");
    raw.write("GET / HTTP/1.1\r\nHost: app\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n");
    await serving;
    // Opcode 15 is none.
    raw.write(Buffer.from([0xff, 0x80, 0, 0, 0, 0]));
    await nothingLeft();
    raw.destroy();
    sockets.close();
  });

  test("Bun's socket, which tells nobody that it closed, and Hono's, which holds another, are served too", async () => {
    const sent: string[] = [];
    let queued = 0;
    const bun = { readyState: 1, send: (m: string) => sent.push(m), close() {}, getBufferedAmount: () => queued };
    await websocket({ raw: bun, readyState: 1, send: () => assert.fail("it is written to the socket it holds"), close() {} }, todos());
    // Unread past what a viewer may leave, it is sent the whole result once it has read, and none of what came between.
    queued = 8 * 1024 * 1024;
    for (const id of [1, 2, 3]) await sql`insert into todos values (${id}, 'a', 'ada')`;
    await sleep(150);
    assert.equal(sent.length, 1);
    queued = 0;
    await until(() => sent.length === 2, "it was not caught up");
    assert.deepEqual(JSON.parse(sent[1]!), { event: "value", data: await fresh() });
    bun.readyState = 3;
    await sql`insert into todos values (4, 'd', 'ada')`;
    await nothingLeft();
    assert.equal(sent.length, 2);
  });

  test("a socket still opening is waited for, and one that closes instead leaves nothing", async () => {
    const socket = () => Object.assign(new EventTarget(), { readyState: 0, sent: [] as string[], send(m: string) { this.sent.push(m); }, close() {} });
    const opens = socket();
    const served = websocket(opens, todos());
    await sleep(40);
    assert.deepEqual(opens.sent, []);
    opens.readyState = 1;
    opens.dispatchEvent(new Event("open"));
    await served;
    assert.equal(opens.sent.length, 1);
    opens.dispatchEvent(new Event("close"));
    const closes = socket();
    const never = websocket(closes, todos());
    await sleep(40);
    closes.readyState = 3;
    closes.dispatchEvent(new Event("close"));
    await never;
    assert.deepEqual(closes.sent, []);
  });

  test("the browser's rows are Postgres's after every kind of loss", async () => {
    const random = randomFrom(7);
    const table = () => sql`select id, title, owner from todos order by title, id limit 25`;
    let sent = 0;
    let answered = 0;
    const handler: http.RequestListener = (req, res) => {
      answered++;
      const write = res.write.bind(res);
      res.write = ((chunk: Uint8Array) => ((sent += chunk.byteLength), write(chunk))) as typeof res.write;
      void sse(res, table());
    };
    let { server, base } = await listen(handler);
    const port = (server.address() as AddressInfo).port;
    let rows: unknown;
    const states: string[] = [];
    const stop = watch(base, (v) => (rows = v), { onStatus: (s) => states.push(s.status) });
    try {
      for (let i = 0; i < 400; i++) {
        const id = random(60);
        const roll = random(100);
        if (roll < 40) await sql`insert into todos values (${id}, ${`t${random(40)}`}, 'ada') on conflict (id) do update set title = excluded.title`;
        else if (roll < 60) await sql`delete from todos where id = ${id}`;
        else if (roll < 90) await sql`update todos set title = ${`t${random(40)}`} where id = ${id}`;
        else await sql`update todos set title = title || 'x' where id % 3 = 0`;
        if (i % 90 === 45) server.closeAllConnections();
        // Every other loss, changes go on while it is away.
        if (i % 180 === 60) await until(() => states.at(-1) === "live", "the browser did not come back");
      }
      const same = async (message: string) => {
        const want = JSON.stringify(await table());
        await until(() => JSON.stringify(rows) === want, message);
      };
      await same("the browser did not converge");
      assert.ok(answered >= 3, `the connection was cut, and made ${answered} times`);
      // The worker replaced: the driver reads the result again.
      await restartWorker(admin, name);
      await sql`insert into todos values (1000, 'a', 'ada') on conflict do nothing`;
      await same("the browser did not converge after the worker was replaced");
      // Its server gone and back, with nothing changed: nothing is sent but that.
      server.closeAllConnections();
      server.close();
      await sleep(300);
      sent = 0;
      await until(() => states.at(-1) === "connecting", "a lost server was not noticed");
      const held = rows;
      await listen(handler, port);
      await until(() => states.at(-1) === "live", "the browser did not come back");
      assert.equal(rows, held, "the same rows, not equal ones");
      assert.ok(sent < 60, `${sent} bytes were sent for a result it already had`);
      assert.ok(!states.includes("error"));
    } finally {
      stop();
    }
  });

  test("a page says that it may be behind while its server has lost Postgres, and shows what it missed once it is back", async () => {
    const way = await relay(db);
    const other = postgres(way.url, { onnotice: () => {} });
    const { base } = await listen((req, res) =>
      req.url === "/both" ? sse(res, { todos: other`select id from todos order by id`, lists: other`select id from lists order by id` }) : sse(res, other`select id from todos order by id`),
    );
    const pages = ["/", "/both"].map((path) => {
      const states: LiveState<unknown>[] = [];
      return { states, stop: watch(base + path, () => {}, { onStatus: (s) => states.push(s) }), now: () => states.at(-1)?.status };
    });
    const all = (status: string) => pages.every((p) => p.now() === status);
    try {
      await until(() => all("live"), "both are live");
      way.cut();
      await until(() => all("connecting"), "a page went on saying live while its server had lost Postgres");
      for (const { states } of pages) assert.match(states.at(-1)!.error!.message, /lost its connection to Postgres$/);
      assert.deepEqual(pages.map(({ states }) => states.at(-1)!.data), [[], { todos: [], lists: [] }], "what it holds stays");
      await sql`with t as (insert into todos values (1, 'a')) insert into lists values (1, 'l')`;
      way.open();
      await until(() => all("live"), "a page did not hear that Postgres is back");
      for (const { states } of pages) assert.deepEqual(states.map((s) => s.status), ["live", "connecting", "live"], "each hears it once");
    } finally {
      for (const { stop } of pages) stop();
      await nothingLeft();
      await other.end();
      await way.close();
    }
  });

  test("a connection to Postgres that falls silent is given up for another, and nothing committed meanwhile is lost", { timeout: 60_000 }, async () => {
    faults.overdueMs = 400;
    const way = await relay(db);
    const other = postgres(way.url, { onnotice: () => {} });
    const states: string[] = [];
    let rows: unknown;
    const { base } = await listen((_, res) => sse(res, other`select id from todos order by id`));
    const stop = watch(base, (r) => (rows = r), { onStatus: (s) => states.push(s.status) });
    try {
      await until(() => states.length === 1, "it is live");
      // Quiet for longer than a read waits: the same connection, asked again.
      await sleep(6_000);
      assert.deepEqual(states, ["live"]);
      way.silence();
      await sql`insert into todos values (1, 'a')`;
      await until(() => JSON.stringify(rows) === '[{"id":1}]', "a silent connection was waited on for ever");
      await until(() => states.length === 3, "it is live again");
      assert.deepEqual(states, ["live", "connecting", "live"]);
    } finally {
      faults.overdueMs = undefined;
      stop();
      await nothingLeft();
      await other.end();
      await way.close();
    }
  });

  test("a client that ends takes its live queries out of Postgres, and never waits on a connection that is silent past its timeout", async () => {
    const way = await relay(db);
    try {
      // Those still being made, which have no id to end them by yet, as well as one that is live.
      const busy = postgres(db, { onnotice: () => {} });
      const open = (n: number) => busy`select id from todos where id > ${n} order by id`.watch({ onError() {} });
      await open(0);
      const opening = Array.from({ length: 20 }, (_, n) => open(n + 1).catch(() => {}));
      await sleep(2);
      await busy.end();
      await Promise.all(opening);
      await nothingLeft();
      for (const silent of [false, true]) {
        const other = postgres(way.url, { onnotice: () => {} });
        const lives = await Promise.all([1, 2, 3].map((n) => other`select id from todos where id > ${n} order by id`.watch({ onError() {} })));
        if (silent) way.silence();
        const asked = Date.now();
        await other.end(silent ? { timeout: 1 } : {});
        assert.deepEqual(lives.map((l) => l.status), ["closed", "closed", "closed"]);
        if (silent) assert.ok(Date.now() - asked < 3_000, `it took ${Date.now() - asked} ms`);
        else await nothingLeft();
      }
    } finally {
      await way.close();
      // What it could not say over a silent connection, its lease would end within a minute.
      await restartWorker(admin, name);
    }
  });

  test("a client from one copy of kybersql is served by another's functions", async () => {
    // As Next.js bundles one copy for its pages and one for its route handlers.
    const hooks = registerHooks({ resolve: (specifier, context, next) => (specifier.startsWith(".") && context.parentURL?.endsWith("?copy") ? next(`${specifier}?copy`, context) : next(specifier, context)) });
    const copy = await import(`${"../src/index.ts"}?copy`).finally(() => hooks.deregister()) as typeof import("../src/index.ts");
    assert.notEqual(copy.sse, sse);
    const query = () => sql<{ id: number }[]>`select id from todos order by id`;
    const { server, base } = await listen((_, res) => copy.sse(res, query()));
    const sockets = new WebSocketServer({ server }).on("connection", (ws) => void copy.websocket(ws, query()));
    const heard: Record<string, unknown> = {};
    const stops = [base, base.replace("http", "ws")].map((at) => watch(at, (r) => (heard[at] = r)));
    const results = copy.generator(query());
    assert.deepEqual((await results.next()).value, []);
    await until(() => Object.keys(heard).length === 2, "both have the result");
    await sql`insert into todos values (1, 'a')`;
    assert.deepEqual((await soon(results.next())).value, [{ id: 1 }]);
    await until(() => Object.values(heard).every((r) => JSON.stringify(r) === '[{"id":1}]'), "a change did not cross");
    for (const stop of stops) stop();
    await results.return();
    sockets.close();
  });

  test("a page that its browser froze, or kept to go back to, asks again when it is shown", async () => {
    const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const window = new EventTarget();
    Object.assign(globalThis, { document, addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window) });
    let asked = 0;
    const { base } = await listen((_, res) => (asked++, sse(res, todos())));
    const states: string[] = [];
    const stop = watch(base, () => {}, { onStatus: (s) => states.push(s.status) });
    const again = async (n: number) => {
      await until(() => asked === n && states.at(-1) === "live", `it asked ${asked} times, not ${n}`);
      assert.equal(states.length, 2 * n - 1);
    };
    try {
      await again(1);
      document.dispatchEvent(new Event("resume"));
      await again(2);
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      await again(3);
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
      document.dispatchEvent(new Event("visibilitychange"));
      await sleep(300);
      await again(3);
    } finally {
      stop();
      for (const key of ["document", "addEventListener", "removeEventListener"]) delete (globalThis as Record<string, unknown>)[key];
    }
  });

  test("a page reads a URL over one connection, renews its token, and stops where it is refused", async () => {
    const tokens: (string | undefined)[] = [];
    let refuse = false;
    const { server, base } = await listen((req, res) => {
      tokens.push(req.headers.authorization);
      if (refuse) res.writeHead(403).end();
      else void sse(res, todos());
    });
    let token = 0;
    const headers = async () => ({ authorization: `Bearer ${++token}` });
    const states: LiveState<Todo[]>[] = [];
    const heard: Todo[][] = [];
    const stops = [watch<Todo[]>(base, (t) => heard.push(t), { headers, onStatus: (s) => states.push(s) }), watch<Todo[]>(base, (t) => heard.push(t), { headers })];
    await until(() => heard.length === 2, "both hear the result");
    stops.push(watch<Todo[]>(base, (t) => heard.push(t), { headers }));
    assert.equal(heard.length, 3, "one that comes later has the result at once");
    assert.deepEqual(tokens, ["Bearer 1"]);
    server.closeAllConnections();
    await until(() => tokens.length === 2, "it came back");
    assert.equal(tokens[1], "Bearer 2");
    const lost = states.find((s) => s.status === "connecting" && s.error);
    assert.match(lost!.error!.message, /^The connection to http.* failed$/, "a connection lost is an error to show until it is made again");
    assert.equal(lost!.error!.status, undefined);
    refuse = true;
    await until(() => states.at(-1)?.status === "live", "it is live again");
    server.closeAllConnections();
    await until(() => states.at(-1)?.status === "error", "a refusal is final");
    assert.equal(states.at(-1)!.error!.status, 403);
    assert.deepEqual(states.at(-1)!.data, []);
    await sleep(400);
    assert.equal(tokens.length, 3, "and is not asked again");
    for (const stop of stops) stop();
  });

  test("a page whose WebSocket is closed with 1008 is refused, and one closed otherwise comes back", async () => {
    const { server, base } = await listen(() => {});
    const sockets = new WebSocketServer({ server });
    let opened = 0;
    sockets.on("connection", (ws) => {
      if (++opened === 1) ws.close(1001);
      else if (opened === 2) void websocket(ws, todos());
      else ws.close(1008, "sign in first");
    });
    const states: LiveState<Todo[]>[] = [];
    const stop = watch<Todo[]>(base.replace("http", "ws"), () => {}, { onStatus: (s) => states.push(s) });
    await until(() => states.at(-1)?.status === "live", "a server going away is asked again");
    for (const ws of sockets.clients) ws.close(1001);
    await until(() => states.at(-1)?.status === "error", "a refusal is final");
    assert.equal(states.at(-1)!.error!.status, 403);
    assert.match(states.at(-1)!.error!.message, /was refused: sign in first$/);
    assert.deepEqual(states.at(-1)!.data, []);
    await sleep(400);
    assert.equal(opened, 3, "and is not asked again");
    stop();
    sockets.close();
  });

  test("a generator gives the result, then the whole result after each change, and leaving its loop ends it", async () => {
    const seen: Todo[][] = [];
    for await (const rows of generator(todos())) {
      seen.push(rows);
      assert.deepEqual(rows, [...(await todos())]);
      if (seen.length === 1) await sql`insert into todos values (1, 'a', 'ada'), (2, 'b', 'bob')`;
      if (seen.length === 2) await sql`update todos set title = 'c' where id = 1`;
      if (seen.length === 3) await sql`delete from todos where id = 2`;
      if (seen.length === 4) break;
    }
    await nothingLeft();
    assert.deepEqual(seen.map((rows) => rows.map((t) => t.title)), [[], ["a", "b"], ["c", "b"], ["c"]], "a result already given is not changed after");
  });

  test("a generator ended before its first result, while it waits, or by its signal ends at once and leaves nothing", async () => {
    const unread = generator(todos());
    assert.deepEqual(await soon(unread.return()), { done: true, value: undefined });
    assert.deepEqual(await soon(unread.next()), { done: true, value: undefined });

    const opening = generator(todos());
    const first = opening.next();
    await soon(opening.return());
    assert.deepEqual(await soon(first), { done: true, value: undefined });

    const waiting = generator(todos());
    assert.deepEqual(await soon(waiting.next()), { done: false, value: [] });
    const change = waiting.next();
    await sleep(20);
    await soon(waiting.return());
    assert.deepEqual(await soon(change), { done: true, value: undefined });

    for (const when of ["opening", "waiting"]) {
      const gone = new AbortController();
      const signalled = generator(todos(), { signal: gone.signal });
      if (when === "waiting") await soon(signalled.next());
      const next = signalled.next();
      gone.abort();
      assert.deepEqual(await soon(next), { done: true, value: undefined });
    }
    await nothingLeft();
  });

  test("a generator read slowly gives the result as it is, and none of what came between", async () => {
    const results = generator(todos());
    await soon(results.next());
    for (let id = 1; id <= 20; id++) await sql`insert into todos values (${id}, 'a', 'ada')`;
    await until(async () => JSON.parse((await sql<{ s: string }[]>`select kyber.server() as s`)[0]!.s).subscriptions === 1, "it is open");
    const own = await todos().watch();
    await own.sync();
    await own.close();
    assert.equal((await soon(results.next())).value!.length, 20);
    const next = results.next();
    assert.equal(await Promise.race([next, sleep(200).then(() => "nothing")]), "nothing", "one result for twenty commits");
    await sql`delete from todos`;
    assert.deepEqual((await soon(next)).value, []);
    await results.return();
    await nothingLeft();
  });

  test("a generator of several queries gives one object, a commit that reached both in both, and takes what sse() takes", async () => {
    const counts = () => sql<{ n: number }[]>`select count(*)::int as n from todos`;
    const both = generator({ todos: todos(), counts: counts() });
    assert.deepEqual((await soon(both.next())).value, { todos: [], counts: [{ n: 0 }] });
    for (let id = 1; id <= 20; id++) {
      await sql`insert into todos values (${id}, 'a', 'ada')`;
      const { todos, counts } = (await soon(both.next())).value!;
      assert.equal(todos.length, id);
      assert.deepEqual(counts, [{ n: id }]);
    }
    await both.return();

    const table = pgTable("todos", { id: integer().primaryKey(), title: text().notNull() });
    const one = generator(sql, drizzled(drizzle({ client: sql as never }).select().from(table).where(eq(table.id, 1))));
    assert.deepEqual((await soon(one.next())).value, [{ id: 1, title: "a" }]);
    await one.return();
    assert.throws(() => generator(1 as never), /What is served is a query/);
    await nothingLeft();
  });

  test("a live query's error is its caller's, whichever way it was asked for", async () => {
    const text = "select id, titel from todos";
    const wrong = () => sql`select id, titel from todos`;
    const standard = { "~standard": { version: 1, vendor: "test", query: { dialect: "postgres", text, ordered: true, cardinality: "many", encode: () => [], decode: (rows) => [...rows] } } } satisfies StandardQueryV1<undefined, unknown[], "postgres">;
    const orm = () => drizzled(drizzle({ client: sql as never }).select().from(pgTable("todos", { titel: integer("titel") })));
    const ways: Record<string, () => Promise<unknown>> = {
      watch: () => wrong().watch(),
      watchAs: () => sql.as({ role: "kyber_test_serve_user" })`select id, titel from todos`.watch(),
      sqlWatch: () => sql.watch`select id, titel from todos`,
      sqlWatchText: () => sql.watch(text),
      sqlWatchQuery: () => sql.watch(wrong()),
      sqlWatchStandard: () => sql.watch(standard),
      sqlWatchOrm: () => sql.watch(orm()),
      changes: () => wrong().changes()[Symbol.asyncIterator]().next(),
      sse: () => sse(request(), { todos: todos(), wrong: wrong() }),
      sseClient: () => sse(request(), sql, orm()),
      websocket: async () => {
        let why: unknown;
        await websocket({ readyState: 1, send() {}, close() {} } as never, wrong(), { onError: (e) => (why = e) });
        await until(() => !!why, "it is told");
        throw why;
      },
      generator: () => generator(wrong()).next(),
    };
    for (const [way, ask] of Object.entries(ways)) {
      const e = await soon(ask()).then(() => assert.fail(way), (e: Error & { code?: string }) => e);
      // The first frame is what an app's framework shows.
      assert.match(e.stack!, new RegExp(`^LiveError: column "?[a-z.]*titel"? does not exist\\n    at .*\\b${way}\\b.*serve\\.test\\.ts`), way);
      assert.equal(e.code, "42703");
    }
    const brief = await sql.as({ role: "kyber_test_serve_user", expiresAt: new Date(Date.now() + 400) })`select id from todos`.watch();
    await assert.rejects(async () => {
      for await (const _ of brief);
    }, (e) => /^LiveError: .* expired at .*\n.*serve\.test\.ts/.test((e as Error).stack!));
  });

  test("a session that is over by Postgres's clock before the app's is asked for again, until it is renewed", async () => {
    let session = Date.now() - 1_000;
    const mine = () => sql.as({ role: "kyber_test_serve_user", expiresAt: new Date(session) })<Todo[]>`select id from todos`;
    const heard: unknown[] = [];
    const onError = (e: unknown) => void heard.push(e);
    const { server, base } = await listen((_, res) => sse(res, mine(), { onError }));
    new WebSocketServer({ server }).on("connection", (ws) => void websocket(ws, mine(), { onError }));
    const states: Record<string, LiveState<unknown>> = {};
    const stops = [base, base.replace("http", "ws")].map((url) => watch(url, () => {}, { onStatus: (s) => (states[url] = s) }));
    await until(() => heard.length >= 4, "both have been refused, and have asked again");
    assert.deepEqual([...new Set(heard.map((e) => (e as { code: string }).code))], ["28000"]);
    assert.deepEqual(Object.values(states).map((s) => s.status), ["connecting", "connecting"]);
    session += 60_000;
    await until(() => Object.values(states).every((s) => s.status === "live"), "both are live");
    for (const stop of stops) stop();
  });

  test("a page's connections come back together once its server does", async () => {
    let up = true;
    const asked: Record<string, number> = {};
    const { server, base } = await listen((req, res) => {
      asked[req.url!] = (asked[req.url!] ?? 0) + 1;
      if (up) void sse(res, todos());
      else res.writeHead(503).end();
    });
    const back: Record<string, number> = {};
    const urls = ["/a", "/b", "/c", "/d"];
    const stops = urls.map((url) => watch(base + url, () => {}, { onStatus: ({ status }) => void (status === "live" ? (back[url] = Date.now()) : delete back[url]) }));
    await until(() => Object.keys(back).length === 4, "all are live");
    up = false;
    server.closeAllConnections();
    // By now each waits a second or more, for a time of its own.
    await until(() => urls.every((url) => asked[url]! >= 5), "each has asked again");
    up = true;
    await until(() => Object.keys(back).length === 4, "all are live again");
    const at = Object.values(back);
    assert.ok(Math.max(...at) - Math.min(...at) < 200, `they came back over ${Math.max(...at) - Math.min(...at)} ms`);
    for (const stop of stops) stop();
  });

  test("connections a server keeps cutting off wait their own times, whichever of them gets through", async () => {
    let asked = 0;
    const { base } = await listen(async (_, res) => {
      asked++;
      // As far away as a server is: one is cut off before the other's first event.
      await sleep(40);
      res.writeHead(200, { "content-type": "text/event-stream" }).write("event: value\ndata: []\n\n");
      await sleep(20);
      res.destroy();
    });
    const stops = ["/a", "/b"].map((url) => watch(base + url, () => {}));
    await sleep(2_500);
    // Each tries at 0 s, and then about 0.2, 0.6, 1.3 and 2.8 s, and once more where the other came back first.
    assert.ok(asked <= 12, `asked ${asked} times`);
    for (const stop of stops) stop();
  });

  test("a wait to connect again that ends as its last reader leaves connects nothing, and a reader that comes then does", async (t) => {
    let asked = 0;
    const { base } = await listen((_, res) => (++asked === 1 ? void res.writeHead(503).end() : void sse(res, todos())));
    let again: (() => void) | undefined;
    const real = setTimeout;
    // The wait, which ends when the test says.
    t.mock.method(globalThis, "setTimeout", ((f: () => void, ms?: number, ...args: []) => (f.name === "again" ? real((again = f), 60_000) : real(f, ms, ...args))) as typeof setTimeout);
    const stop = watch(base, () => {});
    await until(() => !!again, "it waits to connect again");
    stop();
    again!();
    let status = "";
    const next = watch(base, () => {}, { onStatus: (s) => (status = s.status) });
    await until(() => status === "live", "the next reader connects");
    assert.equal(asked, 2);
    next();
  });

  test("a generator throws why its query never began, or ended", async () => {
    await assert.rejects(soon(generator(sql`select * from absent`).next()), { code: "42P01" });
    await assert.rejects(soon(generator({ todos: todos(), absent: sql`select * from absent` }).next()), { code: "42P01" });
    const brief = generator(todos(), { expiresAt: new Date(Date.now() + 700) });
    await soon(brief.next());
    await assert.rejects(soon(brief.next()), { code: "28000" });
    assert.deepEqual(await soon(brief.next()), { done: true, value: undefined });
    await nothingLeft();
  });

  test("ending the client ends its streams without an error, so browsers go to whoever answers next", async () => {
    const other = postgres(db);
    const frames = framesOf(await sse(request(), other`select 1 as x from todos`));
    assert.equal((await frames.next())![0], "value");
    await other.end();
    assert.equal(await frames.next(), undefined);
  });
});
