// Runs test files, as many at once as there are servers, each with a server to itself: two files on one server disturb each other, as a role changed in one reruns every live query in every database, in the other's counts.
//
//   cd kybersql && node ../.github/scripts/test-files.mjs <port>[,<port>…] [node options] <file>…
//
// The servers are clusters of scripts/cluster.sh. The files start in the order given, so the longest go first. It prints what `node --test --test-reporter=spec` does, a file's output whole, and exits nonzero where that would. Node starts a process for each file, and hands them all one environment, so a process takes its server itself, before its file loads, with this module's other half.
import net from "node:net";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const servers = process.env.KYBER_TEST_SERVERS;
if (servers) await takeServer(servers.split(","));
else runFiles(process.argv[2].split(","), process.argv.slice(3));

/** Names the first server no other file has, in the variables a test reads (AGENTS.md). Listening on a port beside the server's claims it until this process ends, however it ends. Linux can refuse two that claim one at the same moment, so a process that got none tries again. */
async function takeServer(ports) {
  delete process.env.KYBER_TEST_SERVERS; // A worker or a process the file starts has its server already.
  for (const deadline = Date.now() + 30_000; ; await new Promise((resolve) => setTimeout(resolve, 100 * Math.random()))) {
    for (const port of ports.map(Number)) {
      const claim = net.createServer();
      if (!(await new Promise((resolve) => claim.once("error", () => resolve(false)).listen(port + 30, "127.0.0.1", () => resolve(true))))) continue;
      claim.unref();
      process.env.KYBER_TEST_PG = `postgres://postgres@127.0.0.1:${port}/postgres`;
      process.env.KYBER_TEST_PG_LOG = `/tmp/kyber-cluster-${port}.log`;
      process.env.KYBER_TEST_PORT = String(port + 40); // The first of the ports a file's own servers take.
      const file = process.argv[1].replace(/^.*\/(?=test\/)/, "");
      console.log(`${file} has the server on port ${port}`);
      process.once("exit", (code) => console.log(`${file} ${code ? "failed after" : "took"} ${Math.round(performance.now() / 1000)} s`));
      return;
    }
    if (Date.now() > deadline) throw new Error(`Every server has a file already: ${ports}`);
  }
}

function runFiles(ports, args) {
  process.env.KYBER_TEST_SERVERS = ports.join(",");
  const files = args.filter((a) => !a.startsWith("--"));
  const results = run({ files, concurrency: ports.length, execArgv: ["--import", import.meta.url, ...args.filter((a) => a.startsWith("--"))] });
  results.on("test:fail", (failed) => {
    if (failed.todo === undefined || failed.todo === false) process.exitCode = 1;
  });
  results.compose(spec).pipe(process.stdout);
}
