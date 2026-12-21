// `useLive` (react.ts) in React's own renderer, on a server that speaks what `serve()` sends: no database.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Window } from "happy-dom";
import { sleep } from "./helpers.ts";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
const { act, createElement, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { renderToString } = await import("react-dom/server");
const { useLive } = await import("../src/react.ts");

const open: { path: string; res: http.ServerResponse }[] = [];
const server = http.createServer((req, res) => {
  const it = { path: req.url!, res };
  open.push(it);
  res.on("close", () => open.splice(open.indexOf(it), 1));
  res.writeHead(200, { "content-type": "text/event-stream" });
  send(it.path, "value", [{ id: 1, title: `first of ${it.path}` }]);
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
