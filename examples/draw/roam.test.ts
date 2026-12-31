import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { SharedCanvas } from './src/canvas.ts';
import { paintStroke, shapes, type Stroke } from './src/paint.ts';
import type { Refresh } from './src/paper.ts';

/** A canvas on an 800 by 600 page, and what its page sent. */
async function page(roam: boolean, framed = false, source?: (url: string) => Promise<Response>) {
  const sent: string[] = [];
  const frames: FrameRequestCallback[] = [];
  let socket!: { readyState: number };
  let stream: { onmessage?: (e: { data: string }) => void };
  Object.assign(globalThis, {
    document: Object.assign(new EventTarget(), { hidden: false }), window: globalThis, parent: framed ? {} : globalThis, location: new URL('https://example.com'),
    matchMedia: () => ({ matches: true }),
    EventSource: class {
      onmessage?: (e: { data: string }) => void;
      constructor() { stream = this; }
      close() {}
    },
    WebSocket: class {
      constructor() { socket = this; }
      static OPEN = 1;
      readyState = 1;
      bufferedAmount = 0;
      send(text: string) { sent.push(...(JSON.parse(text) as { events: Array<{ type: string }> }).events.map((e) => e.type)); }
      close() {}
    },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn: FrameRequestCallback) => frames.push(fn), cancelAnimationFrame: () => {},
    fetch: source ?? (async (url: string) => url.endsWith('/live') ? new Response(null, { status: 404 }) : Response.json({ lastId: 0, now: Date.now(), events: [] })),
  });
  // A dot lays two images, its wash and its rim. Keep the layers each canvas was painted with.
  interface Image { layers: Image[]; marks?: number; width?: number }
  function make() {
    const layers: Image[] = [];
    let view = { a: 1, d: 1, e: 0, f: 0 };
    const saved: typeof view[] = [];
    const ctx = new Proxy({
      layers, getTransform: () => view,
      save: () => saved.push(view), restore: () => { view = saved.pop()!; },
      resetTransform: () => { view = { a: 1, d: 1, e: 0, f: 0 }; },
      setTransform: (a: number, _b: number, _c: number, d: number, e: number, f: number) => { view = { a, d, e, f }; },
      drawImage: (image: Image) => layers.push(image),
      stroke: () => { el.marks = (el.marks ?? 0) + 1; },
      clearRect: () => { layers.length = 0; el.marks = 0; },
    }, { get: (o, key) => key === 'canvas' ? el : Reflect.get(o, key) ?? (() => {}) });
    const el: EventTarget & Image & { getContext(): unknown } = Object.assign(new EventTarget(), {
      layers, ownerDocument: { createElement: make }, getContext: () => ctx,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }), setPointerCapture: () => {}, style: {}, width: 800, height: 600,
    });
    return el;
  }
  const canvas = make();
  const board = new SharedCanvas(canvas as unknown as HTMLCanvasElement, { api: '/api/demo', roam });
  await setImmediate();
  const frame = (at = performance.now()) => {
    for (const fn of frames.splice(0)) fn(at);
    return [...canvas.layers];
  };
  frame();
  let id = 0;
  const receive = (...types: string[]) => {
    const events = types.map((type) => ({ id: ++id, type, client: 'peer', at: Date.now(), data: { x: 1, y: 2, color: 'blue', width: 8 } }));
    stream.onmessage!({ data: JSON.stringify({ kind: 'batch', events }) });
  };
  const fire = (type: string, data: object, timeStamp?: number) => {
    const event = Object.assign(new Event(type, { cancelable: true }), data);
    if (timeStamp !== undefined) Object.defineProperty(event, 'timeStamp', { value: timeStamp });
    return canvas.dispatchEvent(event);
  };
  const mouse = (type: string, x: number, time: number) => fire(type, { pointerType: 'mouse', button: 0, pointerId: 9, clientX: x, clientY: 200 }, time);
  const finger = (type: string, pointerId: number, clientX: number, clientY: number) => fire(type, { pointerType: 'touch', button: 0, pointerId, clientX, clientY });
  const wheel = (data: object) => fire('wheel', { deltaX: 0, deltaY: 0, deltaMode: 0, clientX: 400, clientY: 300, ctrlKey: false, metaKey: false, ...data });
  const update = (data: object) => stream.onmessage!({ data: JSON.stringify(data) });
  return { board, socket, sent, finger, mouse, wheel, frame, receive, update, ctx: canvas.getContext() as CanvasRenderingContext2D };
}
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

test('a tap advances a pending hover timer, even if the canvas has gone quiet', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  const { board, mouse, sent, update } = await page(false);
  t.after(() => board.destroy());
  board.color = 'purple';
  board.width = 8;
  update({ kind: 'status', now: Date.now(), every: 100, active: 40 });
  mouse('pointermove', 10, 100);
  assert.deepEqual(sent.splice(0), ['cursor_moved']);
  t.mock.timers.tick(20);
  mouse('pointermove', 15, 120);
  t.mock.timers.tick(100);
  assert.equal(sent.length, 0);
  update({ kind: 'status', now: Date.now(), every: 16, active: 1 });
  mouse('pointerdown', 15, 220);
  assert.ok(sent.includes('drag_started'));
  mouse('pointerup', 15, 221);
  t.mock.timers.tick(16);
  assert.ok(sent.includes('drag_ended'));
});

test('a cut file must not erase a local line or split a pen held down while it reconnects', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  const { board, mouse, frame, sent } = await page(false, false, async (url) => {
    if (url.endsWith('/live')) return Response.json({ now: Date.now(), every: 10_000, copies: 1 });
    if (url.includes('/start/')) return Response.json({ now: 1_000_000, lastId: 3, paths: [] });
    return new Response(new ReadableStream<Uint8Array>({ start(c) { feed = c; } }));
  });
  t.after(() => board.destroy());
  const settle = async () => { for (let i = 0; i < 5; i++) await setImmediate(); };
  await settle();
  mouse('pointerdown', 60, 10);
  mouse('pointerup', 60, 20);
  mouse('pointerdown', 100, 30);
  mouse('pointermove', 160, 100);
  assert.equal(frame().length, 4);
  const cut = feed;
  feed.close();
  await settle();
  t.mock.timers.tick(2000);
  await settle();
  assert.notEqual(feed, cut);
  mouse('pointermove', 210, 2150);
  mouse('pointerup', 220, 2180);
  t.mock.timers.tick(100);
  assert.equal(frame().length, 4);
  assert.equal(sent.filter((type) => type === 'drag_started').length, 2);
  assert.equal(sent.filter((type) => type === 'drag_ended').length, 2);
});

test('after a refusal, restore older ink from this page without touching a newer local preview', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  const text = new TextEncoder();
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  let paper!: ReadableStreamDefaultController<Uint8Array>;
  const { board, mouse, frame, socket } = await page(false, false, async (url) => {
    if (url.endsWith('/live')) return Response.json({ now: Date.now(), every: 10_000, copies: 1 });
    if (url.endsWith('/live/100.bin')) return new Response(null, { status: 429 });
    const now = Math.floor(Date.now() / 10_000) * 10_000;
    return new Response(new ReadableStream<Uint8Array>({ start(c) {
      if (url.includes('/start/')) {
        paper = c;
        c.enqueue(text.encode(JSON.stringify({ now, lastId: now, paths: [], older: 1 }) + '\n'));
      } else feed = c;
    } }));
  });
  t.after(() => board.destroy());
  const settle = async () => { for (let i = 0; i < 4; i++) await setImmediate(); };
  await settle();
  const packets: Array<{ clientId: string; events: Array<{ type: string; data: { t: number } }> }> = [];
  Object.assign(socket, { send: (body: string) => packets.push(JSON.parse(body)) });
  mouse('pointerdown', 40, 10);
  mouse('pointerup', 45, 20);
  t.mock.timers.tick(100);
  assert.equal(board.status.state, 'offline');
  t.mock.timers.setTime(1_010_000);
  t.mock.timers.tick(2500);
  await settle();
  assert.ok(feed);
  mouse('pointerdown', 180, 2100);
  t.mock.timers.tick(100);
  assert.equal(frame().length, 2);
  // The first tap, then the down event of the new preview, are both in the file just opened.
  const rows = packets.flatMap(({ clientId, events }) => events.filter((e) => e.type.startsWith('drag_'))
    .map(({ type, data }) => ({ client: clientId, type, t: data.t, data })));
  assert.deepEqual(rows.map((e) => e.type), ['drag_started', 'drag_ended', 'drag_started']);
  feed.enqueue(text.encode(JSON.stringify({ kind: 'batch', events: rows.map((e, i) => ({ ...e, at: Date.now(), id: 1_010_001 + i })) }) + '\n'));
  await settle();
  assert.equal(frame().length, 4);
  mouse('pointermove', 190, 2400);
  mouse('pointerup', 230, 2500);
  t.mock.timers.tick(100);
  const again = feed;
  feed.close();
  await settle();
  t.mock.timers.tick(2000);
  await settle();
  assert.notEqual(feed, again);
  paper.enqueue(text.encode(JSON.stringify({ now: 1_010_000, lastId: 1_010_000, paths: [['peer', 'red', 3, 1_010_000, [10, 20], true]] }) + '\n'));
  paper.close();
  await settle();
  assert.equal(frame().length, 6, 'one piece of older ink and both local strokes');
});

test('reading a file of old frames cannot make old cursors look current', async (t) => {
  const { board, update } = await page(false);
  t.after(() => board.destroy());
  const old = Date.now() - 8000;
  const cursor = (id: string, now: number) => update({ kind: 'cursors', now, cursors: [[id, 1, 2, 'blue', 8, 1, now, now]] });
  for (let i = 0; i < 60; i++) cursor('old', old + i * 50);
  assert.equal(board.peers.length, 0);
  cursor('current', Date.now());
  assert.deepEqual(board.peers.map((p) => p.id), ['current']);
});

test('on a busy join the live file catches up before the page asks for older ink, and a clear still wins', async () => {
  for (const mode of ['full', 'clear', 'faded']) {
    const now = Math.floor(Date.now() / 10_000) * 10_000;
    const boundary = mode === 'faded' ? now - 20_000 : now;
    const keys = [crypto.randomUUID(), crypto.randomUUID()];
    const asked: string[] = [];
    const write = (data: object) => new TextEncoder().encode(JSON.stringify(data) + '\n');
    let sheet!: ReadableStreamDefaultController<Uint8Array>;
    let live!: ReadableStreamDefaultController<Uint8Array>;
    const { board, frame, mouse } = await page(false, false, async (url) => {
      if (url.endsWith('/live')) return Response.json({ now, every: 10_000 });
      if (url.endsWith('?paths')) return Response.json({ now: boundary, lastId: 1, paths: [], older: 2, sheets: keys });
      return new Response(new ReadableStream<Uint8Array>({ start(c) {
        if (url.includes('/start/')) {
          asked.push(url);
          sheet = c;
        } else live = c;
      } }));
    });
    try {
      mouse('pointerdown', 40, 10);
      mouse('pointerup', 40, 20);
      assert.equal(frame().length, 2);
      live.enqueue(write({ kind: 'status', now: now - 5000, every: 16 }));
      await setImmediate();
      assert.deepEqual(asked, []);
      live.enqueue(write({ kind: 'cursors', now, cursors: [] }));
      await setImmediate();
      const urls = keys.toReversed().map((key) => `/api/demo/start/${key}.bin`);
      assert.deepEqual(asked, urls.slice(0, 1));
      if (mode === 'clear') {
        live.enqueue(write({ kind: 'batch', now, events: [{ id: 2, type: 'canvas_cleared', data: {}, at: now }] }));
        await setImmediate();
      }
      for (const [i, key] of keys.toReversed().entries()) {
        const at = mode === 'faded' ? now - 54_000 : now - 100 - i * 10_000;
        sheet.enqueue(write({ key, paths: [['other', 'blue', 8, at, [3, 1], true]] }));
        sheet.close();
        await setImmediate();
        assert.equal(asked.length, i + 1, 'wait for a current frame between files');
        live.enqueue(write({ kind: 'cursors', now, cursors: [] }));
        await setImmediate();
        if (mode !== 'full') break;
      }
      assert.deepEqual(asked, mode === 'full' ? urls : urls.slice(0, 1));
      assert.equal(frame().length, mode === 'full' ? 6 : mode === 'clear' ? 0 : 4);
    } finally {
      board.destroy();
    }
  }
});

test('a visitor can draw before the older paper arrives, and a clear beats that paper', async () => {
  for (const clear of [false, true]) {
    const now = Math.floor(Date.now() / 10_000) * 10_000;
    const write = (object: unknown) => new TextEncoder().encode(JSON.stringify(object) + '\n');
    let paper!: ReadableStreamDefaultController<Uint8Array>;
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    const { board, mouse, frame } = await page(false, false, async (url) => {
      if (url.endsWith('/live')) return Response.json({ now, every: 10_000 });
      return new Response(new ReadableStream<Uint8Array>({ start(c) {
        if (url.includes('/start/')) {
          paper = c;
          c.enqueue(write({ now, lastId: 1, older: 1, paths: [] }));
        } else if (url.endsWith(`/live/${now / 10_000}.bin`)) feed = c;
      } }));
    });
    try {
      assert.ok(board.loaded);
      mouse('pointerdown', 40, 10);
      mouse('pointerup', 40, 20);
      assert.equal(frame().length, 2);
      if (clear) {
        feed.enqueue(write({ kind: 'batch', events: [{ id: 2, type: 'canvas_cleared', data: {}, at: now }] }));
        await setImmediate();
        assert.deepEqual(frame(), []);
      }
      const old = write({ now, lastId: 1, paths: [['other', 'red', 8, now, [3, -2, 1, 9], true]] });
      paper.enqueue(old.subarray(0, 19));
      paper.enqueue(old.subarray(19));
      paper.close();
      await setImmediate();
      assert.equal(frame().length, clear ? 0 : 4);
      assert.equal(board.empty, clear);
    } finally {
      board.destroy();
    }
  }
});

test('a press on a crowded page sends its line with its pointer, whatever the random wait before them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  for (const random of [0, 0.5, 0.999]) {
    t.mock.method(Math, 'random', () => random);
    const { board, finger, update, sent } = await page(false);
    update({ kind: 'status', now: Date.now(), active: 1000, subscribers: 1000, every: 100 });
    finger('pointerdown', 1, 100, 200);
    t.mock.timers.tick(100);
    assert.ok(sent.includes('drag_started') && sent.includes('cursor_moved'), `${random}: ${sent.join()}`);
    board.destroy();
  }
});

test('hiding a page or taking it down sends the pending end before the next crowded packet', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  for (const hide of [true, false]) {
    const { board, finger, update, sent } = await page(false);
    update({ kind: 'status', now: Date.now(), active: 1000, subscribers: 1000, every: 100 });
    finger('pointerdown', 1, 100, 200);
    t.mock.timers.tick(100);
    assert.ok(sent.includes('drag_started'));
    finger('pointermove', 1, 110, 250);
    if (hide) {
      Object.assign(document, { hidden: true });
      document.dispatchEvent(new Event('visibilitychange'));
      assert.ok(sent.includes('drag_ended'));
    }
    board.destroy();
    t.mock.timers.tick(5000);
    assert.equal(sent.filter((type) => type === 'drag_ended').length, 1);
  }
});

test('leaving while a post is in flight sends the lift next, without a timer or a second simultaneous post', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const { board, mouse, socket, update } = await page(false);
  socket.readyState = 3;
  update({ kind: 'status', active: 1000, every: 100, now: Date.now() });
  const posts: RequestInit[] = [];
  const first = Promise.withResolvers<Response>();
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    posts.push(init);
    return posts.length === 1 ? first.promise : Promise.resolve(new Response(null, { status: 204 }));
  });
  mouse('pointerdown', 120, 0);
  mouse('pointermove', 160, 100);
  board.destroy();
  assert.equal(posts.length, 1);
  first.resolve(new Response(null, { status: 204 }));
  await setImmediate();
  assert.equal(posts.length, 2);
  assert.equal(posts[1]!.keepalive, true);
  const events = posts.flatMap((p) => (JSON.parse(p.body as string) as { events: { type?: string }[] }).events);
  assert.deepEqual(events.map((e) => e.type).filter((s) => s?.startsWith('drag_')), ['drag_started', 'drag_ended']);
});

test('a continuous drag outlives the first minute of ink, even at the slowest crowded cadence', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_600_200 });
  const { board, sent, mouse, frame, update } = await page(false);
  t.after(() => board.destroy());
  update({ kind: 'status', now: Date.now(), active: 2000, subscribers: 2000, every: 100 });
  mouse('pointerdown', 120, 0);
  for (let i = 1; i <= 65; i++) {
    t.mock.timers.tick(1000);
    mouse('pointermove', 120 + 6 * i, 1000 * i);
    frame();
    assert.equal(board.empty, false, `the pen vanished at ${i} seconds`);
  }
  mouse('pointerup', 510, 65_010);
  t.mock.timers.tick(2500);
  const starts = sent.filter((type) => type === 'drag_started').length;
  assert.ok(starts >= 2);
  assert.equal(sent.filter((type) => type === 'drag_ended').length, starts);
});

test('the layer budget still holds as short pen marks grow across the whole page', async (t) => {
  const { board, ctx } = await page(true);
  t.after(() => board.destroy());
  ctx.setTransform(1, 0, 0, 1, 400, 300);
  const kept = shapes();
  const strokes: Stroke[] = Array.from({ length: 20 }, () => ({
    points: [{ x: -399, y: -299 }], born: 0, color: 'blue', width: 8,
  }));
  for (const s of strokes) paintStroke(ctx, kept, s, s.points, false, 0, 1);
  assert.equal(kept.strokes.size, strokes.length);
  for (const s of strokes) {
    s.points.push({ x: 399, y: 299 });
    paintStroke(ctx, kept, s, s.points, false, 0, 1);
  }
  assert.ok(kept.strokes.size > 0 && kept.strokes.size < strokes.length);
  assert.equal(kept.pixels, kept.strokes.size * 2 * 800 * 600);
});

test('a crowded stroke reaches each sampled point and turns at a corner without overshooting', async (t) => {
  const { board, ctx } = await page(false);
  t.after(() => board.destroy());
  const segments: number[][] = [];
  ctx.bezierCurveTo = (...args) => { segments.push(args); };
  const points = [{ x: 0, y: 0 }, { x: 12, y: 0 }, { x: 24, y: 0 }, { x: 24, y: 8 }, { x: 24, y: 8 }];
  const stroke: Stroke = { light: true, points, born: 0, color: 'blue', width: 8 };
  const cache = shapes();
  paintStroke(ctx, cache, stroke, points, false, 0, 1);
  assert.deepEqual(segments, [
    [0, 0, 8, 0, 12, 0],
    [16, 0, 24, 0, 24, 0],
    [24, 0, 24, 8, 24, 8],
    [24, 8, 24, 8, 24, 8],
  ]);
  assert.equal(cache.pixels, 0);
});

function painters(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() });
  const workers: Painter[] = [];
  class Painter {
    messages: Refresh[] = [];
    stopped = false;
    onerror?: () => void;
    onmessage?: (e: { data: { close(): void } }) => void;
    constructor() { workers.push(this); }
    postMessage(data: Refresh) { this.messages.push(data); }
    terminate() { this.stopped = true; }
    finish() {
      let closed = false;
      this.onmessage!({ data: { close() { closed = true; } } });
      assert.ok(closed);
    }
  }
  const { Worker, OffscreenCanvas } = globalThis;
  Object.assign(globalThis, { Worker: Painter, OffscreenCanvas: class { transferToImageBitmap() {} } });
  t.after(() => { Object.assign(globalThis, { Worker, OffscreenCanvas }); });
  return workers;
}

test('the first worker picture replaces the visible strokes without a blank frame in between', async (t) => {
  const workers = painters(t);
  const { board, frame, receive } = await page(false);
  t.after(() => board.destroy());
  receive(...Array<string>(7).fill('clicked'));
  const visible = frame();
  assert.equal(visible.length, 14);
  assert.equal(workers.length, 0);
  receive('clicked');
  const [paper] = frame();
  const worker = workers[0]!;
  assert.equal(worker.messages[0]!.strokes.length, 8);
  assert.equal(worker.messages[0]!.quick, false);
  assert.deepEqual(paper!.layers, visible);
  worker.finish();
  assert.equal(frame()[0], paper);
  assert.equal(paper!.layers.length, 1);
});

test('finished ink goes to the paper worker once, and a late picture cannot undo a clear', async (t) => {
  const workers = painters(t);
  const { board, frame, receive } = await page(false);
  t.after(() => board.destroy());
  const dots = Array<string>(120).fill('clicked');
  receive(...dots);
  const [sheet] = frame();
  assert.equal(sheet!.layers.length, 0);
  const worker = workers[0]!;
  assert.equal(worker.messages[0]!.strokes.length, dots.length);
  assert.equal(worker.messages[0]!.quick, true);
  t.mock.timers.tick(150);
  receive('drag_started');
  const active = frame();
  assert.equal(active.length, 3);
  assert.equal(active[0], sheet);
  t.mock.timers.tick(150);
  receive('drag_ended');
  frame();
  assert.equal(worker.messages.length, 1);
  worker.finish();
  assert.equal(frame()[0], sheet);
  // The worker's picture and the stroke that finished while it painted, still on top.
  assert.equal(sheet!.layers.length, 2);
  assert.equal(sheet!.layers[1]!.layers.length, 2);
  t.mock.timers.tick(150);
  receive('clicked');
  frame();
  assert.equal(worker.messages[1]!.strokes.length, 1);
  assert.equal(worker.messages[1]!.quick, false);
  receive('canvas_cleared', ...dots);
  const [next] = frame();
  assert.ok(worker.stopped);
  assert.notEqual(next, sheet);
  worker.finish();
  assert.equal(next!.layers.length, 0);
  t.mock.timers.tick(150);
  receive('clicked');
  frame();
  const replacement = workers[1]!;
  board.setDark(true);
  assert.ok(replacement.stopped);
  assert.notEqual(frame()[0], next);
  t.mock.timers.tick(150);
  receive('clicked');
  frame();
  const broken = workers[2]!;
  broken.onerror!();
  assert.ok(broken.stopped);
  let [fallback] = frame();
  assert.ok(fallback!.layers.length > 0 && fallback!.layers.length < dots.length * 2);
  for (let i = 0; i < dots.length + 2 && fallback!.layers.length < (dots.length + 2) * 2; i++) [fallback] = frame();
  assert.equal(fallback!.layers.length, (dots.length + 2) * 2);
  t.mock.timers.tick(61_000);
  assert.deepEqual(frame(), []);
  assert.ok(board.empty);
});

test('waiting for a paper worker does not keep finished strokes alive past their minute', async (t) => {
  const workers = painters(t);
  const { board, receive, frame } = await page(false);
  t.after(() => board.destroy());
  const dots = Array<string>(12).fill('clicked');
  receive(...dots);
  frame();
  const paper = workers[0]!;
  receive(...dots);
  frame();
  t.mock.timers.tick(61_000);
  receive(...dots);
  frame();
  paper.finish();
  t.mock.timers.tick(150);
  receive('clicked');
  frame();
  assert.equal(paper.messages[1]!.strokes.length, dots.length);
  assert.ok(paper.messages[1]!.strokes.every((s) => Date.now() - s.born < 1000));
});

test('older history replaces the visible picture only when the worker finishes painting it', async (t) => {
  const workers = painters(t);
  const now = Date.now();
  let rest!: ReadableStreamDefaultController<Uint8Array>;
  const rows = (n: number) => new TextEncoder().encode(JSON.stringify({
    now, lastId: 1, older: 3000, paths: Array(n).fill(['other', 'red', 8, now, [3, 4], true]),
  }) + '\n');
  const { board, mouse, frame } = await page(true, false, async (url) => {
    if (url.endsWith('/live')) return Response.json({ now, every: 10_000 });
    return new Response(new ReadableStream<Uint8Array>({ start(c) {
      if (url.includes('/start/')) {
        rest = c;
        c.enqueue(rows(1200));
      }
    } }));
  });
  t.after(() => board.destroy());
  workers[0]!.finish();
  const [previous] = frame();
  mouse('pointerdown', 20, 10);
  mouse('pointerup', 20, 20);
  frame();
  rest.enqueue(rows(3000));
  rest.close();
  await setImmediate();
  const [next] = frame();
  assert.ok(workers[0]!.stopped);
  assert.equal(next!.layers[0], previous);
  const replacement = workers[1]!;
  assert.ok(!replacement.messages[0]!.preview);
  for (let i = 0; i < 5 && replacement.messages.at(-1)!.more; i++) frame();
  replacement.finish();
  assert.notEqual(frame()[0]!.layers[0], previous);
});

test('a new mark on the first picture survives the full history, and a clear cancels pending pieces', async (t) => {
  const workers = painters(t);
  const { board, frame, receive, update } = await page(false);
  t.after(() => board.destroy());
  update({ kind: 'status', active: 1000, now: Date.now(), every: 100 });
  const dots = Array<string>(4100).fill('clicked');
  receive(...dots);
  const [sheet] = frame();
  const paper = workers[0]!;
  const first = paper.messages[0]!;
  assert.ok(first.preview && first.strokes.length > 0 && first.strokes.length < dots.length);
  receive('clicked');
  frame();
  const overlay = frame()[1];
  assert.ok(overlay);
  paper.finish();
  assert.equal(sheet!.layers[1], overlay);
  frame();
  assert.ok(paper.messages[1]!.more);
  for (let i = 0; i < 20 && paper.messages.at(-1)!.more; i++) frame();
  const history = paper.messages.slice(1).flatMap((s) => s.strokes);
  assert.ok(!paper.messages.at(-1)!.more);
  assert.equal(history.length, dots.length + 1);
  assert.equal(new Set(history).size, history.length);
  paper.finish();
  assert.equal(frame()[0], sheet);

  receive('canvas_cleared', ...dots);
  frame();
  const next = workers.find((w) => w !== paper && w.messages[0]?.preview)!;
  next.finish();
  frame();
  assert.equal(next.messages.length, 2);
  board.setDark(true);
  frame();
  assert.ok(next.stopped);
  assert.equal(next.messages.length, 2);
});

test('a slow page moves open remote pens, but not the local pen, to a worker until the page quiets', async (t) => {
  const workers = painters(t);
  const { board, frame, receive, update, mouse } = await page(false);
  t.after(() => board.destroy());
  update({ kind: 'status', active: 8, now: Date.now(), every: 16 });
  receive(...Array<string>(48).fill('clicked'), 'drag_started');
  mouse('pointerdown', 160, 1000);
  frame(1000);
  for (let i = 1; i <= 5; i++) {
    t.mock.timers.tick(32);
    receive('drag_moved');
    mouse('pointermove', 160 + i, 1000 + i * 32);
    const layers = frame(1000 + i * 32);
    assert.ok(layers.length >= 3); // Paper, local wash and rim, even with a worker still painting.
    assert.equal(workers.some((w) => w.messages[0]?.active), i === 5);
  }
  const active = workers.find((w) => w.messages[0]?.active)!;
  assert.equal(active.messages[0]!.strokes.length, 1);
  assert.equal(active.messages[0]!.strokes[0]!.points[0]!.x, 1);
  update({ kind: 'status', active: 3, now: Date.now(), every: 16 });
  receive('drag_moved');
  frame(1176);
  assert.ok(active.stopped);
});

function doubleDensity(t: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
  Object.assign(globalThis, { devicePixelRatio: 2 });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'devicePixelRatio', previous);
    else Reflect.deleteProperty(globalThis, 'devicePixelRatio');
  });
}

test('time between isolated taps does not lower the resolution when the display is idle', async (t) => {
  painters(t);
  doubleDensity(t);
  const { board, frame, receive, update, ctx } = await page(false);
  t.after(() => board.destroy());
  update({ kind: 'status', active: 1, now: Date.now(), every: 16 });
  for (let at = 1000; at < 1800; at += 160) {
    receive('clicked');
    frame(at);
    frame(at + 16);
    assert.equal(ctx.canvas.width, 1600);
  }
});

test('a slow display can back off with just one pen, but a single long frame cannot switch it', async (t) => {
  const workers = painters(t);
  const { board, frame, receive, update } = await page(false);
  t.after(() => board.destroy());
  const status = (active: number) => update({ kind: 'status', active, now: Date.now(), every: 16 });
  status(1);
  receive(...Array<string>(30).fill('clicked'), 'drag_started');
  frame(1000);
  const move = (time: number) => {
    receive('drag_moved');
    frame(time);
  };
  move(1110);
  move(1126);
  assert.ok(!workers.some((w) => w.messages[0]?.active));
  move(1180);
  move(1210);
  const active = workers.find((w) => w.messages[0]?.active);
  assert.ok(active && !active.stopped);
  status(0);
  move(1230);
  assert.ok(active.stopped);
});

test('two freezes with a good frame between them reduce canvas density, not the view or the next quiet drawing', async (t) => {
  painters(t);
  doubleDensity(t);
  const { board, frame, receive, update, ctx } = await page(false);
  t.after(() => board.destroy());
  const view = board.view;
  update({ kind: 'status', active: 100, now: Date.now(), every: 100 });
  receive(...Array<string>(48).fill('clicked'), 'drag_started');
  let at = 1000;
  frame(at);
  for (const gap of [96, 16, 96, 16]) {
    t.mock.timers.tick(gap);
    receive('drag_moved');
    frame(at += gap);
    assert.equal(ctx.canvas.width, at < 1208 ? 1600 : 800);
    assert.deepEqual(board.view, view);
  }
  update({ kind: 'status', active: 3, now: Date.now(), every: 16 });
  receive('drag_ended');
  frame(at + 16);
  assert.equal(ctx.canvas.width, 1600);
  assert.deepEqual(board.view, view);
});

test('a pen remains visible over crowded paper briefly after it lifts, then dries onto the paper', async (t) => {
  painters(t);
  const { board, frame, receive, mouse, update } = await page(false);
  t.after(() => board.destroy());
  update({ kind: 'status', active: 45, now: Date.now(), every: 100 });
  receive(...Array<string>(2200).fill('clicked'));
  const [paper] = frame();
  mouse('pointerdown', 10, 100);
  mouse('pointermove', 90, 170);
  mouse('pointerup', 90, 200);
  const [base, wash, rim, overlay] = frame();
  assert.equal(paper, base);
  assert.ok(wash && rim && wash !== rim);
  assert.equal(overlay, wash);
  t.mock.timers.tick(1500);
  assert.equal(frame().length, 4);
  t.mock.timers.tick(1000);
  frame();
  receive('clicked');
  assert.equal(frame().length, 2);
});

test('a pan over thousands of strokes moves the existing paper instead of starting its worker over', async (t) => {
  const workers = painters(t);
  const { board, frame, receive, wheel, update } = await page(true);
  t.after(() => board.destroy());
  update({ kind: 'status', active: 1000, now: Date.now(), every: 100 });
  receive(...Array<string>(1900).fill('clicked'));
  const [sheet] = frame();
  const paper = workers[0]!;
  assert.equal(paper.messages[0]!.strokes.length, 1900);
  wheel({ deltaX: 30 });
  assert.equal(frame()[0], sheet);
  paper.finish();
  assert.equal(frame()[0], sheet);
  t.mock.timers.tick(150);
  assert.equal(frame()[0], sheet);
  assert.equal(paper.messages.length, 2);
  assert.equal(paper.messages[1]!.strokes.length, 0);
  assert.equal(paper.messages[1]!.x, paper.messages[0]!.x - 30);
  assert.ok(!paper.stopped);
});

test('crowded pens paint at most one picture ahead; a clear, a late result or a broken worker cannot leave old ink', async (t) => {
  const workers = painters(t);
  const { board, frame, receive, update } = await page(false);
  t.after(() => board.destroy());
  update({ kind: 'status', active: 1000, now: Date.now(), every: 100 });
  const dots = Array<string>(40).fill('clicked');
  receive(...dots, 'drag_started');
  frame();
  const active = workers.find((w) => w.messages[0]?.active)!;
  assert.equal(active.messages[0]!.active, true);
  assert.equal(active.messages[0]!.strokes.length, 1);
  t.mock.timers.tick(50);
  receive('drag_moved');
  frame();
  assert.equal(active.messages.length, 1);
  let closed = 0;
  const picture = { layers: [], close() { closed++; } };
  active.onmessage!({ data: picture });
  assert.ok(frame().includes(picture));
  assert.equal(active.messages.length, 2);
  receive('canvas_cleared', ...dots, 'drag_started');
  assert.equal(closed, 1);
  assert.ok(active.stopped);
  active.onmessage!({ data: picture });
  assert.equal(closed, 2);
  assert.ok(!frame().includes(picture));
  const fresh = workers.at(-1)!;
  fresh.onerror!();
  assert.ok(fresh.stopped);
  receive('drag_ended');
  frame();
  assert.equal(board.empty, false);
  assert.equal(workers.at(-1), fresh);
});

test('named pens stay with their cursors until the picture that replaces them arrives', async (t) => {
  const workers = painters(t);
  const { board, frame, receive, update, ctx } = await page(false);
  t.after(() => board.destroy());
  t.mock.method(ctx.canvas, 'getBoundingClientRect', () => ({ left: 0, top: 0, width: 2000, height: 1200 }));
  const off = board.onPeers(() => {});
  const now = Date.now();
  update({ kind: 'status', active: 1000, now, every: 100 });
  receive(...Array<string>(40).fill('clicked'));
  const pens = Array.from({ length: 9 }, (_, i) => ({
    id: 41 + i, type: 'drag_started', client: `pen-${i}`, at: now, t: now, data: { x: i, y: 2, color: 'blue', width: 8 },
  }));
  update({ kind: 'batch', events: pens });
  update({ kind: 'cursors', now, cursors: pens.map((p) => [p.client, p.data.x, 2, 'blue', 8, 1, now, now]) });
  const next = (n: number) => {
    t.mock.timers.tick(40);
    frame(start + n * 40);
  };
  const start = performance.now() + 1100;
  const marks = t.mock.method(ctx, 'stroke', () => {});
  next(0);
  assert.equal(board.peers.length, 8);
  const active = workers.find((w) => w.messages[0]?.active)!;
  const finish = () => active.onmessage!({ data: { close() {} } });
  const first = active.messages[0]!;
  assert.equal(first.width, Math.ceil(2000 / Math.SQRT2));
  assert.equal(first.height, Math.ceil(1200 / Math.SQRT2));
  assert.deepEqual(first.strokes.map((s) => s.peer), ['pen-8']);
  finish();
  next(1);
  assert.equal(marks.mock.callCount(), 8);
  finish();
  next(2);
  // Slow frames reduce the label count, but the old picture is still on screen.
  next(3);
  assert.equal(board.peers.length, 4);
  assert.equal(marks.mock.callCount(), 24);
  finish();
  next(4);
  assert.equal(active.messages.at(-1)!.strokes.length, 5);
  assert.equal(marks.mock.callCount(), 32);
  off();
  finish();
  next(5);
  assert.equal(active.messages.at(-1)!.strokes.length, 9);
  assert.equal(marks.mock.callCount(), 36);
  finish();
  next(6);
  assert.equal(marks.mock.callCount(), 36);
});

test('without workers the page shows a whole set of moving pens at once, and a clear cancels a partial picture', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() });
  const { board, frame, update } = await page(false);
  t.after(() => board.destroy());
  update({ kind: 'status', active: 1000, now: Date.now(), every: 100 });
  const pens = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1, type: 'drag_started', client: `pen-${i}`, at: Date.now(), data: { x: 20, y: 30, color: 'blue', width: 8 },
  }));
  update({ kind: 'batch', events: pens });
  const first = frame();
  assert.equal(first.length, 1);
  let picture;
  for (let i = 0; i < 20 && !picture; i++) {
    t.mock.timers.tick(16);
    picture = frame()[1];
  }
  assert.equal(picture?.marks, pens.length);
  t.mock.timers.tick(100);
  assert.equal(frame()[1], picture);
  update({ kind: 'batch', events: [{ id: 1001, type: 'canvas_cleared', at: Date.now(), data: {} }] });
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(100);
    assert.deepEqual(frame(), []);
  }
  assert.ok(board.empty);
});

test('without workers the paper keeps its full resolution before and after a crowd', async (t) => {
  doubleDensity(t);
  const { board, frame, receive, update } = await page(false);
  t.after(() => board.destroy());
  receive(...Array<string>(12).fill('clicked'));
  assert.equal(frame(1000)[0]?.width, 1600);
  update({ kind: 'status', active: 1000, now: Date.now(), every: 100 });
  receive('clicked');
  assert.equal(frame(1016)[0]?.width, 400);
  update({ kind: 'status', active: 1, now: Date.now(), every: 16 });
  receive('clicked');
  assert.equal(frame(1032)[0]?.width, 1600);
});

test('a slow page drops expired ink before it budgets work for the next picture', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() });
  t.mock.method(performance, 'now', () => 1000);
  const { board, frame, receive } = await page(false);
  t.after(() => board.destroy());
  receive(...Array<string>(120).fill('clicked'));
  const [before] = frame();
  // Most of this picture is still queued when the entire first set of lines expires.
  t.mock.timers.tick(61_000);
  const latest = Array<string>(12).fill('clicked');
  receive(...latest);
  for (let i = 0; i < 5; i++) frame();
  t.mock.timers.tick(1200);
  const [after] = frame();
  assert.notEqual(after, before);
  assert.equal(after!.layers.length, latest.length * 2);
});

test('without workers a fresh sheet of paper finishes even when more ink arrives than fits in each frame', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() });
  const { board, frame, receive, update } = await page(false);
  t.after(() => board.destroy());
  update({ kind: 'status', active: 1000, now: Date.now(), every: 100 });
  const dots = Array<string>(100).fill('clicked');
  receive(...dots);
  const [old] = frame();
  for (let i = 0; i < 15; i++) frame();
  assert.equal(old?.marks, dots.length);
  t.mock.timers.tick(1200);
  receive(...dots);
  assert.equal(frame()[0], old);
  for (let i = 1; i <= 15; i++) {
    receive(...dots);
    const [paper] = frame();
    if (paper === old) continue;
    assert.equal(paper?.marks, dots.length * 2);
    assert.equal(paper?.layers[0]?.marks, dots.length * i);
    return;
  }
  assert.fail('the refresh never finished');
});

test('two fingers pan and zoom, with the canvas staying under them and nothing drawn', async (t) => {
  const { board, sent, finger } = await page(true);
  t.after(() => board.destroy());
  const { zoom } = board.view;
  finger('pointerdown', 1, 300, 300);
  finger('pointerdown', 2, 500, 300);
  // Together 100 right and 50 down, then twice as far apart about the same middle.
  for (const [id, x, y] of [[1, 400, 350], [2, 600, 350]] as const) finger('pointermove', id, x, y);
  near(board.view.x, -100 / zoom);
  near(board.view.y, -50 / zoom);
  near(board.view.zoom, zoom);
  for (const [id, x, y] of [[1, 300, 350], [2, 700, 350]] as const) finger('pointermove', id, x, y);
  near(board.view.zoom, zoom * 2);
  // What was at the middle of the fingers, 100 right of the page's and 50 below, still is.
  near(board.view.x + 100 / board.view.zoom, 0);
  near(board.view.y + 50 / board.view.zoom, 0);
  finger('pointerup', 1, 300, 350);
  finger('pointerup', 2, 700, 350);
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(sent.filter((type) => type !== 'cursor_moved' && type !== 'color_changed' && type !== 'width_changed'), []);
  board.goTo();
  assert.deepEqual([board.view.x, board.view.y, board.view.zoom, board.view.home], [0, 0, zoom, true]);
});

test('one finger draws, and the wheel pans, or zooms with a pinch on a trackpad', async (t) => {
  const { board, sent, finger, wheel } = await page(true);
  t.after(() => board.destroy());
  const { zoom } = board.view;
  wheel({ deltaX: 30, deltaY: 60 });
  near(board.view.x, 30 / zoom);
  near(board.view.y, 60 / zoom);
  wheel({ deltaY: -10, ctrlKey: true });
  assert.ok(board.view.zoom > zoom);
  const { x, y } = board.view;
  finger('pointerdown', 1, 300, 300);
  finger('pointermove', 1, 360, 300);
  finger('pointerup', 1, 360, 300);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(sent.includes('drag_started') && sent.includes('drag_ended'), sent.join());
  assert.deepEqual([board.view.x, board.view.y], [x, y]);
});

test('an embedded canvas, as in a post on X, pans with the wheel and zooms with a pinch', async (t) => {
  const { board, wheel } = await page(true, true);
  t.after(() => board.destroy());
  const { zoom } = board.view;
  assert.equal(wheel({ deltaX: 30, deltaY: 60 }), false);
  near(board.view.x, 30 / zoom);
  near(board.view.y, 60 / zoom);
  assert.equal(wheel({ deltaY: -10, ctrlKey: true }), false);
  assert.ok(board.view.zoom > zoom);
});

test('a canvas that does not roam, as on the homepage, stays where it is', async (t) => {
  const { board, finger, wheel } = await page(false);
  t.after(() => board.destroy());
  const before = board.view;
  wheel({ deltaX: 30, deltaY: 60 });
  wheel({ deltaY: -10, ctrlKey: true });
  finger('pointerdown', 1, 300, 300);
  finger('pointerdown', 2, 500, 300);
  finger('pointermove', 2, 700, 400);
  finger('pointerup', 1, 300, 300);
  finger('pointerup', 2, 700, 400);
  assert.deepEqual(board.view, before);
});
