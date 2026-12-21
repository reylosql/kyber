// libpq's target_session_attrs=read-write and read-only, which postgres.js 4.1.1 reads otherwise
// (porsager/postgres#1413): it calls a server read-only when default_transaction_read_only is on,
// and a hot standby of Postgres 14 or later reports that off, so read-write settles on a standby and
// read-only passes one over. libpq calls a server read-only when that setting is on or when it is in
// hot standby, and so does `open` here, which postgres.js calls in place of its own to open each
// connection of an instance. postgres.js still opens each server, one at a time: only the choice
// among them is this file's. The other values ask only whether a server is a standby, which
// postgres.js reads as libpq does. Remove this once postgres.js reads it as libpq does.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { load } from "./load.js";

/** The values whose choice of server is this file's. */
const READ_ONLY_ASKED = new Set(["read-write", "read-only"]);

/** A connection postgres.js opened and hands its pool. */
interface Ready {
  socket: { end(bytes: Uint8Array): void };
  attributes: { readOnly: boolean; standby: boolean };
  index?: number;
}

/** What postgres.js's `open` reads of an instance's options. */
interface Opening {
  host: (string | null)[];
  port: number[];
  path?: string;
  target_session_attrs?: string;
}

interface Signal {
  aborted: boolean;
  sockets: Set<unknown>;
}

/** postgres.js's `open`, which opens a connection to the first of `options.host` from `first` that fits its `target_session_attrs`. */
type Open = (options: Opening, signal: Signal, first?: number) => Promise<Ready>;

interface Startup {
  open: Open;
  /** The error postgres.js gives for a server it opened and closed again, unfit. */
  destroyed(options: Opening, host: string | null, port: number): unknown;
}

/** Terminate, the message that ends a session. */
const TERMINATE = new Uint8Array([0x58, 0, 0, 0, 4]);

let found: string | null | undefined;
let loading: Promise<Startup> | undefined;

/**
 * The directory of postgres.js's modules, beside the index kybersql imports, or null where there is
 * none to find, as in a bundle without postgres.js's files: there postgres.js chooses as it does.
 */
function modules(): string | null {
  if (found === undefined) {
    try {
      // A bundler may answer with a module's id in place of its path.
      const index: unknown = createRequire(import.meta.url).resolve("postgres");
      const dir = typeof index === "string" && isAbsolute(index) ? dirname(index) : "";
      found = dir && existsSync(join(dir, "startup.js")) && existsSync(join(dir, "errors.js")) ? dir : null;
    } catch {
      found = null;
    }
  }
  return found;
}

function startup(dir: string): Promise<Startup> {
  const module = (name: string) => load(pathToFileURL(join(dir, name)).href);
  return (loading ??= Promise.all([module("startup.js"), module("errors.js")]).then(([s, e]) => ({
    open: s.open,
    destroyed: (options, host, port) => e.Errors.connection("CONNECTION_DESTROYED", options, host, port),
  })));
}

/**
 * The `open` an instance needs for its `target_session_attrs`, as postgres.js parsed it, or
 * undefined where postgres.js's own chooses as libpq does.
 */
export function openFor(attrs: unknown): Open | undefined {
  const dir = typeof attrs === "string" && READ_ONLY_ASKED.has(attrs) ? modules() : null;
  return dir === null ? undefined : (options, signal, first) => open(startup(dir), options, signal, first);
}

/**
 * Each server in turn from `first`, as postgres.js's `open` takes them, opened by postgres.js with
 * any server fitting, and kept if it fits as libpq reads `target_session_attrs`. postgres.js asks a
 * server that reports neither setting, one before Postgres 14, for both, whatever the value: its
 * `transaction_read_only` is on in hot standby.
 */
async function open(loaded: Promise<Startup>, options: Opening, signal: Signal = { aborted: false, sockets: new Set() }, first = 0): Promise<Ready> {
  const { open: one, destroyed } = await loaded;
  const hosts = options.path ? [null] : options.host;
  const readOnly = options.target_session_attrs === "read-only";
  let last: unknown;
  for (let n = 0; n < hosts.length; n++) {
    const i = (first + n) % hosts.length;
    const host = hosts[i] ?? null;
    const port = options.port[i] || options.port[0]!;
    let ready: Ready;
    try {
      ready = await one({ ...options, host: [host], port: [port], target_session_attrs: "any" }, signal);
    } catch (e) {
      last = e;
      if (signal.aborted) throw e;
      continue;
    }
    if ((ready.attributes.readOnly || ready.attributes.standby) === readOnly) return Object.assign(ready, { index: i });
    ready.socket.end(TERMINATE);
    last = destroyed(options, host, port);
    if (signal.aborted) throw last;
  }
  throw last;
}
