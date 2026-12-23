// KyberAPI and its browser client, end to end: calls as the caller's role and claims,
// statuses a function chooses, live calls over a streamed response, tokens, uploads and types.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ApiError, connect, type Live } from "../src/browser.ts";
import postgres, { type Sql } from "../src/index.ts";
import { Postgres } from "./reference/index.ts";
import { type FunctionServer, serve } from "../src/serve.ts";
import { dropWithWorker, liveSkip, sleep } from "./helpers.ts";

const url = process.env.KYBER_TEST_PG;
const skip = await liveSkip(url);
const DB = "kyber_test_serve";
const SECRET = "a secret of the test's own, long enough for HS256";

type Todo = { id: string; owner: string; org: number; title: string; done: boolean; attachment: string | null };
type Api = {
  my_todos: { args: {}; result: Todo[]; live: true };
  org_todos: { args: { org: number }; result: { id: string; title: string; done: boolean }[]; live: true };
  add_todo: { args: { org: number; title: string; attachment?: string }; result: { [K in keyof Todo]: Todo[K] | null }; live: false };
  join_org: { args: { org: number }; result: null; live: false };
  leave_org: { args: { org: number }; result: null; live: false };
  todo_count: { args: {}; result: string; live: true };
  whoami: { args: {}; result: string | null; live: true };
  titles: { args: {}; result: string[]; live: true };
};

function sign(claims: Record<string, unknown>, secret = SECRET, alg = "HS256"): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${part({ alg, typ: "JWT" })}.${part(claims)}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}
const tokenOf = (sub: string, seconds = 3600) => sign({ sub, exp: Math.floor(Date.now() / 1000) + seconds });

/** Waits for a condition a live call reaches by itself. */
async function until(what: string, ok: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** A fetch that records each request to a path and the events of its response, as a browser's network tab would. */
function recorder() {
  const requests: { path: string; events: string[]; ended: boolean }[] = [];
  const recorded: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    const entry = { path: new URL(String(input)).pathname, events: [] as string[], ended: false };
    requests.push(entry);
    if (!res.body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) return res;
    const [mine, theirs] = res.body.tee();
    void (async () => {
      const decoder = new TextDecoder();
      let text = "";
      try {
        for await (const chunk of mine as unknown as AsyncIterable<Uint8Array>) {
          text += decoder.decode(chunk, { stream: true });
          let end: number;
          while ((end = text.indexOf("\n\n")) >= 0) {
            const name = /^event: (.*)$/m.exec(text.slice(0, end))?.[1];
            if (name) entry.events.push(name);
            text = text.slice(end + 2);
          }
        }
      } catch {}
      entry.ended = true;
    })();
    return new Response(theirs, { status: res.status, headers: res.headers });
  };
  return { fetch: recorded, requests, to: (path: string) => requests.filter((r) => r.path === path) };
}

describe("KyberAPI", { skip, concurrency: false }, () => {
  let admin: Postgres;
  let db: Sql;
  let server: FunctionServer;
  let base: string;
  let uploads: string;
  const post = (name: string, body: unknown, token?: string) =>
    fetch(`${base}/rpc/${name}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const as = (sub: string) => connect<Api>(base, { token: () => tokenOf(sub) });

  before(async () => {
    admin = new Postgres(url!, { max: 2 });
    await dropWithWorker(admin, DB);
    await admin.query(`create database ${DB}`);
    await admin.query(`
      do $$ begin
        if not exists (select from pg_roles where rolname = 'kyber_serve_anon') then create role kyber_serve_anon; end if;
        if not exists (select from pg_roles where rolname = 'kyber_serve_user') then create role kyber_serve_user; end if;
      end $$`);
    const dbUrl = Object.assign(new URL(url!), { pathname: `/${DB}` }).href;
    db = postgres(dbUrl, { max: 2, onnotice: () => {} });
    await db.unsafe(`
      create extension kyber;
      create schema api;
      create schema auth;
      grant usage on schema api, auth to kyber_serve_anon, kyber_serve_user;
      alter default privileges in schema api revoke execute on functions from public;

      create function auth.uid() returns text language sql stable
        return nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub';

      create table todos (
        id bigint generated always as identity primary key, owner text not null default auth.uid(), org int not null,
        title text not null unique, done boolean not null default false, attachment text);
      create table members (org int, user_id text, primary key (org, user_id));
      grant select, insert, update, delete on todos, members to kyber_serve_user;

      create function auth.require_member(o int) returns boolean language plpgsql stable as $f$
      begin
        if auth.uid() is null then raise exception 'Sign in first' using errcode = 'PT401'; end if;
        if not exists (select from members m where m.org = o and m.user_id = auth.uid()) then
          raise exception 'Not a member of org %', o using errcode = 'PT403';
        end if;
        return true;
      end $f$;

      create function api.my_todos() returns setof todos language sql stable
        begin atomic select * from todos where owner = auth.uid() order by id; end;
      comment on function api.my_todos() is 'The caller''s todos.';
      create function api.org_todos(org int) returns table (id bigint, title text, done boolean) language sql stable
        begin atomic select t.id, t.title, t.done from todos t where t.org = org_todos.org and auth.require_member(org_todos.org) order by t.id; end;
      create function api.add_todo(org int, title text, attachment text default null) returns todos language plpgsql as $f$
      declare r todos;
      begin
        perform auth.require_member(org);
        if attachment is not null and split_part(attachment, '/', 1) <> auth.uid() then
          raise exception 'Not your file' using errcode = 'PT403';
        end if;
        insert into todos (org, title, attachment) values (add_todo.org, add_todo.title, add_todo.attachment) returning * into r;
        return r;
      end $f$;
      create function api.join_org(org int) returns void language sql begin atomic insert into members values (org, auth.uid()); end;
      create function api.leave_org(org int) returns void language sql
        begin atomic delete from members m where m.org = leave_org.org and m.user_id = auth.uid(); end;
      create function api.todo_count() returns bigint language sql stable begin atomic select count(*) from todos where owner = auth.uid(); end;
      create function api.whoami() returns text language sql stable return auth.uid();
      create function api.titles() returns setof text language sql stable begin atomic select title from todos where owner = auth.uid() order by title; end;
      create function api.echo(x int) returns int language sql immutable return x;
      create function api.echo(x text) returns text language sql immutable return x;
      grant execute on all functions in schema api to kyber_serve_user;
      grant execute on function api.whoami() to kyber_serve_anon;
    `);
    uploads = mkdtempSync(join(tmpdir(), "kyber-serve-"));
    server = await serve({ url: dbUrl, schema: "api", auth: { app: { jwt: { secret: SECRET, role: "kyber_serve_user" } } }, anon: "kyber_serve_anon", uploads: { dir: uploads, maxBytes: 1024 } });
    base = await server.listen(0);
  });

  after(async () => {
    await server?.close();
    await db?.end();
    if (admin) {
      await dropWithWorker(admin, DB);
      await admin.end();
    }
    if (uploads) rmSync(uploads, { recursive: true, force: true });
  });

  test("a call runs its function as the caller's role, with the caller's claims", async () => {
    const ada = as("ada");
    await ada.join_org({ org: 1 });
    const todo = await ada.add_todo({ org: 1, title: "ship" });
    assert.deepEqual(todo, { id: todo!.id, owner: "ada", org: 1, title: "ship", done: false, attachment: null });
    assert.equal(typeof todo!.id, "string", "an int8 is its text");
    assert.deepEqual(await ada.my_todos(), [todo]);
    assert.deepEqual(await as("bo").my_todos(), [], "another caller's claims");
    assert.equal(await ada.whoami(), "ada");
    assert.equal(await ada.todo_count(), "1");
    assert.deepEqual(await ada.titles(), ["ship"]);
    assert.equal(await connect<Api>(base).whoami(), null, "no token: the anon role, with no claims");
  });

  test("the status is the one the function raises, or PostgREST's for the SQLSTATE", async () => {
    const status = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        assert.ok(e instanceof ApiError);
        return [e.status, e.code];
      }
      return [200, ""];
    };
    const ada = as("ada");
    const bo = as("bo");
    assert.deepEqual(await status(bo.org_todos({ org: 1 })), [403, "PT403"], "a reusable check that raises");
    assert.deepEqual(await status(bo.add_todo({ org: 1, title: "x" })), [403, "PT403"], "the same check, from another function");
    assert.deepEqual(await status(connect<Api>(base).my_todos()), [401, "42501"], "no EXECUTE, and no token");
    assert.deepEqual(await status(ada.join_org({ org: 1 })), [409, "23505"], "a unique violation");
    assert.deepEqual(await status(ada.add_todo({ org: 1, title: "ship" })), [409, "23505"]);
    assert.deepEqual(await status(ada.add_todo({ org: "one" as never, title: "x" })), [400, "22P02"], "a value its type refuses");
    assert.deepEqual(await status(ada.add_todo({ org: 1 } as never)), [400, "KY400"], "a missing argument");
    assert.deepEqual(await status(ada.add_todo({ org: 1, title: "x", nope: 1 } as never)), [400, "KY400"], "an argument it does not have");
    const missing = await post("nope", {}, tokenOf("ada"));
    assert.equal(missing.status, 404);
    const overloaded = (await (await post("echo", { x: 1 })).json()) as { message: string };
    assert.match(overloaded.message, /overloaded/);
  });

  test("a token that does not verify is 401, and so is one that has expired or has no exp", async () => {
    const exp = Math.floor(Date.now() / 1000) + 60;
    for (const token of [sign({ sub: "ada", exp }, "another secret, just as long as the first"), sign({ sub: "ada", exp: 1 }), sign({ sub: "ada" }), `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "ada", exp })).toString("base64url")}.`]) {
      const res = await post("whoami", {}, token);
      assert.equal(res.status, 401, token);
      assert.equal(((await res.json()) as { code: string }).code, "KY401");
    }
  });

  test("a live call delivers its result, then each change, as the caller", async () => {
    const ada = as("ada");
    const values: Todo[][] = [];
    await using live = await ada.my_todos.watch({}, { onValue: (v) => values.push(v) });
    assert.equal(live.status, "live");
    assert.deepEqual(
      live.data.map((t) => t.title),
      ["ship"],
    );
    const first = live.data[0];
    await ada.add_todo({ org: 1, title: "test" });
    await until("the added todo", () => live.data.length === 2);
    assert.deepEqual(
      live.data.map((t) => t.title),
      ["ship", "test"],
    );
    assert.equal(live.data[0], first, "an unchanged row is the same object");
    await db.unsafe("update todos set done = true where title = 'ship'");
    await until("the change", () => live.data[0]!.done);
    await as("bo").join_org({ org: 1 });
    await as("bo").add_todo({ org: 1, title: "bo's" });
    await sleep(200);
    assert.equal(live.data.length, 2, "another caller's row is not in it");
    assert.ok(values.length >= 2);
    await using count = await ada.todo_count.watch();
    assert.equal(count.data, "2");
    await ada.add_todo({ org: 1, title: "third" });
    await until("the count", () => count.data === "3");
  });

  test("a client that leaves ends its live call's query on the server", async () => {
    const subscriptions = async () => (JSON.parse((await db.unsafe("select kyber.server() as s"))[0]!.s as string) as { subscriptions: number }).subscriptions;
    const none = async (what: string) => {
      const deadline = Date.now() + 10_000;
      while ((await subscriptions()) > 0) {
        assert.ok(Date.now() < deadline, what);
        await sleep(50);
      }
    };
    await none("a live call closed in an earlier test outlived its client");
    const live = await as("ada").whoami.watch();
    assert.equal(await subscriptions(), 1);
    live.close();
    await none("the live query outlived its client");
  });

  test("a live call of a VOLATILE function is refused with 405", async () => {
    const res = await fetch(`${base}/rpc/join_org`, { method: "POST", headers: { accept: "text/event-stream", authorization: `Bearer ${tokenOf("ada")}` }, body: '{"org":2}' });
    assert.equal(res.status, 405);
  });

  test("a live call ends with the status its function raises once the caller loses access", async () => {
    const cy = as("cy");
    await cy.join_org({ org: 1 });
    const errors: ApiError[] = [];
    const live: Live<unknown> = await cy.org_todos.watch({ org: 1 }, { onError: (e) => errors.push(e) });
    assert.ok((live.data as unknown[]).length >= 3);
    await cy.leave_org({ org: 1 });
    await until("the error", () => errors.length === 1);
    assert.equal(errors[0]!.status, 403);
    assert.equal(live.status, "error");
  });

  test("a live stream ends when its token does, and the client reconnects with a fresh one", async () => {
    let tokens = 0;
    const api = connect<Api>(base, { token: () => (++tokens === 1 ? tokenOf("ada", 1) : tokenOf("ada")) });
    const statuses: string[] = [];
    await using live = await api.my_todos.watch({}, { onStatus: (s) => statuses.push(s) });
    await until("the reconnect", () => statuses.includes("connecting") && live.status === "live", 15_000);
    assert.ok(tokens >= 2);
    await as("ada").add_todo({ org: 1, title: "after the token" });
    await until("a change after it", () => live.data.some((t) => t.title === "after the token"));
  });

  test("a live call that names the result it holds is answered ok, and one that names another is sent the result", async () => {
    const open = (have?: string) =>
      fetch(`${base}/rpc/my_todos`, { method: "POST", headers: { accept: "text/event-stream", authorization: `Bearer ${tokenOf("ada")}`, ...(have ? { "kyber-have": have } : {}) }, body: "{}" });
    const firstEvent = async (res: Response) => {
      const reader = res.body!.getReader();
      let text = "";
      while (!text.includes("\n\n")) text += new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      const [, name, data] = /^event: (.*)\ndata: (.*)$/m.exec(text)!;
      return { name, data };
    };
    const value = await firstEvent(await open());
    assert.equal(value.name, "value");
    const hash = `sha256:${createHash("sha256").update(value.data!).digest("hex")}`;
    assert.deepEqual(await firstEvent(await open(hash)), { name: "ok", data: "{}" });
    assert.equal((await firstEvent(await open(`sha256:${"0".repeat(64)}`))).name, "value");
  });

  test("a client's live calls share one response, and a call added sends it again, the others answered ok", async () => {
    const r = recorder();
    const api = connect<Api>(base, { token: () => tokenOf("ada"), fetch: r.fetch });
    const lives = await Promise.all([api.my_todos.watch(), api.todo_count.watch(), api.whoami.watch(), api.titles.watch(), ...[1, 2, 3, 4].map(() => api.org_todos.watch({ org: 1 }))]);
    assert.equal(r.to("/live").length, 1, "eight calls made together go in one request");
    assert.equal(r.to("/live")[0]!.events.filter((e) => e === "value").length, 8);
    const values: number[] = [];
    await using more = await api.my_todos.watch({}, { onValue: () => values.push(1) });
    assert.equal(r.to("/live").length, 2);
    const second = r.to("/live")[1]!;
    await until("the second response's ready", () => second.events.includes("ready"));
    assert.deepEqual(
      second.events.filter((e) => e !== "ready").sort(),
      ["ok", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "value"],
    );
    await until("the first response's end", () => r.to("/live")[0]!.ended);
    await as("ada").add_todo({ org: 1, title: "seen by every call" });
    await until("the write in every call", () => [lives[0]!, more].every((l) => (l.data as Todo[]).some((t) => t.title === "seen by every call")) && (lives[4]!.data as Todo[]).some((t) => t.title === "seen by every call"));
    assert.ok(values.length >= 1);
    for (const l of lives) l.close();
  });

  test("a call that fails ends alone, and one that leaves is dropped from the server's next response", async () => {
    const subscriptions = async () => (JSON.parse((await db.unsafe("select kyber.server() as s"))[0]!.s as string) as { subscriptions: number }).subscriptions;
    const r = recorder();
    const api = connect<Api>(base, { token: () => tokenOf("ada"), fetch: r.fetch });
    const [mine, theirs, name] = await Promise.allSettled([api.my_todos.watch(), api.org_todos.watch({ org: 77 }), api.whoami.watch()]);
    assert.equal(mine.status, "fulfilled");
    assert.equal(name.status, "fulfilled");
    assert.equal(theirs.status, "rejected");
    assert.equal(((theirs as PromiseRejectedResult).reason as ApiError).status, 403);
    const before = await subscriptions();
    (name as PromiseFulfilledResult<Live<string | null>>).value.close();
    const deadline = Date.now() + 10_000;
    while ((await subscriptions()) >= before) {
      assert.ok(Date.now() < deadline, "the call that left still has a query on the server");
      await sleep(50);
    }
    assert.equal((mine as PromiseFulfilledResult<Live<Todo[]>>).value.status, "live");
    (mine as PromiseFulfilledResult<Live<Todo[]>>).value.close();
  });

  test("a live call reconnected after its token ran out is answered ok, and its value is not handed out again", async () => {
    const r = recorder();
    // Each token is good for one to two seconds, and each response ends when its token does.
    const api = connect<Api>(base, { token: () => tokenOf("ada", 2), fetch: r.fetch });
    let values = 0;
    await using live = await api.my_todos.watch({}, { onValue: () => values++ });
    const firsts = () => r.to("/live").map((q) => q.events.find((e) => e !== "ready"));
    await until("two reconnects", () => firsts().filter((e) => e !== undefined).length >= 3, 15_000);
    assert.deepEqual(firsts().slice(0, 3), ["value", "ok", "ok"]);
    assert.equal(values, 0);
    assert.equal(live.status, "live");
  });

  test("live calls work through a balancer that sends each request to another server", async () => {
    const dbUrl = Object.assign(new URL(url!), { pathname: `/${DB}` }).href;
    const second = await serve({ url: dbUrl, schema: "api", auth: { app: { jwt: { secret: SECRET, role: "kyber_serve_user" } } }, anon: "kyber_serve_anon" });
    const targets = [new URL(base), new URL(await second.listen(0))];
    let turn = 0;
    const balancer = http.createServer((req, res) => {
      const to = targets[turn++ % 2]!;
      const out = http.request({ host: to.hostname, port: to.port, path: req.url, method: req.method, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(res);
      });
      req.pipe(out);
      res.on("close", () => out.destroy());
    });
    await new Promise<void>((resolve) => balancer.listen(0, "127.0.0.1", resolve));
    try {
      const api = connect<Api>(`http://127.0.0.1:${(balancer.address() as { port: number }).port}`, { token: () => tokenOf("ada") });
      const first = await Promise.all([api.my_todos.watch(), api.todo_count.watch()]);
      await using added = await api.titles.watch();
      await as("ada").add_todo({ org: 1, title: "through the balancer" });
      await until("the write in each call", () => (first[0]!.data as Todo[]).some((t) => t.title === "through the balancer") && added.data.includes("through the balancer"));
      for (const l of first) l.close();
    } finally {
      balancer.closeAllConnections();
      balancer.close();
      await second.close();
    }
  });

  test("an upload is kept under its uploader, and a function decides what its key may be used for", async () => {
    const ada = as("ada");
    const file = await ada.$upload(new Blob(["hello"], { type: "text/plain" }), "a.txt");
    assert.match(file.key, /^ada\/[0-9a-f-]{36}$/);
    assert.deepEqual({ size: file.size, type: file.type, name: file.name }, { size: 5, type: "text/plain", name: "a.txt" });
    const res = await fetch(`${base}${file.url}`);
    assert.equal(res.headers.get("content-type"), "text/plain");
    assert.equal(await res.text(), "hello");
    const todo = await ada.add_todo({ org: 1, title: "with a file", attachment: file.key });
    assert.equal(todo!.attachment, file.key);
    await assert.rejects(as("bo").add_todo({ org: 1, title: "not mine", attachment: file.key }), (e) => e instanceof ApiError && e.status === 403);
    await assert.rejects(connect<Api>(base).$upload(new Blob(["x"])), (e) => e instanceof ApiError && e.status === 401);
    await assert.rejects(ada.$upload(new Blob([new Uint8Array(2048)])), (e) => e instanceof ApiError && e.status === 413);
  });

  test("the server serves its functions' types, and reads them again on NOTIFY", async () => {
    const types = await (await fetch(`${base}/api.d.ts`)).text();
    assert.ok(types.includes("  /** The caller's todos. */\n  my_todos: { args: { }; result: { id: string; owner: string; org: number; title: string; done: boolean; attachment: string | null }[]; live: true };"), types);
    // A SQL function's body is read as the query it is: its columns and its count are not null.
    assert.ok(types.includes("org_todos: { args: { org: number }; result: { id: string; title: string; done: boolean }[]; live: true };"), types);
    assert.ok(types.includes("todo_count: { args: { }; result: string; live: true };"), types);
    assert.ok(types.includes("titles: { args: { }; result: string[]; live: true };"), types);
    // A PL/pgSQL body is not read, and may return NULL, which a call answers as a row of nulls.
    assert.ok(types.includes("add_todo: { args: { org: number; title: string; attachment?: string }; result: { id: string | null; owner: string | null; org: number | null; title: string | null; done: boolean | null; attachment: string | null }; live: false };"), types);
    assert.ok(!types.includes("echo"), "an overloaded function is not served");
    await db.unsafe("create function api.hello() returns text language sql immutable return 'hi'; grant execute on function api.hello() to kyber_serve_user");
    await db.unsafe("notify kyber_serve, 'reload'");
    await until("the reload", () => server.catalog.functions.has("hello"));
    assert.equal(await (await post("hello", {}, tokenOf("ada"))).json(), "hi");
  });

  test("every value a call answers is one its declared type holds, of each kind of Postgres type", async () => {
    await db.unsafe(`
      create type api.mood as enum ('sad', 'ok');
      create type api.place as (street text, n int);
      create domain api.positive as int check (value > 0);
      create domain api.here as api.place;
      create type api."Odd one" as ("a ""b""" text);
      create type api.visit as (
        big int8, num numeric, score float8, ok boolean, mood api.mood, pos api.positive, at timestamptz, wait interval, by bytea, note text, "Its note" text,
        doc jsonb, pt point, texts text[], i8s int8[], positives api.positive[], place api.place, places api.place[], here api.here, odd api."Odd one");
      create table stops (id int primary key, place api.place not null, score float8);
      insert into stops values (1, row('main', 1), 1.5);
      grant select on stops to kyber_serve_user;
      create function api.kinds() returns table (
        b boolean, i2 int2, i4 int4, i8 int8, o oid, f4 real, f8 float8, num numeric(6, 2), t text, ch char(2), u uuid, by bytea,
        d date, tm time, ts timestamp, tz timestamptz, iv interval, ttz timetz,
        mood api.mood, moods api.mood[], place api.place, places api.place[], pos api.positive, positives api.positive[],
        r int4range, mr int4multirange, ints int[], i8s int8[], nums numeric[], texts text[],
        pt point, bx box, ip inet, x xml, vb varbit, m money, tsv tsvector, i2v int2vector,
        js json, jb jsonb, jbs jsonb[], nothing text,
        nan float8, inf real, floats float8[], boxes box[], bits bit(2)[], here api.here, stop stops
      ) language sql stable begin atomic
        select true, 1::int2, 2, 3::int8, 4::oid, 1.5::real, 2.5::float8, 3.25, 'text', 'ab', '00000000-0000-0000-0000-000000000001'::uuid, '\\x0102'::bytea,
          '2026-01-02'::date, '03:04:05.678'::time, '2026-01-02 03:04:05.678'::timestamp, '2026-01-02 03:04:05.678+00'::timestamptz, '1 day 2 hours'::interval, '03:04:05+01'::timetz,
          'ok'::api.mood, array['sad', null]::api.mood[], row('main', 1)::api.place, array[row('side', 2)::api.place, null], 5::api.positive, array[6, null]::api.positive[],
          int4range(1, 3), '{[1,2), [5,6)}'::int4multirange, array[1, null], array[7::int8], array[1.5], array['a', null],
          point(1, 2), box(point(0, 0), point(1, 1)), '10.0.0.1'::inet, '<a/>'::xml, B'101', 1.5::money, 'a b'::tsvector, '1 2'::int2vector,
          '{"a": [1, "b", null]}'::json, '{"a": {"b": true}}'::jsonb, array['{"c": 1}'::jsonb, null], null::text,
          'NaN'::float8, '-Infinity'::real, array[1.5, 'NaN', 'Infinity', null]::float8[], array[box(point(0, 0), point(1, 1)), null], array[B'10', null], row('here', 3)::api.here, (select s from stops s where id = 1);
      end;
      create function api.doc(n int) returns jsonb language sql stable begin atomic
        select jsonb_build_object('n', n, 'big', 9007199254740993::int8, 'num', 1.5, 'tags', jsonb_build_array('a', 1), 'none', null::text,
          'nested', jsonb_build_object('ok', true), 'list', (select jsonb_agg(jsonb_build_object('i', i) order by i) from generate_series(1, 2) i));
      end;
      create function api.moods() returns setof api.mood language sql stable begin atomic select unnest(enum_range(null::api.mood)); end;
      create function api.pair(out a int, out b text) language sql stable begin atomic select 1, 'x'; end;
      create function api.nowhere() returns api.place language sql stable begin atomic select null::api.place; end;
      create function api.none() returns setof int language sql stable begin atomic select 1 where false; end;
      create function api.take(p api.place, big int8, doc jsonb, ints int[], mood api.mood) returns table (p api.place, big int8, doc jsonb, ints int[], mood api.mood)
        language sql stable begin atomic select take.p, take.big, take.doc, take.ints, take.mood; end;
      create function api.visit(v api.visit) returns api.visit language sql stable begin atomic select v; end;
      create function api.visits(vs api.visit[]) returns api.visit[] language sql stable begin atomic select vs; end;
      create function api.heres(hs api.here[]) returns setof api.here language sql stable begin atomic select unnest(hs); end;
      create function api.all_stops() returns setof stops language sql stable begin atomic select * from stops order by id; end;
      create function api.first(x anyelement, out a int, out b int) language sql immutable as 'select 1, 2';
      grant execute on all functions in schema api to kyber_serve_user;
    `);
    await db.unsafe("notify kyber_serve, 'reload'");
    await until("the reload", () => server.catalog.functions.has("take"), 60_000);
    assert.ok(server.catalog.refused.some((r) => r.startsWith("first: could not determine polymorphic type")), "a function whose call has no type is refused, with Postgres's reason");
    const types = await (await fetch(`${base}/api.d.ts`)).text();
    assert.ok(types.includes("moods: { args: { }; result: (\"sad\" | \"ok\")[]; live: true };"), types);
    assert.ok(types.includes("pair: { args: { }; result: { a: number; b: string }; live: true };"), types);
    // The JSON a function builds, by its shape.
    assert.ok(types.includes("tags: [string, number]; none: string | null; nested: { ok: boolean }; list: { i: number }[] | null }; live: true };"), types);

    assert.ok(types.includes('all_stops: { args: { }; result: { id: number; place: { street: string | null; n: number | null }; score: number | "NaN" | "Infinity" | "-Infinity" | null }[]; live: true };'), types);

    // A composite whose fields are each written as a column of their type is, and which a call takes as it answers it.
    const visit = {
      big: "9007199254740993", num: "1.50", score: "NaN", ok: false, mood: "ok", pos: 5, at: "2026-01-02T03:04:05.678901Z", wait: "P1DT2H", by: "\\x0102", note: 'a "b", (c) \\ d\n', "Its note": "",
      doc: { a: ['"', null, { b: "\\" }] }, pt: "(1,2)", texts: ["", null, "NULL", '{"x"}'], i8s: ["9007199254740993"], positives: [6, null],
      place: { street: 'x"y', n: null }, places: [{ street: null, n: null }, null, { street: "\\", n: 2 }], here: { street: ",", n: 1 }, odd: { 'a "b"': null },
    };
    const empty = Object.fromEntries(Object.keys(visit).map((k) => [k, null]));
    const same: Record<string, unknown> = { visit, visits: [visit, null, empty], heres: [visit.place, visit.here], all_stops: [{ id: 1, place: { street: "main", n: 1 }, score: 1.5 }] };
    const args: Record<string, Record<string, unknown>> = {
      visit: { v: visit }, visits: { vs: same.visits }, heres: { hs: same.heres }, all_stops: {},
      kinds: {}, doc: { n: 1 }, moods: {}, pair: {}, nowhere: {}, none: {}, join_org: { org: 9 },
      take: { p: { street: "x", n: null }, big: "9007199254740993", doc: { any: ["json"] }, ints: [1, null], mood: "sad" },
    };
    const lines = ['import type { Api } from "./api.ts";'];
    for (const [name, a] of Object.entries(args)) {
      const res = await post(name, a, tokenOf("ada"));
      assert.equal(res.status, 200, `${name}: ${await res.clone().text()}`);
      if (name in same) assert.deepEqual(await res.clone().json(), same[name], name);
      lines.push(`export const ${name}_args: Api["${name}"]["args"] = ${JSON.stringify(a)};`, `export const ${name}: Api["${name}"]["result"] = ${await res.text()};`);
    }
    const dir = mkdtempSync(join(tmpdir(), "kyber-serve-types-"));
    try {
      writeFileSync(join(dir, "api.ts"), types);
      writeFileSync(join(dir, "check.ts"), `${lines.join("\n")}\n`);
      const options = { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, noEmit: true, allowImportingTsExtensions: true, module: "preserve", target: "esnext", types: [] };
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: options, files: ["check.ts"] }));
      const tsc = fileURLToPath(new URL("../node_modules/.bin/tsc", import.meta.url));
      try {
        execFileSync(tsc, ["-p", dir], { encoding: "utf8" });
      } catch (e) {
        assert.fail(`${(e as { stdout: string }).stdout}\n${lines.join("\n")}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // A live call writes them as a call does, in its result and in its changes.
    type Stop = { id: number; place: Record<string, unknown>; score: number | string | null };
    const ada = connect<{ all_stops: { args: {}; result: Stop[]; live: true } }>(base, { token: () => tokenOf("ada") });
    {
      await using live = await ada.all_stops.watch();
      assert.deepEqual(live.data, same.all_stops);
      await db.unsafe(`update stops set place = row('a "b"', null), score = 'NaN'; insert into stops values (2, row(null, null), '-Infinity')`);
      await until("the change", () => live.data.length === 2);
      assert.deepEqual(live.data, [{ id: 1, place: { street: 'a "b"', n: null }, score: "NaN" }, { id: 2, place: { street: null, n: null }, score: "-Infinity" }]);
    }

    // A type changed since the server read it is refused, not read as the fields it had.
    await db.unsafe("alter type api.place add attribute more text cascade");
    await assert.rejects(ada.all_stops(), (e) => e instanceof ApiError && e.status === 500 && /^The type api\.place has changed .* NOTIFY kyber_serve, 'reload'/.test(e.message));
    await db.unsafe("notify kyber_serve, 'reload'");
    await until("the reload", () => server.declarations().includes("more: string | null"), 60_000);
    assert.deepEqual((await ada.all_stops())[1]!.place, { street: null, n: null, more: null });
  });
});
