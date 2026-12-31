// `kyberCollectionOptions` (tanstack-db.ts): a TanStack DB collection of what a route serves, held to
// what Postgres returns through writes from the page and from elsewhere, lost connections and refusals.
// A database of its own, kyber_test_tanstack.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, test } from "node:test";
import { createCollection } from "@tanstack/db";
import { WebSocketServer } from "ws";
import postgres, { type Sql, sse, websocket } from "../src/index.ts";
import { watch } from "../src/browser.ts";
import { kyberCollectionOptions, ServedError } from "../src/tanstack-db.ts";
import { Postgres } from "./reference/index.ts";
import { dropWithWorker, liveSkip, randomFrom, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);
const name = "kyber_test_tanstack";
const db = url ? Object.assign(new URL(url), { pathname: `/${name}` }).href : "";

type Todo = { id: number; title: string; done: boolean };

async function until(what: () => boolean | Promise<boolean>, message: string): Promise<void> {
  for (let t = 0; t < 1000; t++) {
    if (await what()) return;
    await sleep(10);
  }
  assert.fail(message);
}

describe("kyberCollectionOptions", { skip }, () => {
  const admin = new Postgres(url!, { max: 1 });
  let sql: Sql;
  let server: http.Server;
  let base = "";
  let asked = 0;
  /** Bytes of events sent. */
  let sent = 0;
  /** What every request is answered with, in place of the query. */
  let refuse = 0;
  const open = new Set<http.ServerResponse>();
  /** The todos still to do. */
  const todos = () => sql<Todo[]>`select id, title, done from todos where not done order by id`;

  before(async () => {
    await dropWithWorker(admin, name);
    await admin.query(`create database ${name}`);
    sql = postgres(db, { onnotice: () => {} });
    await sql`create extension kyber`;
    await sql`create table todos (id int primary key, title text not null, done bool not null default false)`;
    await sql`create table todos_mine (id int primary key, title text not null, done bool not null default false)`;
    await sql`alter table todos_mine enable row level security`;
    await sql`create policy mine on todos_mine using (not done)`;
    await sql.unsafe("do $$ begin create role kyber_test_tanstack_user; exception when duplicate_object then null; end $$");
    await sql`grant select on todos_mine to kyber_test_tanstack_user`;
    server = http.createServer((req, res) => {
      asked++;
      if (refuse) return void res.writeHead(refuse).end();
      open.add(res);
      res.on("close", () => open.delete(res));
      const write = res.write.bind(res);
      res.write = ((chunk: Uint8Array) => ((sent += chunk.byteLength), write(chunk))) as typeof res.write;
      if (req.url === "/mine") return void sse(res, sql.as({ role: "kyber_test_tanstack_user" })<Todo[]>`select id, title, done from todos_mine order by id`);
      if (req.url === "/object") return void sse(res, { todos: todos() });
      if (req.url === "/twice") return void sse(res, sql<Todo[]>`select 1 as id, title, done from todos`);
      void sse(res, todos());
    });
    new WebSocketServer({ server }).on("connection", (socket) => {
      asked++;
      void websocket(socket, todos());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    refuse = 0;
    for (const c of collections.splice(0)) await c.cleanup();
    await until(() => open.size === 0, "a connection outlived its collection");
    await sql`delete from todos`;
  });
  after(async () => {
    server?.closeAllConnections();
    server?.close();
    await sql?.end();
    await dropWithWorker(admin, name);
    await admin.query("drop role if exists kyber_test_tanstack_user");
    await admin.end();
  });

  /** A write as an app's server makes one, and the transaction it was. */
  const write = async (query: PromiseLike<unknown>) => ((await query) as { txid: string }[])[0]!;
  const insert = ({ id, title, done }: Todo) => write(sql`insert into todos values (${id}, ${title}, ${done}) returning pg_current_xact_id()::text as txid`);
  const collections: { cleanup(): Promise<void> }[] = [];
  const collect = (path = "/todos", named = true, headers?: Record<string, string>) => {
    const collection = createCollection(
      kyberCollectionOptions<Todo[], number>({
        url: path === "/socket" ? base.replace("http", "ws") : base + path,
        getKey: (t) => t.id,
        ...(headers && { headers }),
        onInsert: async ({ transaction }) => {
          const { txid } = await insert(transaction.mutations[0].modified);
          return named ? { txid } : undefined;
        },
        onUpdate: ({ transaction: { mutations: [m] } }) => write(sql`update todos set title = ${m.modified.title}, done = ${m.modified.done} where id = ${m.original.id} returning pg_current_xact_id()::text as txid`) as Promise<{ txid: string }>,
        onDelete: ({ transaction: { mutations: [m] } }) => write(sql`delete from todos where id = ${m.original.id} returning pg_current_xact_id()::text as txid`) as Promise<{ txid: string }>,
      }),
    );
    collections.push(collection);
    return collection;
  };
  type Todos = ReturnType<typeof collect>;
  const rows = (c: Todos) => c.toArray.map(({ id, title, done }) => ({ id, title, done })).sort((a, b) => a.id - b.id);
  const fresh = async () => [...(await todos())].map((t) => ({ ...t }));

  test("it holds the list, each commit's changes, and what the page writes, over one request", async () => {
    await insert({ id: 1, title: "a", done: false });
    const c = collect();
    await c.preload();
    assert.deepEqual(rows(c), [{ id: 1, title: "a", done: false }]);
    await c.utils.awaitTxId((await insert({ id: 2, title: "b", done: false })).txid);
    assert.deepEqual(rows(c).map((t) => t.title), ["a", "b"]);

    const sizes: number[] = [];
    const watching = c.subscribeChanges(() => void (sizes.at(-1) !== c.size && sizes.push(c.size)), { includeInitialState: true });
    const requests = asked;
    const adding = c.insert({ id: 3, title: "c", done: false });
    assert.ok(c.has(3), "shown before it is written");
    await adding.when("settled");
    const renaming = c.update(3, (t) => void (t.title = "C"));
    await renaming.when("settled");
    await c.delete(1).when("settled");
    assert.deepEqual(rows(c), await fresh());
    assert.deepEqual(sizes, [2, 3, 2], "no row left and came back while its write was confirmed");
    assert.equal(asked, requests);
    watching.unsubscribe();
  });

  test("a write the query does not show, or whose transaction is not named, is confirmed by asking again", async () => {
    await insert({ id: 1, title: "a", done: false });
    const c = collect();
    await c.preload();
    const published: unknown[] = [];
    const watching = c.subscribeChanges((changes) => void published.push(...changes));
    let requests = asked;
    await c.insert({ id: 2, title: "done already", done: true }).when("settled");
    assert.ok(!c.has(2));
    assert.equal(asked, ++requests);
    assert.deepEqual(published.map((p) => (p as { type: string; key: number }).key), [2, 2], "only the row that came and went");
    watching.unsubscribe();

    const token = { authorization: "Bearer 1" };
    const unnamed = collect("/todos", false, token);
    await unnamed.preload();
    token.authorization = "Bearer 2"; // renewed in place, for the next request to send
    requests = asked;
    const sizes = new Set<number>();
    const counting = unnamed.subscribeChanges(() => void sizes.add(unnamed.size));
    await Promise.all([3, 4, 5].map((id) => unnamed.insert({ id, title: `t${id}`, done: false }).when("settled")));
    assert.deepEqual(rows(unnamed), await fresh());
    assert.deepEqual([...sizes].sort(), [2, 3, 4], "none was gone while it was confirmed");
    assert.ok(asked - requests <= 3, `${asked - requests} requests for three writes`);
    counting.unsubscribe();
  });

  test("under row-level security, whose changes name no transaction, a write is confirmed by its change, and the list is not sent again", async () => {
    await sql`insert into todos_mine select x, repeat('a', 100), false from generate_series(1, 100) x`;
    const c = collect("/mine");
    await c.preload();
    const [requests, before] = [asked, sent];
    const took: number[] = [];
    for (let id = 101; id <= 105; id++) {
      const start = performance.now();
      const { txid } = await write(sql`insert into todos_mine values (${id}, 'b', false) returning pg_current_xact_id()::text as txid`);
      await c.utils.awaitTxId(txid);
      took.push(performance.now() - start);
      assert.ok(c.has(id));
    }
    assert.ok(Math.min(...took) < 250, `each waited for the time a change that never comes is given: ${took.map(Math.round)} ms`);
    assert.equal(asked - requests, 5);
    assert.ok(sent - before < 2000, `${sent - before} bytes for five rows of a list of ${before}`);
  });

  test("a page too busy to have read a write's change reads it, and does not ask for the list again", async () => {
    const c = collect();
    await c.preload();
    const requests = asked;
    const writing = await sql.reserve();
    await writing`begin`;
    const [row] = await writing<{ txid: string }[]>`insert into todos values (1, 'a', false) returning pg_current_xact_id()::text as txid`;
    const arrived = c.utils.awaitTxId(row!.txid);
    // It commits, and its change arrives, while the page does nothing else for longer than it would wait.
    const committed = writing.unsafe("select pg_sleep(0.1); commit").simple();
    committed.catch(() => {});
    await sleep(20);
    for (const until = Date.now() + 500; Date.now() < until; );
    await arrived;
    assert.deepEqual(rows(c), [{ id: 1, title: "a", done: false }]);
    assert.equal(asked, requests);
    await committed;
    writing.release();
  });

  test("it ends as Postgres has it after writes from everywhere and connections lost, publishing only what changed", async () => {
    const c = collect();
    await c.preload();
    /** What a component is told, applied in order. */
    const told = new Map<number, Todo>();
    const watching = c.subscribeChanges((changes) => {
      for (const { type, key, value } of changes) {
        assert.equal(told.has(key as number), type !== "insert", `${type} of row ${key}`);
        type === "delete" ? told.delete(key as number) : told.set(key as number, value);
      }
    });
    const pick = randomFrom(7);
    for (let i = 0; i < 150; i++) {
      const id = pick(40);
      const kind = pick(4);
      const here = c.has(id) && pick(2) === 0;
      if (kind < 2) await sql`insert into todos values (${id}, ${`t${i}`}, ${pick(5) === 0}) on conflict (id) do update set title = excluded.title, done = excluded.done`;
      else if (kind === 2 && here) void c.update(id, (t) => void (t.title = `mine ${i}`));
      else if (here) void c.delete(id).when("settled").catch(() => {});
      else await sql`delete from todos where id = ${id}`;
      if (i % 40 === 20) for (const res of open) res.destroy();
    }
    await until(async () => JSON.stringify(rows(c)) === JSON.stringify(await fresh()), "the collection is not what Postgres returns");
    assert.deepEqual([...told.keys()].sort((a, b) => a - b), rows(c).map((t) => t.id));

    let published = 0;
    const quiet = c.subscribeChanges(() => void published++);
    const requests = asked;
    for (const res of open) res.destroy();
    await until(() => asked > requests && open.size === 1, "it did not connect again");
    await c.utils.awaitTxId((await insert({ id: 99, title: "after", done: false })).txid);
    assert.equal(published, 1, "a connection made again publishes nothing by itself");
    quiet.unsubscribe();
    watching.unsubscribe();
  });

  test("it shares its connection with whatever else on the page reads the URL", async () => {
    await insert({ id: 1, title: "a", done: false });
    const requests = asked;
    let seen: Todo[] = [];
    const stop = watch<Todo[]>(`${base}/todos`, (list) => void (seen = list));
    await until(() => seen.length === 1, "watch() read nothing");
    const c = collect();
    await c.preload();
    assert.equal(asked, requests + 1);
    await c.insert({ id: 2, title: "b", done: false }).when("settled");
    assert.equal(seen.length, 2);
    await c.cleanup();
    await sql`delete from todos where id = 1`;
    await until(() => seen.length === 1, "watch() ended with the collection");
    stop();
  });

  test("over a WebSocket it is the same", async () => {
    await insert({ id: 1, title: "a", done: false });
    const c = collect("/socket");
    await c.preload();
    const requests = asked;
    await c.insert({ id: 2, title: "b", done: false }).when("settled");
    assert.equal(asked, requests);
    await c.insert({ id: 3, title: "done already", done: true }).when("settled");
    assert.equal(asked, requests + 1, "a write the query does not show is asked about");
    assert.deepEqual(rows(c), await fresh());
  });

  test("a row written while the server cannot be reached stays until the collection holds it, however long that takes", async () => {
    await insert({ id: 1, title: "a", done: false });
    const c = collect();
    await c.preload();
    const sizes: number[] = [];
    const watching = c.subscribeChanges(() => void (sizes.at(-1) !== c.size && sizes.push(c.size)), { includeInitialState: true });
    refuse = 503;
    for (const res of open) res.destroy();
    let settled = false;
    const adding = c.insert({ id: 2, title: "b", done: false }).when("settled").then(() => void (settled = true));
    // Past awaitTxId's own limit, which a write already made is not held to.
    await sleep(5_200);
    assert.ok(!settled, "settled with no connection to have heard of it");
    refuse = 0;
    await adding;
    assert.deepEqual(rows(c), await fresh());
    assert.deepEqual(sizes, [1, 2], "the row left and came back");
    watching.unsubscribe();
  });

  test("a new collection asks a server that refused what else reads its URL, and does not end on that refusal", async () => {
    await insert({ id: 1, title: "a", done: false });
    const states: string[] = [];
    const stop = watch<Todo[]>(`${base}/todos`, () => {}, { onStatus: ({ status }) => void states.push(status) });
    await until(() => states.at(-1) === "live", "watch() read nothing");
    refuse = 401;
    for (const res of open) res.destroy();
    await until(() => states.at(-1) === "error", "watch() was not refused");
    refuse = 0;
    const second: string[] = [];
    const stopSecond = watch<Todo[]>(`${base}/todos`, () => {}, { onStatus: ({ status }) => void second.push(status) });
    const c = collect();
    await c.preload();
    assert.deepEqual(rows(c), await fresh());
    assert.equal(states.at(-1), "live", "what was refused is live again too");
    assert.ok(!second.includes("error"), `heard an old refusal: ${second}`);
    stopSecond();
    stop();
  });

  test("while its server has lost Postgres it says so, and still takes what comes", async () => {
    let send = (_event: string, _data: unknown) => {};
    const behind = http.createServer((_, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      send = (event, data) => void res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send("value", [{ id: 1, title: "a", done: false }]);
    });
    await new Promise<void>((resolve) => behind.listen(0, "127.0.0.1", resolve));
    const collection = createCollection(kyberCollectionOptions<Todo[]>({ url: `http://127.0.0.1:${(behind.address() as AddressInfo).port}`, getKey: (t) => t.id }));
    collections.push(collection);
    await collection.preload();
    const reason = () => (collection as unknown as { health: { failureReason?: { cause?: unknown } } }).health.failureReason?.cause as ServedError | undefined;
    send("stale", {});
    await until(() => /lost its connection to Postgres$/.test(reason()?.message ?? ""), "it did not say that it may be behind");
    send("changes", { events: [{ kind: "added", newIndex: 1, row: { id: 2, title: "b", done: false } }], txids: ["7"] });
    await until(() => collection.size === 2, "a change that came meanwhile was dropped");
    assert.equal(await collection.utils.awaitTxId("7", 1000), true);
    assert.ok(reason(), "a change does not say that it has caught up");
    send("ok", {});
    await until(() => !reason(), "it did not hear that it follows again");
    await collection.cleanup();
    behind.closeAllConnections();
    behind.close();
  });

  test("a failure is reported while it is asked again, and a refusal or a list it cannot key ends it", async () => {
    await insert({ id: 1, title: "a", done: false });
    const c = collect();
    await c.preload();
    refuse = 503;
    for (const res of open) res.destroy();
    const reason = () => (c as unknown as { health: { failureReason?: { cause?: unknown } } }).health.failureReason?.cause as ServedError | undefined;
    await until(() => reason()?.status === 503, "the failure was not reported");
    assert.equal(c.status, "ready");
    refuse = 0;
    await until(() => reason() === undefined, "it did not recover");
    refuse = 401;
    const waiting = c.utils.awaitTxId("1");
    for (const res of open) res.destroy();
    await assert.rejects(waiting, { name: "ServedError", status: 401 });
    assert.equal(rows(c).length, 1, "its rows stay");

    const refused = collect();
    await assert.rejects(refused.preload());
    assert.equal(refused.status, "error");
    refuse = 0;
    await insert({ id: 2, title: "b", done: false });
    for (const path of ["/object", "/twice"]) {
      const wrong = collect(path);
      await assert.rejects(wrong.preload(), path);
    }
  });
});
