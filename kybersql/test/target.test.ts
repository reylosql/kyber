// target_session_attrs as libpq reads it, against servers of each kind that report the two settings
// it turns on, as Postgres 14 and later do, and that report neither and are asked, as older ones are.
// test/replicas.test.ts checks it on a real primary and standby.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import postgres from "../src/index.ts";
import { auth, error, fakeServer, int32, message, ready } from "./fake-server.ts";

interface Kind {
  name: string;
  standby: boolean;
  /** default_transaction_read_only. */
  readOnly: boolean;
}

const KINDS: Kind[] = [
  { name: "primary", standby: false, readOnly: false },
  { name: "read-only primary", standby: false, readOnly: true },
  { name: "standby", standby: true, readOnly: false },
  { name: "read-only standby", standby: true, readOnly: true },
];

/** Which kinds each value settles on, as libpq's documentation has it. */
const SETTLES: Record<string, string[]> = {
  "": ["primary", "read-only primary", "standby", "read-only standby"],
  any: ["primary", "read-only primary", "standby", "read-only standby"],
  "read-write": ["primary"],
  "read-only": ["read-only primary", "standby", "read-only standby"],
  primary: ["primary", "read-only primary"],
  standby: ["standby", "read-only standby"],
  "prefer-standby": ["primary", "read-only primary", "standby", "read-only standby"],
};

const status = (key: string, value: string) => message("S", Buffer.from(`${key}\0${value}\0`));
const dataRow = (value: string) => {
  const count = Buffer.alloc(2);
  count.writeInt16BE(1);
  return message("D", Buffer.concat([count, int32(Buffer.byteLength(value)), Buffer.from(value)]));
};

/**
 * A server of `kind` that answers what postgres.js asks a server that reports neither setting, and
 * fails the first statement a client sends once it has kept the connection, naming the kind.
 */
async function server(kind: Kind, reports: boolean) {
  return await fakeServer(async (peer) => {
    await peer.next();
    const settings = reports ? [status("in_hot_standby", kind.standby ? "on" : "off"), status("default_transaction_read_only", kind.readOnly ? "on" : "off")] : [];
    peer.write(Buffer.concat([auth(0), ...settings, message("K", Buffer.concat([int32(1), int32(2)])), ready()]));
    let next = await peer.next();
    if (next.type === "Q" && next.body.toString().includes("pg_is_in_recovery")) {
      // transaction_read_only is on in hot standby, whatever the default.
      peer.write(Buffer.concat([dataRow(kind.readOnly || kind.standby ? "on" : "off"), dataRow(kind.standby ? "t" : "f"), ready()]));
      next = await peer.next();
    }
    if (next.type !== "X") peer.write(error("FATAL", "57P01", kind.name));
    peer.end();
  });
}

/** The kind of the server among `kinds` a client with `attrs` settles on, or undefined where it refuses them all. */
async function settles(attrs: string, kinds: Kind[], reports: boolean, via: "options" | "url" = "options"): Promise<string | undefined> {
  const servers = await Promise.all(kinds.map((k) => server(k, reports)));
  const hosts = servers.map(() => "127.0.0.1");
  const ports = servers.map((s) => s.port);
  const sql =
    via === "url"
      ? postgres(`postgres://u@${servers.map((s) => `127.0.0.1:${s.port}`).join(",")}/d?sslmode=disable${attrs ? `&target_session_attrs=${attrs}` : ""}`, { max: 1, connect_timeout: 3, fetch_types: false })
      : postgres({ host: hosts, port: ports, user: "u", database: "d", ssl: false, max: 1, connect_timeout: 3, fetch_types: false, ...(attrs ? { target_session_attrs: attrs as "read-write" } : {}) });
  try {
    const e = (await sql`select 1`.then(
      () => assert.fail("a fake server answers no statement"),
      (e: unknown) => e,
    )) as { message: string; code?: string };
    if (e.code === "CONNECTION_DESTROYED") return undefined;
    assert.ok(KINDS.some((k) => k.name === e.message), String(e.message));
    return e.message;
  } finally {
    await sql.end();
    await Promise.all(servers.map((s) => s.close()));
  }
}

for (const reports of [true, false]) {
  describe(reports ? "a server that reports in_hot_standby and default_transaction_read_only" : "a server asked whether it is read-only and in recovery", () => {
    for (const [attrs, kinds] of Object.entries(SETTLES)) {
      test(`target_session_attrs=${attrs || "(none)"} settles on ${kinds.join(", ")}`, async () => {
        for (const kind of KINDS) assert.equal(await settles(attrs, [kind], reports), kinds.includes(kind.name) ? kind.name : undefined, kind.name);
      });
    }
  });
}

describe("target_session_attrs among several servers", () => {
  const [primary, readOnlyPrimary, standby] = KINDS as [Kind, Kind, Kind, Kind];

  test("read-write passes over a standby, and a primary read-only by default, to the primary after them", async () => {
    assert.equal(await settles("read-write", [standby, readOnlyPrimary, primary], true), "primary");
    assert.equal(await settles("read-write", [standby, readOnlyPrimary, primary], true, "url"), "primary");
  });

  test("read-only passes over the primary to a standby after it", async () => {
    assert.equal(await settles("read-only", [primary, standby], true), "standby");
    assert.equal(await settles("read-only", [primary, standby], true, "url"), "standby");
  });

  test("read-write refuses when every server is a standby", async () => {
    assert.equal(await settles("read-write", [standby, standby], true), undefined);
  });

  test("a server that cannot be reached is passed over, as a server that does not fit is", async () => {
    const closed = await fakeServer(async (peer) => peer.end());
    const live = await server(primary, true);
    const sql = postgres({ host: ["127.0.0.1", "127.0.0.1"], port: [closed.port, live.port], user: "u", database: "d", ssl: false, max: 1, connect_timeout: 3, fetch_types: false, target_session_attrs: "read-write" });
    try {
      await assert.rejects(sql`select 1`, { message: "primary" });
    } finally {
      await sql.end();
      await Promise.all([closed.close(), live.close()]);
    }
  });
});
