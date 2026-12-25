/** A timer that keeps no process alive. On Cloudflare Workers with a compatibility date before 2026-02-10 a timer is a number, and has nothing to keep. */
export function unref(timer: NodeJS.Timeout): NodeJS.Timeout {
  (timer as { unref?: () => unknown }).unref?.();
  return timer;
}
