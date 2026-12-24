// The server bundle as `nub run build` makes it for a deploy, built in a copy of this checkout's layout whose
// kybersql/dist is a decoy, as a dist built by hand at an older commit is: it holds kybersql's source alone.
//
// With KYBER_TEST_BIN, a Postgres install's bin directory with kyber installed, and KYBER_TEST_PORT, the first of three
// free ports, it also starts that bundle on a primary, a streaming standby and a proxy in front that routes live queries
// to the standby, as Draw's host does (`proxy` in kybersql's test helpers), where `draw_frames`, an unlogged table, has to
// run on main.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { build, type Rolldown } from 'vite';
import { CROWDED } from './src/world.ts';
import { MAX_SHEETS, unpack, type Path } from './src/history.ts';

const draw = import.meta.dirname;
const kybersql = realpathSync(join(draw, '../../kybersql'));
const bin = process.env.KYBER_TEST_BIN;
const base = Number(process.env.KYBER_TEST_PORT ?? 0);
const run = (tool: string, ...args: string[]) => execFileSync(`${bin}/${tool}`, args, { env: { ...process.env, LANG: 'en_US.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
// A made standby before Postgres 16 refuses every live query.
const version = bin ? Number(run('pg_config', '--version').match(/PostgreSQL (\d+)/)![1]) : 0;
const routed = !bin || !base ? 'KYBER_TEST_BIN and KYBER_TEST_PORT name no Postgres to make clusters with' : version < 16 && 'live queries on a standby need Postgres 16';
const DECOY = 'kybersql/dist from an older commit';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'kyber-draw-bundle-')));
// kybersql with a decoy dist, which this example's copy links to as the checkout's links to kybersql.
const decoy = join(root, 'kybersql');
let chunk: Rolldown.OutputChunk;

before(async () => {
  const kyber = decoy;
  mkdirSync(join(kyber, 'dist'), { recursive: true });
  copyFileSync(join(kybersql, 'package.json'), join(kyber, 'package.json'));
  symlinkSync(join(kybersql, 'src'), join(kyber, 'src'));
  symlinkSync(join(kybersql, 'node_modules'), join(kyber, 'node_modules'));
  writeFileSync(join(kyber, 'dist/index.js'), `export function postgres() { throw new Error(${JSON.stringify(DECOY)}); }\nexport default postgres;\n`);
  const copy = join(root, 'examples/draw');
  mkdirSync(join(copy, 'node_modules'), { recursive: true });
  for (const file of ['package.json', 'tsconfig.json', 'vite.config.ts', 'server.ts']) copyFileSync(join(draw, file), join(copy, file));
  symlinkSync(join(draw, 'src'), join(copy, 'src'));
  for (const name of readdirSync(join(draw, 'node_modules'))) symlinkSync(name === 'kybersql' ? kyber : join(draw, 'node_modules', name), join(copy, 'node_modules', name));
  const output = (await build({ root: copy, configFile: join(copy, 'vite.config.ts'), logLevel: 'silent', build: { ssr: 'server.ts', outDir: join(root, 'dist-server') } })) as Rolldown.RolldownOutput;
  chunk = output.output[0];
});

after(() => {
  if (!process.env.KYBER_TEST_KEEP) rmSync(root, { recursive: true, force: true });
});

test('the server bundle holds kybersql from its source, beside a kybersql/dist built at an older commit', () => {
  const ours = chunk.moduleIds.filter((id) => [kybersql, decoy].some((dir) => id.startsWith(dir + sep)) && !id.includes(`${sep}node_modules${sep}`));
  assert.ok(ours.includes(join(kybersql, 'src', 'live.ts')), `kybersql's modules in the bundle: ${ours.join(', ')}`);
  assert.deepEqual(ours.filter((id) => !id.startsWith(join(kybersql, 'src') + sep)), []);
  assert.ok(!chunk.code.includes(DECOY));
});

test('the bundle starts on a host that runs live queries on a standby, sends a posted cursor back, drops what a blocked visitor sends, and outlives requests that each stopped it once', { skip: routed }, async () => {
  const { proxy } = await import('../../kybersql/test/helpers.ts');
  const { postgres } = await import('../../kybersql/src/index.ts');
  const clusters = join(root, 'clusters');
  const primary = join(clusters, 'primary');
  const standby = join(clusters, 'standby');
  const conf = (dir: string, ...lines: string[]) => appendFileSync(join(dir, 'postgresql.conf'), lines.join('\n') + '\n');
  const start = (dir: string, port: number) => {
    try {
      run('pg_ctl', '-D', dir, '-o', `-p ${port} -k /tmp`, '-l', `${dir}.log`, '-w', 'start');
    } catch (e) {
      throw new Error(`${dir} did not start: ${readFileSync(`${dir}.log`, 'utf8').split('\n').slice(-6).join('\n')}`, { cause: e });
    }
  };
  const url = `http://127.0.0.1:${base + 2}`;
  let host: Awaited<ReturnType<typeof proxy>> | undefined;
  let server: ReturnType<typeof spawn> | undefined;
  try {
    run('initdb', '-D', primary, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--locale=C');
    conf(primary, 'wal_level = logical', 'max_wal_senders = 10', 'max_replication_slots = 10', "listen_addresses = '127.0.0.1'");
    start(primary, base);
    run('pg_basebackup', '-h', '127.0.0.1', '-p', String(base), '-U', 'postgres', '-D', standby, '-R', '-X', 'stream');
    conf(standby, 'hot_standby = on', 'hot_standby_feedback = on');
    start(standby, base + 1);
    // The server takes a database with the extension, and watches on the standby, which must have replayed its creation by then.
    const psql = (port: number, text: string) => run('psql', '-XAtq', '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', text).trim();
    // An upgrade starts with the previous release's tables, which must still work while both releases run.
    psql(base, `
      create extension kyber;
      create table strokes (
        id bigint generated always as identity primary key,
        client text not null, no bigint not null, color text not null, width int not null, points jsonb not null,
        at timestamptz not null default clock_timestamp()
      );
      create unlogged table cursors (client text primary key, stroke jsonb);
      insert into cursors values ('old-server', '[[1,2]]')
    `);
    for (const until = Date.now() + 30_000; psql(base + 1, "select count(*) from pg_extension where extname = 'kyber'") !== '1'; ) {
      assert.ok(Date.now() < until, 'the standby never replayed the extension');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    host = await proxy(`postgres://postgres@127.0.0.1:${base}/postgres`, true, false, `postgres://postgres@127.0.0.1:${base + 1}/postgres`);
    const database = host.url;
    const launch = async () => {
      const started = (server = spawn(process.execPath, [join(root, 'dist-server/server.js')], {
        env: { ...process.env, DATABASE_URL: database, HOST: '127.0.0.1', PORT: String(base + 2) },
        stdio: ['ignore', 'pipe', 'pipe'],
      }));
      let printed = '';
      // It makes its tables on startup, then watches them: up once it prints its address, and a failure exits.
      await new Promise<void>((resolve, reject) => {
        const take = (d: Buffer) => {
          printed += d;
          if (printed.includes(url)) resolve();
        };
        started.stdout!.on('data', take);
        started.stderr!.on('data', take);
        started.once('exit', (code) => reject(new Error(`the server exited ${code}: ${printed.trim()}`)));
        setTimeout(() => reject(new Error(`the server printed no address in 60 s: ${printed.trim()}`)), 60_000).unref();
      });
      return started;
    };
    const first = await launch();
    const stream = await fetch(`${url}/api/demo/stream`);
    const reader = stream.body!.getReader();
    let streamed = '';
    void (async () => {
      const text = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        streamed += text.decode(value, { stream: true });
      }
    })().catch(() => {}); // The server goes before the stream when an assertion fails.
    const until = async (what: string, met: () => boolean | Promise<boolean>) => {
      for (const end = Date.now() + 15_000; !(await met()); await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, what);
    };
    // Cloudflare names the visitor's address in this header.
    const draw = async (clientId: string, address: string) => {
      const events = [
        { type: 'cursor_moved', data: { x: 10, y: 20, t: 1 } },
        { type: 'clicked', data: { x: 10, y: 20, color: 'red', width: 8 } },
      ];
      const { status } = await fetch(`${url}/api/demo/events`, { method: 'POST', headers: { 'cf-connecting-ip': address }, body: JSON.stringify({ clientId, events }) });
      assert.equal(status, 204);
    };
    const shows = (clientId: string) => until(`nothing ${clientId} drew came back`, () =>
      ['cursors', 'batch'].every((kind) => streamed.split('\n\n').some((frame) => frame.includes(`"kind":"${kind}"`) && frame.includes(`"${clientId}"`))));
    await draw('vandal', '203.0.113.7');
    await draw('vandal6', '2001:db8:1:2::a');
    await shows('vandal');
    await shows('vandal6');

    // The live files: the next waits for its turn, the current one arrives as it is written, and what a page that joins
    // it needs first holds only what came before it. Every reader gets the same bytes.
    const { now, every } = (await (await fetch(`${url}/api/demo/live`)).json()) as { now: number; every: number };
    const n = Math.floor(now / every) + 1;
    const next = await fetch(`${url}/api/demo/live/${n}.bin`);
    assert.equal(next.headers.get('cache-control'), 'public, max-age=30, no-transform');
    let written = '';
    const whole = (async () => {
      const file = next.body!.getReader();
      const text = new TextDecoder();
      for (let part = await file.read(); !part.done; part = await file.read()) written += text.decode(part.value, { stream: true });
    })();
    const before = (await (await fetch(`${url}/api/demo/start/${n}.bin`)).json()) as { lastId: number; strokes: Array<{ client: string; points: number[]; ended: boolean }> };
    assert.deepEqual(before.strokes.map((d) => [d.client, d.points, d.ended]), [['vandal', [10, 20], true], ['vandal6', [10, 20], true]]);
    const compact = await fetch(`${url}/api/demo/start/${n}.bin?paths`);
    assert.equal(compact.headers.get('content-type'), 'application/x-ndjson');
    const head = await compact.json() as { lastId: number; paths: Path[]; older: number };
    assert.equal(head.older, 0);
    assert.equal(head.lastId, before.lastId);
    assert.deepEqual(head.paths.map(unpack), before.strokes);
    await draw('late', '203.0.113.9');
    await until('what was drawn did not reach the live file as it was written', () => written.includes('"late"') && written.includes('"kind":"status"'));
    assert.ok(!written.includes('"kind":"end"'), 'the file was held until it ended');
    await whole;
    assert.ok(written.endsWith('{"kind":"end"}\n'));
    assert.equal(await (await fetch(`${url}/api/demo/live/${n}.bin`)).text(), written);
    const events = written.split('\n').filter((l) => l.includes('"kind":"batch"')).flatMap((l) => (JSON.parse(l) as { events: Array<{ id: number }> }).events);
    assert.ok(events.length > 0 && events.every((e) => e.id > before.lastId));
    assert.equal((await fetch(`${url}/api/demo/live/${n + 9}.bin`)).status, 404);

    // Blocked by name, by the address they drew from, and, for one this server hasn't heard from, from the first they send.
    const db = postgres(host.url, { max: 1 });
    try {
      await db`insert into blocks (client) values ('vandal'), ('vandal6'), ('unheard')`;
      const located = (n: number) => until(`${n} blocked visitors' addresses weren't written down`, async () => (await db`select from blocks where address is not null`).length === n);
      await located(2);
      await draw('unheard', '198.51.100.9');
      await located(3);
      // Past the live query's delivery of those addresses, so a page with a new name is stopped by its address alone.
      await new Promise((r) => setTimeout(r, 500));
      streamed = '';
      await draw('vandal', '192.0.2.50');
      await draw('reloaded', '203.0.113.7');
      await draw('reloaded6', '2001:db8:1:2:ffff::1');
      await draw('unheard2', '198.51.100.9');
      await draw('neighbor', '203.0.113.8');
      await draw('neighbor6', '2001:db8:1:3::a');
      await shows('neighbor');
      await shows('neighbor6');
      for (const name of ['vandal', 'reloaded', 'reloaded6', 'unheard2']) assert.ok(!streamed.includes(`"${name}"`), `${name} was drawn`);
      assert.deepEqual((await db`select distinct client from events order by 1`).map((r) => r.client), ['late', 'neighbor', 'neighbor6', 'vandal', 'vandal6']);

      await db`delete from blocks`;
      await new Promise((r) => setTimeout(r, 500));
      await draw('reloaded', '203.0.113.7');
      await shows('reloaded');
    } finally {
      await db.end();
    }

    // Requests that each stopped the server once: a body of `null`, a path `URL` can't read, as a request and as a
    // socket's upgrade, a socket's message of `null`, and times a bigint can't hold.
    const raw = (text: string) =>
      new Promise<string>((resolve) => {
        let reply = '';
        const socket = connect(base + 2, '127.0.0.1', () => socket.write(text));
        socket.on('data', (d) => (reply += d)).on('error', () => {}).on('close', () => resolve(reply.split('\r\n')[0]!));
      });
    const post = async (body: string) => (await fetch(`${url}/api/demo/events`, { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.20' }, body })).status;
    assert.equal(await post('null'), 400);
    assert.equal(await post('"text"'), 400);
    assert.equal(await raw('GET //a:b HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'), 'HTTP/1.1 400 Bad Request');
    await raw('GET //a:b HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    const ws = new WebSocket(`${url.replace('http:', 'ws:')}/api/demo/events`);
    await new Promise((resolve) => ws.addEventListener('open', resolve));
    ws.send('null');
    assert.equal(await new Promise((resolve) => ws.addEventListener('close', (e) => resolve(e.code))), 1003);
    const timed = (t: number) => [
      { type: 'cursor_moved', data: { x: 1, y: 2, t } },
      { type: 'clicked', data: { x: 1, y: 2, color: 'red', width: 8, t } },
      { type: 'drag_started', data: { x: 3, y: 4, color: 'red', width: 8, t } },
      { type: 'drag_moved', data: { x: 5, y: 6, t } },
      { type: 'drag_ended', data: { x: 7, y: 8, t } },
    ];
    for (const t of [1e300, -1e300, 2 ** 63]) assert.equal(await post(JSON.stringify({ clientId: 'reloaded', events: timed(t) })), 204);
    await new Promise((r) => setTimeout(r, 300));
    await draw('survivor', '203.0.113.21');
    await shows('survivor');

    // Finished strokes from another release arrive through the standby, even if it knows nothing of frames.
    psql(base, `insert into strokes (client, no, color, width, points) values ('other', 1, 'red', 8, '[[1,2],[3,4]]')`);
    await until('the other server did not finish its stroke', () => streamed.split('\n\n').some((s) => s.includes('"other"') && s.includes('"drag_ended"')));

    // Rewrite a name inside Postgres. Both the cursor and the ink must come from the live query, never the write.
    psql(base, `
      create function rename_pen() returns trigger language plpgsql as $$
      begin
        new.body = replace(new.body, '"before-db"', '"after-db"');
        new.body = replace(new.body, '"packet"', '"from-pg"');
        return new;
      end;
      $$;
      create trigger rename_pen before update on draw_frames for each row execute function rename_pen()
    `);
    const line = (clientId: string, types: string[], start = 0) => post(JSON.stringify({
      clientId, sentAt: Date.now(),
      events: types.flatMap((type, i) => {
        const data = { x: start + i, y: 10, t: 1000 + (start + i) * 50, color: 'blue', width: 8 };
        const stroke = { type, data }, cursor = { type: 'cursor_moved', data };
        return i % 2 ? [cursor, stroke] : [stroke, cursor];
      }),
    }));
    const types = ['drag_started', 'drag_moved', 'drag_ended', 'drag_started', 'drag_moved', 'drag_ended'];
    streamed = '';
    assert.equal(await line('before-db', types), 204);
    await shows('after-db');
    const updates = () => streamed.split('\n\n').filter((s) => s.startsWith('data: ')).map((s) => JSON.parse(s.slice(6)));
    const pens = updates().flatMap((f) => f.cursors ?? []);
    const quiet = pens.find((p) => p[0] === 'after-db');
    assert.deepEqual(quiet[8], types.map((_, i) => [i, 10, (i - 5) * 50]));
    assert.ok(Number.isFinite(quiet[9]) && quiet[9] >= 0);
    assert.equal(psql(base, "select count(*) from strokes where client = 'before-db'"), '2');
    // A second flush cannot replay the first or lose a quick stroke to it.
    assert.equal(await line('before-db', ['drag_started'], 6), 204);
    await until('the next stroke never began', () => updates().flatMap((f) => f.events ?? []).some((e) => e.client === 'after-db' && e.data.x === 6));
    assert.ok(!streamed.includes('"before-db"'));
    assert.deepEqual(updates().flatMap((f) => f.events ?? []).filter((e) => e.client === 'after-db').map((e) => e.type), [...types, 'drag_started']);

    // The compact path must also come from the live query and keep an end even when the last two positions coincide.
    await Promise.all(Array.from({ length: CROWDED + 1 }, (_, i) => line(`writer-${i}`, ['clicked'])));
    await until('no crowd status', () => updates().some((f) => f.kind === 'status' && f.active > CROWDED));
    const response = await fetch(`${url}/api/demo/live`);
    const hint = await response.json();
    assert.equal(hint.status.now, hint.now);
    assert.ok(hint.status.active > CROWDED);
    assert.equal(hint.status.every, 100);
    const earliest = Date.now();
    assert.equal(await post(JSON.stringify({ clientId: 'packet', sentAt: 105, events: [
      { type: 'drag_started', data: { x: 0, y: 0, color: 'blue', width: 8, t: 100 } },
      [1, 2, -40], [7, 8, 'bad'], [3, 4, -30], [5, 6, -20],
      { type: 'drag_ended', data: { x: 5, y: 6, t: 104 } },
      { type: 'cursor_moved', data: { x: 5, y: 6, t: 104 } },
    ] })), 204);
    await shows('from-pg');
    const packet = updates().flatMap((f) => f.events ?? []).filter((e) => e.client === 'from-pg');
    assert.deepEqual(packet.map((r) => [r.type, r.t]), [['drag_started', 100], ['drag_ended', 104]]);
    assert.deepEqual(packet[1].via, [-2, -2, 0, -2, -2, 0, -10, -10, -10]);
    assert.deepEqual(packet[1].data, { x: 5, y: 6 });
    const tip = updates().flatMap((f) => f.cursors ?? []).find((c) => c[0] === 'from-pg');
    assert.deepEqual(tip.slice(0, 9), ['from-pg', 5, 6, 'blue', 8, 0, null, 104, null]);
    assert.ok(tip[9] + 105 >= earliest && tip[9] + 105 <= Date.now(), 'the trip includes clock skew');
    assert.deepEqual(JSON.parse(psql(base, "select points from strokes where client = 'packet'")), [[0, 0], [1, 2], [3, 4], [5, 6]]);

    // A delayed office connection can deliver many strokes at once. The address limit may
    // thin their interiors, but a late stroke still needs both its first and its last point.
    const office = await Promise.all(Array.from({ length: 56 }, async (_, i) => {
      const events = Array.from({ length: 19 }, (_, x) => ({
        type: x === 0 ? 'drag_started' : x === 18 ? 'drag_ended' : 'drag_moved',
        data: { x, y: i, t: x, color: 'red', width: 8 },
      }));
      const res = await fetch(`${url}/api/demo/events`, {
        method: 'POST', headers: { 'cf-connecting-ip': '192.0.2.151' },
        body: JSON.stringify({ clientId: `office-${i}`, events }),
      });
      return res.status;
    }));
    assert.ok(office.every((code) => code === 204 || code === 429));
    await until('a late stroke lost an endpoint', () => psql(base, `
      select count(*) from strokes where client like 'office-%'
        and points->0->>0 = '0' and points->-1->>0 = '18'
    `) === '56');

    // Clearing also drops the pen that's down now: lifting it afterwards cannot bring the drawing back.
    execFileSync(process.execPath, ['--import', './source.ts', 'clear.ts'], {
      cwd: import.meta.dirname, env: { ...process.env, DATABASE_URL: `postgres://postgres@127.0.0.1:${base}/postgres` },
    });
    await until('the clear did not reach the page', () => streamed.includes('"canvas_cleared"'));
    assert.equal(await line('before-db', ['drag_moved', 'drag_ended'], 7), 204);
    await draw('fresh', '203.0.113.22');
    await shows('fresh');
    assert.equal(psql(base, 'select client from strokes'), 'fresh');
    assert.equal(psql(base, 'select count(*) from cursors where stroke is not null'), '0');
    const replay = await (await fetch(`${url}/api/demo/replay`)).json() as { events: Array<{ type: string }> };
    assert.deepEqual(replay.events.map((e) => e.type), ['canvas_cleared', 'clicked']);

    // The queries on main and the standby can deliver in either order. Show the stroke after a clear first,
    // then the earlier clear: the older ink must go but the new stroke must stay, once.
    psql(base, `
      delete from strokes;
      insert into strokes (client, no, color, width, points) values ('raced', 1, 'red', 8, '[[5,6]]')
    `);
    await until('the standby did not deliver the new stroke', () => streamed.includes('"raced"'));
    psql(base, `
      update draw_frames set generation = generation + 1, body = '[]',
        at = (select at from strokes where client = 'raced') - interval '1 microsecond'
    `);
    await until('the earlier clear did not arrive', () => updates().flatMap((f) => f.events ?? []).filter((e) => e.type === 'canvas_cleared').length === 2);
    const after = await (await fetch(`${url}/api/demo/replay`)).json() as { events: Array<{ client: string }> };
    assert.deepEqual(after.events.map((e) => e.client), ['admin', 'raced']);

    // Cross the replay cap and the point at which it compacts. A fresh page and one resuming from a recent id
    // must both get exactly the events left to read, in the same order.
    psql(base, `
      insert into strokes (client, no, color, width, points)
      select 'line-' || n, n, 'blue', 8, (select jsonb_agg(jsonb_build_array(x, 1) order by x) from generate_series(1,600) x)
      from generate_series(1,38) n order by n
    `);
    const newest = async () => (await (await fetch(`${url}/api/demo/replay`)).json() as {
      events: Array<{ id: number; client: string; data: { x: number } }>;
    }).events;
    await until('finished strokes did not reach the replay', async () => (await newest()).at(-1)?.client === 'line-38');
    const kept = await newest();
    assert.equal(kept.length, 20_000);
    assert.equal(kept[0]!.client, 'line-5');
    assert.equal(kept[0]!.data.x, 401);
    assert.equal(kept.at(-1)!.data.x, 600);
    const resumed = await fetch(`${url}/api/demo/stream?since=${kept.at(-4)!.id}`, { signal: AbortSignal.timeout(5000) });
    const lines = resumed.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('\n\n')) {
      const { value, done } = await lines.read();
      assert.ok(!done);
      text += decoder.decode(value, { stream: true });
    }
    await lines.cancel();
    assert.deepEqual(JSON.parse(text.split('\n\n')[0]!.slice(6)).events, kept.slice(-3));
    assert.equal(first.exitCode, null);
    await reader.cancel();
    await new Promise((r) => (first.once('exit', r), first.kill('SIGTERM')));

    // The minute exceeds both the row and byte limits of a single result. A restart must keep it in order.
    psql(base, `
      delete from strokes;
      insert into strokes (client, no, color, width, points)
      select 'stroke-' || n, n, 'blue', 8,
        (select jsonb_agg(jsonb_build_array(1000 + x, 1000 - x) order by x) from generate_series(1,360) x)
      from generate_series(1,2400) n order by n;
      insert into strokes (client, no, color, width, points)
      select 'stroke-' || n, n, 'blue', 8, '[[20,30]]'::jsonb from generate_series(2401,100001) n order by n
    `);
    await until('the standby did not catch up', () => psql(base + 1, "select count(*) from strokes where client = 'stroke-100001'") === '1');
    await launch();
    const clock = await (await fetch(`${url}/api/demo/live`)).json() as { now: number; every: number };
    const file = Math.floor(clock.now / clock.every);
    const picture = await fetch(`${url}/api/demo/start/${file}.bin?paths`);
    const startPage = await picture.json() as { paths: Path[]; older: number; sheets: string[] };
    assert.ok(startPage.sheets.length > 0 && startPage.sheets.length <= MAX_SHEETS);
    assert.equal(new Set(startPage.sheets).size, startPage.sheets.length);
    const past: Path[] = [];
    for (const key of startPage.sheets) {
      const sheet = await fetch(`${url}/api/demo/start/${key}.bin`);
      assert.equal(sheet.status, 200);
      assert.match(sheet.headers.get('cache-control')!, /public, max-age=60/);
      for (const line of (await sheet.text()).trimEnd().split('\n')) {
        const part = JSON.parse(line) as { key: string; paths: Path[] };
        assert.equal(part.key, key);
        past.push(...part.paths);
      }
    }
    const missing = await fetch(`${url}/api/demo/start/${crypto.randomUUID()}.bin`);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    assert.equal(past.length, startPage.older);
    const restored = [...past, ...startPage.paths].map(unpack);
    assert.equal(restored.length, 100001);
    for (let i = 0; i < restored.length; i++) {
      const stroke = restored[i]!;
      assert.equal(stroke.client, `stroke-${i + 1}`);
      assert.equal(stroke.points.length, i < 2400 ? 720 : 2);
      assert.deepEqual(stroke.points.slice(-2), i < 2400 ? [1360, 640] : [20, 30]);
      assert.ok(stroke.ended);
    }

    // The standby was asked for each live query, and main for the one on `draw_frames`.
    const asked = host.seen.map((s) => s['kyber.live']).filter(Boolean);
    assert.ok(asked.includes('on') && asked.includes('main'), `kyber.live asked for: ${asked.join(', ')}`);
  } finally {
    if (server && server.exitCode === null) await new Promise((r) => (server!.once('exit', r), server!.kill('SIGTERM')));
    await host?.close();
    for (const dir of [standby, primary]) {
      try {
        run('pg_ctl', '-D', dir, '-m', 'immediate', '-w', 'stop');
      } catch {}
    }
  }
});
