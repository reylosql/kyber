import { useEffect, useMemo, useReducer, useRef, useState } from 'react';

interface TodoRow {
  id: number;
  owner: 'ada' | 'bob';
  title: string;
  done: boolean;
}

interface WatchedRow {
  id: number;
  title: string;
  done: boolean;
}

interface DemoEvent {
  seq: number;
  kind: 'added' | 'changed' | 'removed' | 'skipped';
  txids: string[];
  newIndex?: number;
  oldIndex?: number;
  row?: WatchedRow;
  previous?: WatchedRow;
  reason?: string;
  actor?: string;
}

interface DemoState {
  mode: 'live' | 'local';
  visitors: number;
  table: TodoRow[];
  watched: WatchedRow[];
  runCount: number;
  skipped: number;
  events: DemoEvent[];
  lastSql: string;
  nextId: number;
  nextTxid: number;
  nextSeq: number;
}

const SEED_TABLE: TodoRow[] = [
  { id: 1, owner: 'ada', title: 'Write the docs', done: false },
  { id: 2, owner: 'ada', title: 'Index owner column', done: true },
  { id: 3, owner: 'bob', title: 'Tune shared_buffers', done: false },
];

const ADA_TITLES = [
  'Add replica routing',
  'Verify delta probe',
  'Enable RLS policy',
  'Check WAL slot',
];

const BOB_TITLES = [
  'Vacuum orders table',
  'Rotate backup key',
  'Inspect pg_stat_io',
];

function adaView(table: TodoRow[]): WatchedRow[] {
  return table
    .filter((r) => r.owner === 'ada')
    .map(({ id, title, done }) => ({ id, title, done }));
}

function makeInitialState(): DemoState {
  return {
    mode: 'local',
    visitors: 1,
    table: SEED_TABLE,
    watched: adaView(SEED_TABLE),
    runCount: 1,
    skipped: 0,
    events: [],
    lastSql: 'select id, title, done from demo_todos where owner = \'ada\' order by id;',
    nextId: 4,
    nextTxid: 1041,
    nextSeq: 0,
  };
}

type MutationInput =
  | { action: 'toggle'; id: number }
  | { action: 'add'; owner: 'ada' | 'bob'; title: string }
  | { action: 'delete'; id: number }
  | { action: 'reset' };

type LocalMutation = MutationInput & { actor: string };

type Action =
  | {
      type: 'server-snapshot';
      visitors: number;
      table: TodoRow[];
      watched: WatchedRow[];
      runCount: number;
      skipped: number;
      events: DemoEvent[];
    }
  | {
      type: 'server-event';
      event: DemoEvent;
      watched: WatchedRow[];
      runCount: number;
      skipped: number;
      table: TodoRow[];
    }
  | { type: 'server-visitors'; visitors: number }
  | { type: 'set-sql'; sql: string }
  | { type: 'local-mutate'; mutation: LocalMutation };

function sqlForMutation(m: MutationInput, table: TodoRow[]): string {
  if (m.action === 'toggle') {
    const row = table.find((r) => r.id === m.id);
    const nextDone = row ? !row.done : true;
    return `update demo_todos set done = ${nextDone} where id = ${m.id};`;
  }
  if (m.action === 'add') {
    return `insert into demo_todos (owner, title) values ('${m.owner}', '${m.title}');`;
  }
  if (m.action === 'delete') {
    return `delete from demo_todos where id = ${m.id};`;
  }
  return `truncate demo_todos; -- re-seeded`;
}

function applyLocalMutation(state: DemoState, m: LocalMutation): DemoState {
  let nextTable = state.table;
  let nextId = state.nextId;
  let mutatedOwner: 'ada' | 'bob' | undefined;
  const lastSql = sqlForMutation(m, state.table);

  if (m.action === 'toggle') {
    const target = state.table.find((r) => r.id === m.id);
    if (!target) return state;
    mutatedOwner = target.owner;
    nextTable = state.table.map((r) => (r.id === m.id ? { ...r, done: !r.done } : r));
  } else if (m.action === 'add') {
    mutatedOwner = m.owner;
    const trimmed = state.table.length >= 8 ? state.table.slice(1) : state.table;
    nextTable = [...trimmed, { id: nextId++, owner: m.owner, title: m.title, done: false }];
  } else if (m.action === 'delete') {
    const target = state.table.find((r) => r.id === m.id);
    if (!target) return state;
    mutatedOwner = target.owner;
    nextTable = state.table.filter((r) => r.id !== m.id);
  } else if (m.action === 'reset') {
    nextTable = SEED_TABLE;
    nextId = 4;
  }

  const txid = String(state.nextTxid + 1);
  let seq = state.nextSeq;
  const nextWatched = adaView(nextTable);

  if (mutatedOwner === 'bob') {
    const skippedEv: DemoEvent = {
      seq: ++seq,
      kind: 'skipped',
      txids: [txid],
      reason: "owner = 'bob' outside index range (0 reruns)",
      actor: m.actor,
    };
    return {
      ...state,
      table: nextTable,
      lastSql,
      nextId,
      nextTxid: state.nextTxid + 1,
      nextSeq: seq,
      skipped: state.skipped + 1,
      events: [skippedEv, ...state.events].slice(0, 24),
    };
  }

  const newEvents: DemoEvent[] = [];
  const prevMap = new Map(state.watched.map((r, i) => [r.id, { r, i }]));
  const nextMap = new Map(nextWatched.map((r, i) => [r.id, { r, i }]));

  for (const [id, { r, i }] of prevMap) {
    if (!nextMap.has(id)) {
      newEvents.push({ seq: ++seq, kind: 'removed', oldIndex: i, row: r, txids: [txid], actor: m.actor });
    }
  }
  for (const [id, { r, i }] of nextMap) {
    const old = prevMap.get(id);
    if (!old) {
      newEvents.push({ seq: ++seq, kind: 'added', newIndex: i, row: r, txids: [txid], actor: m.actor });
    } else if (old.r.title !== r.title || old.r.done !== r.done || old.i !== i) {
      newEvents.push({
        seq: ++seq,
        kind: 'changed',
        oldIndex: old.i,
        newIndex: i,
        row: r,
        previous: old.r,
        txids: [txid],
        actor: m.actor,
      });
    }
  }

  return {
    ...state,
    table: nextTable,
    watched: nextWatched,
    runCount: state.runCount + (newEvents.length > 0 ? 1 : 0),
    events: [...newEvents.reverse(), ...state.events].slice(0, 24),
    lastSql,
    nextId,
    nextTxid: state.nextTxid + 1,
    nextSeq: seq,
  };
}

function reducer(state: DemoState, action: Action): DemoState {
  switch (action.type) {
    case 'server-snapshot':
      return {
        ...state,
        mode: 'live',
        visitors: action.visitors,
        table: action.table,
        watched: action.watched,
        runCount: action.runCount,
        skipped: action.skipped,
        events: action.events,
      };
    case 'server-event': {
      const exists = state.events.some((e) => e.seq === action.event.seq);
      return {
        ...state,
        mode: 'live',
        table: action.table,
        watched: action.watched,
        runCount: action.runCount,
        skipped: action.skipped,
        events: exists ? state.events : [action.event, ...state.events].slice(0, 24),
      };
    }
    case 'server-visitors':
      return { ...state, visitors: action.visitors };
    case 'set-sql':
      return { ...state, lastSql: action.sql };
    case 'local-mutate':
      return applyLocalMutation(state, action.mutation);
  }
}

export function HeroDemo() {
  const [state, dispatch] = useReducer(reducer, undefined, makeInitialState);
  const [busy, setBusy] = useState(false);
  const adaIdx = useRef(0);
  const bobIdx = useRef(0);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const actorId = useMemo(() => `v-${Math.random().toString(36).slice(2, 8)}`, []);
  const demoBase = (import.meta.env.VITE_DEMO_URL as string | undefined) ?? '/api/demo';

  useEffect(() => {
    let closed = false;
    let es: EventSource | null = null;

    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel('kyber-live-demo-v3');
      channelRef.current = bc;
      bc.onmessage = (msg) => {
        const data = msg.data as { kind?: string; mutation?: LocalMutation };
        if (data?.kind === 'mutate' && data.mutation) {
          dispatch({ type: 'local-mutate', mutation: data.mutation });
        }
      };
    }

    void fetch(`${demoBase}/health`, { method: 'GET' })
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => {
        if (closed || !info?.ok) return;
        es = new EventSource(`${demoBase}/stream`);
        es.onmessage = (ev) => {
          const msg = JSON.parse(ev.data) as Record<string, unknown>;
          if (msg.type === 'snapshot') {
            const scenarios = msg.scenarios as Record<string, { data: WatchedRow[]; runCount: number; skipped: number; events: DemoEvent[] }>;
            const idx = scenarios?.index;
            if (!idx) return;
            dispatch({
              type: 'server-snapshot',
              visitors: Number(msg.visitors ?? 1),
              table: msg.table as TodoRow[],
              watched: idx.data,
              runCount: idx.runCount,
              skipped: idx.skipped,
              events: idx.events,
            });
          } else if (msg.type === 'event' && msg.scenario === 'index') {
            dispatch({
              type: 'server-event',
              event: msg.event as DemoEvent,
              watched: msg.data as WatchedRow[],
              runCount: Number(msg.runCount ?? 1),
              skipped: Number(msg.skipped ?? 0),
              table: msg.table as TodoRow[],
            });
          } else if (msg.type === 'visitors') {
            dispatch({ type: 'server-visitors', visitors: Number(msg.visitors ?? 1) });
          }
        };
      })
      .catch(() => {
        // Static preview without backend; stay quietly in BroadcastChannel multi-tab mode.
      });

    return () => {
      closed = true;
      es?.close();
      channelRef.current?.close();
    };
  }, [demoBase]);

  async function mutate(mutation: MutationInput) {
    const full: LocalMutation = { ...mutation, actor: actorId };
    dispatch({ type: 'set-sql', sql: sqlForMutation(mutation, state.table) });

    if (state.mode === 'live') {
      setBusy(true);
      try {
        await fetch(`${demoBase}/mutate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(full),
        });
      } finally {
        setBusy(false);
      }
      return;
    }

    dispatch({ type: 'local-mutate', mutation: full });
    channelRef.current?.postMessage({ kind: 'mutate', mutation: full });
  }

  const lastEv = state.events[0];

  return (
    <div className="kd-win" data-mode={state.mode}>
      {/* Single quiet top bar */}
      <div className="kd-bar">
        <div className="kd-bar-flow">
          <span>Postgres</span>
          <span className="kd-arrow" aria-hidden="true">
            →
          </span>
          <span>Live query</span>
          <span className="kd-arrow" aria-hidden="true">
            →
          </span>
          <span>for await events</span>
        </div>

        <div className="kd-bar-right">
          <span className="kd-live-state" data-live={state.mode === 'live' || undefined}>
            <span className="kd-dot" aria-hidden="true" />
            {state.mode === 'live'
              ? `Live Postgres · ${state.visitors} ${state.visitors === 1 ? 'connected' : 'connected'}`
              : 'Multi-tab sync'}
          </span>
          <button type="button" className="kd-linkbtn" disabled={busy} onClick={() => void mutate({ action: 'reset' })}>
            Reset
          </button>
        </div>
      </div>

      {/* Three flat, hairline-separated panes */}
      <div className="kd-cols">
        {/* 1. Postgres table */}
        <section className="kd-col" aria-label="Postgres table">
          <header className="kd-col-head">
            <span className="kd-col-title">Postgres</span>
            <code className="kd-col-sub">table demo_todos</code>
          </header>

          <div className="kd-col-body">
            <table className="kd-tbl">
              <thead>
                <tr>
                  <th aria-label="Done" />
                  <th>owner</th>
                  <th>title</th>
                  <th aria-label="Delete" />
                </tr>
              </thead>
              <tbody>
                {state.table.map((row) => (
                  <tr key={row.id} data-owner={row.owner}>
                    <td className="kd-td-chk">
                      <input
                        type="checkbox"
                        checked={row.done}
                        disabled={busy}
                        aria-label={`Toggle ${row.title}`}
                        onChange={() => void mutate({ action: 'toggle', id: row.id })}
                      />
                    </td>
                    <td className="kd-td-owner" data-ada={row.owner === 'ada' || undefined}>
                      {row.owner}
                    </td>
                    <td className={row.done ? 'kd-td-title is-done' : 'kd-td-title'}>{row.title}</td>
                    <td className="kd-td-del">
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`Delete ${row.title}`}
                        onClick={() => void mutate({ action: 'delete', id: row.id })}
                      >
                        ×
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="kd-actions">
              <button
                type="button"
                className="kd-act"
                disabled={busy}
                onClick={() =>
                  void mutate({ action: 'add', owner: 'ada', title: ADA_TITLES[adaIdx.current++ % ADA_TITLES.length]! })
                }
              >
                + Insert for ada
              </button>
              <button
                type="button"
                className="kd-act kd-act-muted"
                disabled={busy}
                onClick={() =>
                  void mutate({ action: 'add', owner: 'bob', title: BOB_TITLES[bobIdx.current++ % BOB_TITLES.length]! })
                }
              >
                + Insert for bob
              </button>
            </div>
          </div>

          <footer className="kd-col-foot">
            <code className="kd-sql-echo">{state.lastSql}</code>
          </footer>
        </section>

        {/* 2. Watched live.data */}
        <section className="kd-col" aria-label="Watched query result">
          <header className="kd-col-head">
            <span className="kd-col-title">live.data</span>
            <code className="kd-col-sub">where owner = &apos;ada&apos;</code>
          </header>

          <div className="kd-col-body">
            {state.watched.length === 0 ? (
              <div className="kd-empty">No matching rows.</div>
            ) : (
              <table className="kd-tbl kd-tbl-result">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>title</th>
                    <th>done</th>
                  </tr>
                </thead>
                <tbody>
                  {state.watched.map((row, idx) => {
                    const fresh =
                      lastEv &&
                      (lastEv.kind === 'added' || lastEv.kind === 'changed') &&
                      lastEv.row?.id === row.id;
                    return (
                      <tr key={row.id} data-fresh={fresh || undefined}>
                        <td className="kd-td-idx">{idx}</td>
                        <td className={row.done ? 'kd-td-title is-done' : 'kd-td-title'}>{row.title}</td>
                        <td className="kd-td-bool">{String(row.done)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          <footer className="kd-col-foot kd-stats">
            <span>
              runs <strong>{state.runCount}</strong>
            </span>
            <span>
              skipped <strong>{state.skipped}</strong>
            </span>
          </footer>
        </section>

        {/* 3. Dedicated Events stream */}
        <section className="kd-col kd-col-events" aria-label="Events stream">
          <header className="kd-col-head">
            <span className="kd-col-title">Events</span>
            <code className="kd-col-sub">for await (const event of live)</code>
          </header>

          <div className="kd-col-body kd-log-body">
            {state.events.length === 0 ? (
              <div className="kd-empty">
                Edit a row on the left to watch commits stream in. Writes for <code>bob</code> skip the query.
              </div>
            ) : (
              <ol className="kd-log">
                {state.events.map((ev) => {
                  const remote = ev.actor && ev.actor !== actorId;
                  const xid = ev.txids[ev.txids.length - 1];
                  return (
                    <li key={ev.seq} className="kd-log-item" data-kind={ev.kind}>
                      <div className="kd-log-meta">
                        <span className="kd-kind" data-kind={ev.kind}>
                          {ev.kind === 'skipped' ? 'skipped' : ev.kind}
                        </span>
                        {ev.kind === 'added' && <span className="kd-pos">[{ev.newIndex}]</span>}
                        {ev.kind === 'changed' && (
                          <span className="kd-pos">
                            [{ev.oldIndex === ev.newIndex ? ev.newIndex : `${ev.oldIndex}→${ev.newIndex}`}]
                          </span>
                        )}
                        {ev.kind === 'removed' && <span className="kd-pos">[{ev.oldIndex}]</span>}
                        <span className="kd-xid">
                          txid {xid}
                          {remote ? ' · remote' : ''}
                        </span>
                      </div>

                      {ev.kind === 'skipped' ? (
                        <div className="kd-log-skip">{ev.reason}</div>
                      ) : (
                        <code className="kd-log-row">
                          {`{ id: ${ev.row!.id}, title: ${JSON.stringify(ev.row!.title)}, done: ${ev.row!.done} }`}
                        </code>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
