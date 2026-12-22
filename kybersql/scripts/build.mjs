// Compiles src/ to dist/: JavaScript, and declarations whose relative imports name the .js files beside them (tsc rewrites the extensions in the JavaScript alone).
// `node scripts/build.mjs node-floor` compiles src/ and test/ to build-node/ instead, for the tests on the oldest Node.
import { execFileSync } from "node:child_process";
import { copyFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const [config, out, dist] = process.argv[2] === "node-floor" ? ["tsconfig.node-floor.json", "build-node", join(root, "build-node/src")] : ["tsconfig.build.json", "dist", join(root, "dist")];
rmSync(join(root, out), { recursive: true, force: true });
const tsc = join(root, "node_modules/typescript/bin/tsc");
execFileSync(process.execPath, [tsc, "-p", join(root, config)], { stdio: "inherit" });
// A module written in JavaScript, and its declarations, as they are.
for (const name of readdirSync(join(root, "src")))
  if (name.endsWith(".js")) for (const file of [name, name.replace(/\.js$/, ".d.ts")]) copyFileSync(join(root, "src", file), join(dist, file));
for (const name of readdirSync(dist)) {
  if (!name.endsWith(".d.ts")) continue;
  const file = join(dist, name);
  writeFileSync(file, readFileSync(file, "utf8").replace(/(from |import\()"(\.\.?\/[^"]+)\.ts"/g, '$1"$2.js"'));
}
