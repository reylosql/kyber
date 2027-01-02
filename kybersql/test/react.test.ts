// `useLive` (react.ts) in React's own renderer, on a server that speaks what `sse()` sends: no database.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Window } from "happy-dom";
import type { LiveResponse } from "../src/wire.ts";
import { sleep } from "./helpers.ts";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, addEventListener: window.addEventListener.bind(window), IS_REACT_ACT_ENVIRONMENT: true });
const { act, createElement, StrictMode } = await import("react");
const { createRoot, hydrateRoot } = await import("react-dom/client");
const { renderToString } = await import("react-dom/server");
const { useLive } = await import("../src/react.ts");

const open: { path: string; res: http.ServerResponse }[] = [];
const asked: string[] = [];
let down = false;
const server = http.createServer((req, res) => {
  const it = { path: req.url!, res };
  asked.push(it.path);
  if (down) return void res.writeHead(500).end();
  open.push(it);
  res.on("close", () => open.splice(open.indexOf(it), 1));
  res.writeHead(200, { "content-type": "text/event-stream" });
  const { authorization } = req.headers;
  if (authorization) res.write(`event: value\ndata: ${JSON.stringify([{ id: 1, title: `${authorization}'s` }])}\n\n`);
  else send(it.path, "value", [{ id: 1, title: `first of ${it.path}` }]);
});
const send = (path: string, event: string, data: unknown) => {
  for (const o of open) if (o.path === path) o.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};
let base = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const settle = () => act(() => sleep(60));

test("components show the result and each change over one connection, and end it when the last goes", async () => {
  type Todo = { id: number; title: string };
  let renders = 0;
  const List = ({ path }: { path: string | null }) => {
    renders++;
    const { data, status } = useLive<Todo[]>(path && base + path);
    return createElement("p", null, `${status}:${data?.map((t) => t.title).join(",")}`);
  };
  const App = ({ path }: { path: string | null }) => createElement(StrictMode, null, createElement(List, { path }), createElement(List, { path }));
  assert.match(renderToString(createElement(App, { path: "/a" })), /connecting:undefined.*connecting:undefined/, "a server's render waits for nothing");

  const element = window.document.createElement("div");
  const root = createRoot(element as never);
  await act(() => root.render(createElement(App, { path: "/a" })));
  await settle();
  assert.equal(element.innerHTML, "<p>live:first of /a</p><p>live:first of /a</p>");
  assert.deepEqual(open.map((o) => o.path), ["/a"], "strict mode's second mount kept the connection of the first");

  send("/a", "changes", { events: [{ kind: "added", newIndex: 0, row: { id: 2, title: "b" } }, { kind: "moved", oldIndex: 1, newIndex: 0 }], txids: ["7"] });
  await settle();
  assert.equal(element.textContent, "live:first of /a,blive:first of /a,b");
  const quiet = renders;
  await act(() => root.render(createElement(App, { path: "/b" })));
  assert.equal(element.textContent, "connecting:undefinedconnecting:undefined", "another URL's rows are never shown as this one's");
  await settle();
  assert.equal(element.textContent, "live:first of /blive:first of /b");
  assert.deepEqual(open.map((o) => o.path), ["/b"]);
  assert.ok(renders > quiet);
  await act(() => root.render(createElement(App, { path: null })));
  await settle();
  assert.deepEqual(open, []);
  await act(() => root.unmount());
});

test("a URL read with other headers is another connection, and never shows what the first was sent", async () => {
  const List = ({ as }: { as: string }) => {
    const { data } = useLive<{ title: string }[]>(`${base}/mine`, { headers: { authorization: as } });
    return createElement("p", null, String(data?.map((t) => t.title)));
  };
  const element = window.document.createElement("div");
  const root = createRoot(element as never);
  const show = (...who: string[]) => act(() => root.render(createElement("main", null, ...who.map((as) => createElement(List, { as })))));
  await show("ada", "ada", "bob");
  await settle();
  assert.equal(element.innerHTML, "<main><p>ada's</p><p>ada's</p><p>bob's</p></main>");
  assert.equal(open.length, 2);
  await show("bob", "cy", "bob");
  assert.equal(element.innerHTML, "<main><p>bob's</p><p>undefined</p><p>bob's</p></main>", "nothing of the last person's while the next one's is asked for");
  await settle();
  assert.equal(element.innerHTML, "<main><p>bob's</p><p>cy's</p><p>bob's</p></main>");
  assert.equal(open.length, 2, "the first person's ended");
  await act(() => root.unmount());
});

test("a page that is back asks again at once, live or waiting to retry", async () => {
  /** How many times the page asks within half a second of these events. */
  const askedOn = async (...events: string[]) => {
    const before = asked.length;
    await act(() => {
      for (const event of events) (event === "pageshow" ? window : window.document).dispatchEvent(Object.assign(new window.Event(event), { persisted: true }));
    });
    await act(() => sleep(500));
    return asked.length - before;
  };
  const Page = () => createElement("p", null, useLive(`${base}/back`).status);
  const element = window.document.createElement("div");
  const root = createRoot(element as never);
  await act(() => root.render(createElement(Page)));
  await settle();
  assert.equal(element.textContent, "live");
  assert.equal(await askedOn("visibilitychange"), 0, "it heard from the server a moment ago");
  assert.equal(await askedOn("resume"), 1);
  down = true;
  for (const { res } of open) res.destroy();
  // Each failure doubles the wait before the next, to seconds.
  while (await askedOn("none")) assert.equal(element.textContent, "connecting");
  assert.equal(await askedOn("visibilitychange"), 1);
  assert.equal(await askedOn("resume"), 1);
  down = false;
  assert.equal(await askedOn("resume", "pageshow"), 1, "a page gone back to hears both");
  assert.equal(element.textContent, "live");
  await act(() => root.unmount());
});

test("the rows a server rendered are shown until the first result, and never for another URL or other headers", async () => {
  type Todo = { id: number; title: string };
  type Props = { path: string | null; rows?: string; as?: string; key?: string };
  const seen = new Set<unknown>();
  const List = ({ path, rows, as }: Props) => {
    // New objects at each render, as an app that builds them in its component passes.
    const initialData = rows === undefined ? rows : [{ id: 1, title: rows }];
    const { data, status } = useLive<Todo[]>(path && base + path, { initialData, ...(as && { headers: { authorization: as } }) });
    if (status === "connecting" && data) seen.add(data);
    return createElement("p", null, `${status}:${data?.map((t) => t.title).join(",")}`);
  };
  const html = renderToString(createElement(List, { path: "/a", rows: "rendered" }));
  assert.equal(html, "<p>connecting:rendered</p>");
  const element = window.document.createElement("div");
  element.innerHTML = html;
  const mismatches: unknown[] = [];
  const root = await act(() => hydrateRoot(element as never, createElement(List, { path: "/a", rows: "rendered" }), { onRecoverableError: (e) => mismatches.push(e) }));
  /** What the page shows right after it is given these, before anything can have arrived. */
  const shown = async (props: Props) => {
    await act(() => root.render(createElement(List, props)));
    return element.textContent;
  };
  await settle();
  assert.deepEqual(mismatches, []);
  assert.equal(element.textContent, "live:first of /a");
  assert.equal(await shown({ path: "/b", rows: "rendered" }), "connecting:undefined", "they are /a's");
  // Until /a's own connection is dropped, a turn after its last reader left, its live result is still there to show.
  await settle();
  assert.equal(await shown({ path: "/a", rows: "rendered" }), "connecting:undefined", "and out of date since /a's own came");

  assert.equal(await shown({ path: "/mine", rows: "ada's first", as: "ada", key: "2" }), "connecting:ada's first", "another component takes its own");
  seen.clear();
  await shown({ path: "/mine", rows: "ada's first", as: "ada", key: "2" });
  await shown({ path: "/mine", rows: "ada's first", as: "ada", key: "2" });
  assert.ok(seen.size < 2, "one array until the result, for an effect that depends on it");
  assert.equal(await shown({ path: "/mine", rows: "ada's first", as: "bob", key: "2" }), "connecting:undefined", "never somebody else's");
  await settle();
  assert.equal(element.textContent, "live:bob's");

  assert.equal(await shown({ path: null, rows: "later", key: "3" }), "connecting:undefined", "no URL, no rows");
  assert.equal(await shown({ path: "/c", rows: "later", key: "3" }), "connecting:later", "nor are they lost");
  await act(() => root.unmount());
});

test("a server component's own rows are shown as the browser is sent them", () => {
  const GET = (): LiveResponse<{ id: bigint; at: Date; bytes: Uint8Array }[]> => undefined!;
  const rows = [{ id: 9007199254740993n, at: new Date(0), bytes: new Uint8Array([1, 255]) }];
  const List = () => {
    const { data } = useLive<typeof GET>("/own", { initialData: rows });
    return createElement("p", null, JSON.stringify(data));
  };
  assert.equal(renderToString(createElement(List)).replaceAll("&quot;", '"'), '<p>[{"id":"9007199254740993","at":"1970-01-01T00:00:00.000Z","bytes":"\\\\x01ff"}]</p>');
});
