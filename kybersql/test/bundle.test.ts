// What an app bundles is what it imports: sse(), websocket() or generator() only where it is called, and nothing of the driver's or of
// Node's in what a browser loads. A bundler drops a module no import reaches (`sideEffects` in package.json), so
// this follows the imports that remain once types are gone. No database and no bundler.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const src = new URL("../src/", import.meta.url);

/** Every module a source file reaches by an import with a value in it: kybersql's own by file name, any other by its specifier. */
function reaches(file: string, seen = new Set<string>()): Set<string> {
  const code = readFileSync(new URL(file, src), "utf8");
  for (const [, names, from] of code.matchAll(/^(?:import|export)\s+(?!type\b)(?:([^;"=]*?)\sfrom\s+)?"([^"]+)";/gm)) {
    // Names in braces that are all types leave nothing.
    if (/^\{.*\}$/s.test(names ?? "") && names!.slice(1, -1).split(",").every((n) => !n.trim() || n.trim().startsWith("type "))) continue;
    const name = from!.replace(/^\.\//, "");
    if (seen.has(name)) continue;
    seen.add(name);
    if (from!.startsWith("./")) reaches(name, seen);
  }
  return seen;
}

test("nothing of the driver's imports serve.ts or generator.ts, so an app that serves no query does not bundle it", () => {
  assert.equal(JSON.parse(readFileSync(new URL("../package.json", src), "utf8")).sideEffects, false);
  for (const entry of ["compat.ts", "drizzle.ts", "kysely.ts", "effect.ts"])
    for (const module of ["serve.ts", "generator.ts", "asked.ts"]) assert.ok(!reaches(entry).has(module), `${entry} reaches ${module}`);
  assert.ok(!reaches("generator.ts").has("serve.ts"), "generator() brings what writes to a connection");
  assert.ok(reaches("compat.ts").has("live.ts"), "the imports were followed");
});

test("a browser loads the client and what it is sent, and React where it asked for it", () => {
  assert.deepEqual([...reaches("browser.ts")].sort(), ["source.ts", "wire.ts"]);
  assert.deepEqual([...reaches("react.ts")].sort(), ["react", "source.ts", "wire.ts"]);
  assert.deepEqual([...reaches("tanstack-db.ts")].sort(), ["source.ts", "wire.ts"], "TanStack DB's own is the app's to load");
});

test("what an app may import of each is what its docs name", async () => {
  assert.deepEqual(Object.keys(await import("../src/browser.ts")).sort(), ["ServedError", "watch"]);
  assert.deepEqual(Object.keys(await import("../src/react.ts")).sort(), ["ServedError", "useLive"]);
  assert.deepEqual(Object.keys(await import("../src/tanstack-db.ts")).sort(), ["ServedError", "kyberCollectionOptions"]);
});
