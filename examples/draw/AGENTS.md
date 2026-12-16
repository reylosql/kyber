# Working on Draw

## Deploying

draw.kybersql.com changes through [`deploy/rollout.sh`](deploy/README.md), which builds and tests the checkout, starts a new server beside the live one before switching, and rolls a bad switch back. `rollout.sh status` says whether the host has been adopted into its release layout. Adopting it restarts the service once, so it waits for Colin's go.

- On an adopted host, never copy files into `/opt/kyber-canvas`, edit its unit or restart `kyber-canvas` by hand. A file copied by hand skips the checks and leaves no release to roll back to. `rollout.sh rollback` is the way back.
- On a host not yet adopted, `rollout.sh` refuses, and a deploy by hand does what it would: run `nub run test` with `KYBER_TEST_BIN`, start the new `server.js` on a spare port against production with the service's environment, keep the old bundle, and put it back at once if the restarted service isn't ready.
- Build from a commit. `--allow-dirty` ships uncommitted changes, marked in the release's manifest.
- A page change whose build also changed `server.js` ships with `--static-only`, which keeps the live server.
- A refusal leaves the site as it was. Read why, fix the cause and run it again.
- A rollback runs the previous release's server, so a feature it lacks stops while it runs: say which in the handoff.
- The host's address and the `DRAW_SSH` wrapper stay out of the repository, in the root `AGENTS.local.md`.
- A change to `deploy/` runs `deploy/test/host.test.ts` ([how](deploy/README.md#tests)).
