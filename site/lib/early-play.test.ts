import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { consumeEarlyPlay, earlyPlayScript } from './early-play.ts';

function makeEnv() {
  const listeners: Array<(e: { target: unknown }) => void> = [];
  const doc = {
    addEventListener(type: string, fn: (e: { target: unknown }) => void) {
      if (type === 'click') listeners.push(fn);
    },
    removeEventListener(type: string, fn: (e: { target: unknown }) => void) {
      if (type !== 'click') return;
      const i = listeners.indexOf(fn);
      if (i !== -1) listeners.splice(i, 1);
    },
  };
  const win: Record<string, unknown> = { document: doc };
  win.window = win;
  return { win, listeners };
}

test('earlyPlayScript records a pre-hydration Play click and consumeEarlyPlay clears it once', () => {
  const { win, listeners } = makeEnv();
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = win;
  try {
    vm.runInNewContext(earlyPlayScript, win);
    assert.equal(listeners.length, 1);

    // Unrelated click does nothing.
    listeners[0]!({ target: { nodeType: 1, closest: () => null } });
    assert.equal(win.__kyberPlayPending, undefined);

    // Click on a nested child inside button.kd-play sets pending.
    listeners[0]!({
      target: {
        nodeType: 3,
        parentElement: { closest: (sel: string) => (sel === 'button.kd-play' ? {} : null) },
      },
    });
    assert.equal(win.__kyberPlayPending, true);

    assert.equal(consumeEarlyPlay(), true);
    assert.equal(listeners.length, 0);
    assert.equal(consumeEarlyPlay(), false);

    // Re-running the inline script after hydration is a no-op.
    vm.runInNewContext(earlyPlayScript, win);
    assert.equal(listeners.length, 0);
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
  }
});

test('consumeEarlyPlay returns false and removes listener when Play was not clicked early', () => {
  const { win, listeners } = makeEnv();
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = win;
  try {
    vm.runInNewContext(earlyPlayScript, win);
    assert.equal(listeners.length, 1);
    assert.equal(consumeEarlyPlay(), false);
    assert.equal(listeners.length, 0);
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
  }
});
