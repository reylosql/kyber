import assert from 'node:assert/strict';
import test from 'node:test';
import { Pace, thin, type Sample } from './src/pace.ts';
import { FILE_MS, assemble, lines, older, sharing, sheetFor, snapshot, unpack, type Drawn, type Path, type Sheet } from './src/history.ts';
import { moves } from './src/world.ts';

const ink = (type: string, x: number, y: number, t: number): Sample => ({ type, data: { x, y, t } });

test('a page that already has the picture releases the rest of the download', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode('one\ntwo\n')); },
    cancel() { cancelled = true; },
  });
  const reader = lines(new Response(body));
  assert.equal((await reader.next()).value, 'one');
  await reader.return();
  assert.ok(cancelled);
  assert.equal(body.locked, false);
});

test('a rush gets its own copies before its sockets are counted, then readers share the usual files', () => {
  assert.deepEqual(sharing(1000, 0, 0), { copies: 1, entry: undefined });
  assert.deepEqual(sharing(1000, 200, 0), { copies: 1, entry: undefined });
  assert.deepEqual(sharing(1000, 201, 0), { copies: 2, entry: 0 });
  assert.equal(sharing(0, 1400, 0).entry, 0);
  assert.equal(sharing(0, 1401, 0).entry, 1);
  assert.deepEqual(sharing(0, 0, 10_000), { copies: 13, entry: undefined });
  assert.deepEqual(sharing(10_000, 0, 0), { copies: 10, entry: undefined });
});

test('a live path and a later replay recover the same bends, times and pause from the last point', () => {
  const via = [-3, 6, 0, 4, -3, 0, -29, -13, -1];
  const t = 1_800_000_000_100;
  const path = [1, 7, t - 4.3, 4, 3, t - 1.4, -2, 6, t - 0.1];
  const tip = { x: -2, y: 6 };
  assert.deepEqual(moves(tip, t, via), path);
  assert.deepEqual(moves(tip, t, via), path);
  assert.equal(moves(tip, t), undefined);
});

test('a compact start and an older page see the same file boundary, even if a line grows before either asks', () => {
  const drawn = Array.from({ length: 4500 }, (_, i) => ({
    client: `pen-${i}`, color: 'red', width: 8, at: i, points: [i, i, i + 1, i - 2, -8, 4], ended: ![0, 2840, 4199].includes(i),
  }));
  const then = structuredClone(drawn);
  const begin = snapshot(5200, 289, drawn);
  drawn[2840]!.points.push(94, 82);
  drawn[2840]!.ended = true;
  drawn.push(drawn[0]!);
  const [first, ...rest] = begin(true).trim().split('\n').map((s) => JSON.parse(s) as { paths: Path[]; lastId: number; older: number; slots?: number[] });
  assert.equal(first!.lastId, 289);
  assert.equal(first!.older, 3298);
  assert.equal(first!.paths.length, 1202);
  assert.deepEqual(first!.paths[0]![4], [0, 1, -9, 0, -2, 6]);
  assert.deepEqual(first!.slots, [0, 2840]);
  assert.ok(rest.length > 1 && rest.every((part) => part.paths.every((p) => p[5])));
  const current = first!.paths.map(unpack);
  const paper = rest.flatMap((part) => part.paths.map(unpack));
  const slots = new Map(first!.slots!.map((slot, i) => [current[i]!, slot]));
  assert.deepEqual(assemble(paper, current, slots), then);
  // A line continued and another started while the paper was downloading.
  current[1]!.points.push(94, 82);
  current[1]!.ended = true;
  current.push(drawn.at(-1)!);
  const all = assemble(paper, current, slots);
  assert.deepEqual(all, drawn);
  assert.equal(all[2840], current[1]);
  assert.throws(() => assemble(paper, current, new Map([[current[0]!, -1]])), /invalid stroke position/);
  assert.deepEqual(JSON.parse(begin(false)).strokes, then);
});

test('open pens keep their order when whole groups of older lines have already faded', () => {
  const open = new Map([['a', 1], ['b', 2], ['c', 6]]);
  const live = ['a', 'b', 'c', 'later'];
  const result = assemble(['old', 'old', 'old', 'recent'], live, open);
  assert.deepEqual(result, ['old', 'a', 'b', 'old', 'old', 'recent', 'c', 'later']);
  assert.deepEqual(assemble(['recent'], live, open, 3), result.filter((s) => s !== 'old'));
  assert.throws(() => assemble([], live, new Map([['a', 1], ['b', 1]]), 2), /invalid stroke position/);
});

test('two starts can share only identical groups of finished lines, in order', () => {
  const ink = Array.from({ length: 7000 }, (_, i) => ({
    client: `pen-${i}`, color: 'blue', width: 8, at: Math.floor(i / 1000) * FILE_MS,
    points: [10, i % 2000, -1, 4], ended: i !== 1701,
  }));
  let previous: Sheet[] = [];
  function read(n: number, strokes: Drawn[]) {
    const sheets: Sheet[] = [];
    const save = (group: Drawn[]) => {
      assert.ok(group.every((d) => d.ended));
      const sheet = sheetFor(group, previous);
      sheets.push(sheet);
      return sheet.key;
    };
    const first = JSON.parse(snapshot(n * FILE_MS, n, strokes)(true, save)) as { paths: Path[]; slots?: number[]; sheets: string[] };
    previous = sheets;
    assert.deepEqual(first.sheets, sheets.map((sheet) => sheet.key));
    const paper = sheets.flatMap(({ key, ink }) => older(ink, { key }).trim().split('\n').flatMap((line) => {
      const part = JSON.parse(line) as { key: string; paths: Path[] };
      assert.equal(part.key, key);
      assert.ok(part.paths.length <= 900);
      return part.paths.map(unpack);
    }));
    const head = first.paths.map(unpack);
    assert.deepEqual(assemble(paper, head, new Map(first.slots?.map((slot, i) => [head[i]!, slot]))), strokes);
    return first.sheets;
  }
  const keys = read(6, ink.slice(0, 6000));
  assert.equal(keys.length, 5);
  ink[1701]!.ended = true;
  const next = read(7, ink.slice(1000));
  assert.notEqual(next[0], keys[1], 'the open tip joined its group');
  assert.deepEqual(next.slice(1, 3), keys.slice(2, 4));
  assert.notEqual(next[3], keys[4], 'the newest group gained lines');
  assert.notEqual(sheetFor(previous[1]!.ink.toReversed(), previous).key, next[1]);
  assert.notEqual(sheetFor(structuredClone(previous[1]!.ink), previous).key, next[1]);

  // The reader uses the date of a group to decide if all earlier ones have faded.
  ink[2001]!.at = 0;
  const mixed = snapshot(7 * FILE_MS, 8, ink.slice(0, 5200));
  assert.equal(mixed(true, () => assert.fail('time went backwards')), mixed(true));

  for (const [i, d] of ink.entries()) d.at = (i % 2) * FILE_MS;
  const start = snapshot(2 * FILE_MS, 8, ink);
  assert.equal(start(true, () => assert.fail('too many groups')), start(true));
});

test('a crowded packet keeps taps, lifts, restarts and the turn rather than the straight sections', () => {
  const events = [
    ink('drag_started', 0, 0, 0),
    ink('drag_moved', 1, 0, 10),
    ink('cursor_moved', 1, 0, 10),
    ink('drag_moved', 2, 0, 20),
    ink('drag_moved', 10, 0, 100),
    ink('drag_moved', 10, 8, 180),
    ink('drag_ended', 10, 10, 200),
    ink('clicked', -2, 5, 201),
    ink('drag_started', 8, 9, 202),
    ink('drag_ended', 8, 9, 202),
    ink('cursor_moved', 8, 9, 202),
  ];
  assert.deepEqual(thin(events, 10), [events[0], events[4], ...events.slice(6)]);
});

test('the pressure hint can arrive before the live file does, and an older status must not undo it', () => {
  const p = new Pace(0.5);
  const q = [ink('cursor_moved', 1, 2, 3)];
  p.status({ now: 500, active: 1000, every: 100 }, 'pen', 500);
  p.status({ now: 450, every: 16 }, 'pen', 450);
  assert.ok(p.crowd);
  assert.deepEqual(p.packet(q, 500), []);
  const stroke = [ink('drag_started', 0, 0, 50), ink('drag_moved', 1, 1, 60), ink('drag_ended', 2, 2, 70)];
  assert.deepEqual(p.packet([...stroke, ...q], 600), [stroke[0], stroke[2], q[0]]);
  assert.ok(p.wait(700, false) > 0);
  p.status({ now: 750, every: 16 }, 'pen', 750);
  assert.ok(p.wait(750, false) <= 0);
  assert.deepEqual(p.packet(q, 750), q);
  assert.deepEqual(JSON.parse(p.encode(stroke, 750, 'pen')).events, stroke);
});

test('the hover roster is not a drawing roster', () => {
  const p = new Pace();
  const hover = [ink('cursor_moved', 2, 3, 0)];
  p.status({ now: 400, active: 2, hovering: ['peer'] }, 'pen', 400);
  assert.deepEqual(p.packet(hover, 400), []);
  const change = [{ type: 'color_changed', data: { color: 'ink' } }];
  assert.deepEqual(p.packet(change, 401), change);
  const tap = [ink('drag_started', 8, 9, 403), ink('drag_ended', 8, 9, 404)];
  assert.deepEqual(p.packet(tap, 410), tap);
  p.status({ now: 450, active: 1 }, 'pen', 450);
  assert.deepEqual(p.packet(hover, 450), hover);
});

test('only hovering pointers wait longer on a busy canvas, always keeping their final position', () => {
  const p = new Pace();
  const trail = Array.from({ length: 8 }, (_, i) => ink('cursor_moved', 2, i, 1000 + 16 * i));
  p.status({ now: 1000, every: 100, active: 40 }, 'pen', 1000);
  p.packet([trail[0]!], 1000);
  assert.equal(p.wait(1100, false, trail), 100);
  const line = [...trail, ink('drag_started', 2, 8, 1140)];
  assert.equal(p.wait(1100, false, line), 0);
  assert.deepEqual(p.packet(line, 1140), line);
  assert.deepEqual(p.packet(trail, 1340), [trail[1], trail[4], trail[7]]);
  p.status({ now: 1400, every: 67, active: 30 }, 'pen', 1400);
  assert.deepEqual(p.packet(trail, 1460), trail);
});

test('the first packet can leave before the rush is known; the next waits for the feed', () => {
  const p = new Pace(0);
  const pressed = 9_999;
  const now = 10_000;
  p.status({ now: pressed, subscribers: 1000, every: 16 }, 'pen', pressed);
  assert.equal(p.wait(pressed, false), 1);
  assert.equal(p.wait(now, false), 0);
  const down = ink('drag_started', 3, 4, now);
  assert.deepEqual(p.packet([down], now), [down]);
  assert.ok(p.wait(now + 16, false) > 0);
  p.status({ now: now + 50, subscribers: 1000, active: 1000, every: 100 }, 'pen', now + 50);
  const due = now + 100 + p.wait(now + 100, false);
  assert.equal(due % p.interval, 0);
  assert.ok(Math.abs(due - now - p.interval) <= p.interval / 2);
  const move = ink('drag_moved', 9, 8, now + 500);
  const up = ink('drag_ended', 9, 8, now + 510);
  const sent = JSON.parse(p.encode([down, move, up], due, 'pen'));
  assert.deepEqual(sent.events, [down, [9, 8, (now + 500 - due) * 10], up]);
  p.status({ now: now + 5000, subscribers: 1000, active: 8, every: 16 }, 'pen', now + 5000);
  assert.equal(p.interval, 16);
});

test('a late timer never adds a new arrival delay to a packet already waiting to go out', () => {
  const p = new Pace(0.5);
  const now = 1_600_200;
  const down = ink('drag_started', 3, 4, now);
  p.status({ now, subscribers: 2000, active: 2000, every: 100 }, 'pen', now);
  p.packet([down], now);
  assert.ok(p.wait(now + 100, false) > 0);
  assert.ok(p.wait(now + 4500, false) <= 0);
  p.packet([ink('drag_ended', 8, 9, now + 500)], now + 4500);
  // A genuinely new arrival should still be spread out, including after a suppressed hover.
  const hover = ink('cursor_moved', 8, 10, now + 9000);
  assert.equal(p.wait(now + 9000, false), 35);
  assert.deepEqual(p.packet([hover], now + 9035), []);
  assert.equal(p.wait(now + 9500, false), 35);
});

test('writers with different wall clocks can reach the same send window without waiting a second interval', () => {
  const times = [-7201, 3119].map((offset) => {
    const p = new Pace(0.5);
    const before = 1_750_000_000_200 + offset;
    p.status({ now: before - offset, subscribers: 1000, active: 1000, every: 100 }, 'pen', before);
    const line = [ink('drag_moved', 50, 30, before)];
    p.packet(line, before);
    const first = before + p.wait(before, false);
    assert.ok(first - before >= p.interval / 2 && first - before <= 1.5 * p.interval);
    p.packet(line, first + 8);
    assert.equal(p.wait(first + 8, false), p.interval - 8);
    return first - offset;
  });
  assert.equal(times[0], times[1]);
});

test('quiet pens share send windows without reducing their paths or making the first press wait', () => {
  for (const [active, every] of [[8, 16], [12, 33], [24, 50], [40, 67]] as const) {
    const p = new Pace(0.5);
    const now = 100_037;
    const line = [ink('drag_started', 2, 5, now), ink('drag_moved', 5, 3, now + 1), ink('drag_ended', 6, 5, now + 2)];
    p.status({ now, subscribers: active, active, every }, 'pen', now);
    assert.ok(p.wait(now, false, line) <= 0);
    assert.deepEqual(p.packet(line, now), line);
    p.notice(3);
    const wait = p.wait(now, false);
    if (every === 16) assert.equal(wait, every);
    else assert.equal((now + wait + 3) % every, 0);
    assert.ok(wait >= every / 2 && wait <= every * 1.5);
  }
});

test('a crowded room groups even short send windows and keeps a 30 Hz path at a thousand pens', () => {
  const p = new Pace(0);
  const epoch = 100_037;
  const run = Array.from({ length: 24 }, (_, i) => ink('drag_moved', i, i * i, epoch + i * 33));
  p.status({ now: epoch, active: 120, every: 100 }, 'pen', epoch);
  p.packet([run[0]!], epoch);
  p.notice(3);
  assert.equal((epoch + p.wait(epoch, false) + 3) % p.interval, 0);
  p.status({ now: epoch + 1, active: 1000, every: 100 }, 'pen', epoch + 1);
  assert.equal(p.interval, 700);
  assert.deepEqual(p.packet(run, epoch + 800), run);
});

test('frequent lifts use part of the point budget until they age out', () => {
  const p = new Pace(0);
  p.status({ now: 120_000, active: 1000, every: 100 }, 'pen', 120_000);
  const path = Array.from({ length: 21 }, (_, i) => ink('drag_moved', i, i, 120_000 + i * 33));
  for (let i = 0; i < 8; i++) {
    const t = 116_500 + i * 500;
    const tap = [ink('drag_started', 1, 2, t), ink('drag_ended', 1, 2, t + 5)];
    assert.deepEqual(p.packet(tap, t), tap);
  }
  const kept = p.packet(path, 120_100);
  assert.equal(kept.length, 12);
  assert.equal(kept[0], path[0]);
  assert.equal(kept.at(-1), path.at(-1));
  assert.deepEqual(p.packet(path, 124_000), path);
});

test('the longest send intervals put two groups of pens half a period apart', () => {
  const times = [0.2, 0.8].map((phase) => {
    const p = new Pace(phase);
    p.status({ now: 112_000, active: 2500, every: 100 }, 'pen', 112_000);
    p.packet([ink('drag_started', 0, 1, 112_000)], 112_000);
    assert.equal(p.interval, 1600);
    return p.wait(112_000, false);
  });
  assert.equal(Math.abs(times[0]! - times[1]!), 800);
});

test('send windows use the fastest of the last six trips, even when the clocks disagree', () => {
  function arrival(trip: number, offset: number) {
    const p = new Pace(0);
    const epoch = 112_000;
    const start = epoch + offset + trip;
    p.status({ now: epoch, active: 1000, every: 100 }, 'pen', start);
    const line = [ink('drag_moved', 1, 2, start)];
    p.packet(line, start);
    p.notice(trip - offset);
    for (let i = 0; i < 5; i++) p.notice(trip - offset + 30);
    const sent = start + p.wait(start, false);
    p.notice(trip - offset + 30);
    assert.equal(start + p.wait(start, false), sent - 30);
    // A reconnect can take a different route.
    p.forgetTrips();
    p.status({ now: epoch + 2, active: 1000, every: 100 }, 'pen', start + 2);
    assert.equal(p.wait(start, false), p.interval);
    return sent - offset + trip;
  }
  assert.equal(arrival(80, -713), arrival(10, 99));
});
