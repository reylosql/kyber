import assert from "node:assert/strict";
import { test } from "node:test";
import type { PgClient } from "../src/client.ts";
import { Connections } from "../src/connections.ts";

test("ending while open_proxy is pending closes it without starting renewals", async (t) => {
  let opened!: (rows: string[][]) => void;
  const opening = new Promise<string[][]>((resolve) => (opened = resolve));
  const calls: string[] = [];
  const db = {
    typed: String,
    unsafe(text: string) {
      const name = /kyber\.(\w+)/.exec(text)![1]!;
      calls.push(name);
      const rows = name === "open_proxy" ? opening : Promise.resolve([["id", "token"]]);
      return Object.assign(rows, { values: () => ({ parsers: () => rows }) });
    },
  } as unknown as PgClient;
  const intervals = t.mock.method(globalThis, "setInterval", () => ({ unref() {} }));
  const client = new Connections(db, 3);
  const connection = client.open();
  const ending = client.end();
  assert.deepEqual(calls, ["open_proxy"]);
  opened([["proxy"]]);
  const [c] = await Promise.all([connection, ending]);
  assert.equal(await c.ended, "closed");
  assert.deepEqual(calls, ["open_proxy", "open_connection", "close_proxy"]);
  assert.equal(intervals.mock.callCount(), 0);
});
