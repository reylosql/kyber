import { useEffect, useMemo, useReducer, useRef, useState } from 'react';

type ScenarioId = 'index' | 'group' | 'rls';

interface TodoRow {
  id: number;
  owner: 'ada' | 'bob';
  title: string;
  done: boolean;
}

interface DemoEvent {
  seq: number;
  scenario: ScenarioId;
  kind: 'added' | 'changed' | 'removed' | 'skipped';
  txids: string[];
  newIndex?: number;
  oldIndex?: number;
  row?: Record<string, unknown>;
  previous?: Record<string, unknown>;
  reason?: string;
  actor?: string;
  at: number;
}

interface ScenarioState {
  data: Record<string, unknown>[];
  runCount: number;
  skipped: number;
  events: DemoEvent[];
}

interface DemoState {
  mode: 'live' | 'local';
  visitors: number;
  table: TodoRow[];
  nextId: number;
  nextTxid: number;
  nextSeq: number;
  scenarios: Record<ScenarioId, ScenarioState>;
}

const SCENARIO_META: Record<
  ScenarioId,
  {
    label: string;
    sql: string;
    detail: string;
    note: string;
  }
> = {
  index: {
    label: 'Index filter',
    sql: `select id, title, done from demo_todos where owner = 'ada' order by id`,
    detail: `create index on demo_todos (owner)`,
    note: "B-tree scan records owner = 'ada'. Commits for 'bob' never rerun the query.",
  },
  group: {
    label: 'Group + count',
    sql: `select owner, count(*)::int as open from demo_todos where not done group by owner order by owner`,
    detail: `key: (row) => row.owner`,
    note: 'Aggregates work like any other SELECT. Toggling done updates only the affected owner row.',
  },
  rls: {
    label: 'Per-user RLS',
    sql: `sql.as({ role: 'kyber_demo_viewer', settings: { 'app.user': 'ada' } })\`select id, title, done from demo_todos order by id\``,
    detail: `using (owner = current_setting('app.user', true))`,
    note: 'Postgres evaluates the RLS policy inside the worker on every rerun.',
  },
};

const SEED_TABLE: TodoRow[] = [
  { id: 1, owner: 'ada', title: 'Write the docs', done: false },
  { id: 2, owner: 'ada', title: 'Index owner column', done: true },
  { id: 3, owner: 'bob', title: 'Tune shared_buffers', done: false },
];

const ADA_PRESETS = [
  'Add replica routing',
  'Verify delta probe',
  'Enable RLS policy',
  'Benchmark fan-out',
  'Check WAL slot',
];

const BOB_PRESETS = [
  'Vacuum orders table',
  'Check pg_stat_io',
  'Rotate backup key',
];

function computeView(scenario: ScenarioId, table: TodoRow[]): Record<string, unknown>[] {
  if (scenario === 'group') {
    const counts = new Map<string, number>();
    for (const r of table) {
      if (!r.done) counts.set(r.owner, (counts.get(r.owner) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([owner, open]) => ({ owner, open }));
  }
  return table
    .filter((r) => r.owner === 'ada')
    .map(({ id, title, done }) => ({ id, title, done }));
}

function diffRows(
  prev: Record<string, unknown>[],
  next: Record<string, unknown>[],
  keyOf: (r: Record<string, unknown>) => string,
  scenario: ScenarioId,
  txid: string,
  actor: string,
  seqStart: number,
): { events: DemoEvent[]; nextSeq: number } {
  const events: DemoEvent[] = [];
  let seq = seqStart;
  const prevByKey = new Map(prev.map((r, i) => [keyOf(r), { r, i }]));
  const nextByKey = new Map(next.map((r, i) => [keyOf(r), { r, i }]));

  for (const [k, { r, i }] of prevByKey) {
    if (!nextByKey.has(k)) {
      events.push({
        seq: ++seq,
        scenario,
        kind: 'removed',
        oldIndex: i,
        row: r,
        txids: [txid],
        actor,
        at: Date.now(),
      });
    }
  }
  for (const [k, { r, i }] of nextByKey) {
    const old = prevByKey.get(k);
    if (!old) {
      events.push({
        seq: ++seq,
        scenario,
        kind: 'added',
        newIndex: i,
        row: r,
        txids: [txid],
        actor,
        at: Date.now(),
      });
    } else if (JSON.stringify(old.r) !== JSON.stringify(r) || old.i !== i) {
      events.push({
        seq: ++seq,
        scenario,
        kind: 'changed',
        oldIndex: old.i,
        newIndex: i,
        row: r,
        previous: old.r,
        txids: [txid],
        actor,
        at: Date.now(),
      });
    }
  }
  return { events, nextSeq: seq };
}

function makeInitialState(): DemoState {
  return {
    mode: 'local',
    visitors: 1,
    table: SEED_TABLE,
    nextId: 4,
    nextTxid: 1041,
    nextSeq: 0,
    scenarios: {
      index: { data: computeView('index', SEED_TABLE), runCount: 1, skipped: 0, events: [] },
      group: { data: computeView('group', SEED_TABLE), runCount: 1, skipped: 0, events: [] },
      rls: { data: computeView('rls', SEED_TABLE), runCount: 1, skipped: 0, events: [] },
    },
  };
}

type MutationInput =
  | { action: 'toggle'; id: number }
  | { action: 'add'; owner: 'ada' | 'bob'; title: string }
  | { action: 'delete'; id: number }
  | { action: 'reset' };

type LocalMutation = MutationInput & { actor: string };

type Action =
  | { type: 'server-snapshot'; visitors: number; table: TodoRow[]; scenarios: Record<ScenarioId, ScenarioState> }
  | {
      type: 'server-event';
      scenario: ScenarioId;
      event: DemoEvent;
      data: Record<string, unknown>[];
      runCount: number;
      skipped: number;
      table: TodoRow[];
    }
  | { type: 'server-visitors'; visitors: number }
  | { type: 'local-mutate'; mutation: LocalMutation }
  | { type: 'clear-events'; scenario: ScenarioId };

function applyLocalMutation(state: DemoState, m: LocalMutation): DemoState {
  let nextTable = state.table;
  let nextId = state.nextId;
  let mutatedOwner: 'ada' | 'bob' | undefined;

  if (m.action === 'toggle') {
    const target = state.table.find((r) => r.id === m.id);
    if (!target) return state;
    mutatedOwner = target.owner;
    nextTable = state.table.map((r) => (r.id === m.id ? { ...r, done: !r.done } : r));
  } else if (m.action === 'add') {
    mutatedOwner = m.owner;
    const trimmed = state.table.length >= 10 ? state.table.slice(1) : state.table;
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
  const nextScenarios = { ...state.scenarios };

  for (const scenario of ['index', 'group', 'rls'] as ScenarioId[]) {
    const prevS = state.scenarios[scenario];
    const nextData = computeView(scenario, nextTable);
    const keyOf = (r: Record<string, unknown>) => String(scenario === 'group' ? r.owner : r.id);

    if (mutatedOwner === 'bob' && scenario !== 'group') {
      const skippedEv: DemoEvent = {
        seq: ++seq,
        scenario,
        kind: 'skipped',
        txids: [txid],
        reason:
          scenario === 'index'
            ? "owner = 'bob' outside B-tree scan range (owner = 'ada')"
            : "owner = 'bob' excluded by RLS policy (app.user = 'ada')",
        actor: m.actor,
        at: Date.now(),
      };
      nextScenarios[scenario] = {
        ...prevS,
        skipped: prevS.skipped + 1,
        events: [skippedEv, ...prevS.events].slice(0, 30),
      };
    } else {
      const { events, nextSeq } = diffRows(prevS.data, nextData, keyOf, scenario, txid, m.actor, seq);
      seq = nextSeq;
      nextScenarios[scenario] = {
        data: nextData,
        runCount: prevS.runCount + (events.length > 0 || m.action === 'reset' ? 1 : 0),
        skipped: prevS.skipped,
        events: [...events.reverse(), ...prevS.events].slice(0, 30),
      };
    }
  }

  return {
    ...state,
    table: nextTable,
    nextId,
    nextTxid: state.nextTxid + 1,
    nextSeq: seq,
    scenarios: nextScenarios,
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
        scenarios: action.scenarios,
      };
    case 'server-event': {
      const prev = state.scenarios[action.scenario];
      const exists = prev.events.some((e) => e.seq === action.event.seq);
      return {
        ...state,
        mode: 'live',
        table: action.table,
        scenarios: {
          ...state.scenarios,
          [action.scenario]: {
            data: action.data,
            runCount: action.runCount,
            skipped: action.skipped,
            events: exists ? prev.events : [action.event, ...prev.events].slice(0, 30),
          },
        },
      };
    }
    case 'server-visitors':
      return { ...state, visitors: action.visitors };
    case 'local-mutate':
      return applyLocalMutation(state, action.mutation);
    case 'clear-events':
      return {
        ...state,
        scenarios: {
          ...state.scenarios,
          [action.scenario]: {
            ...state.scenarios[action.scenario],
            events: [],
          },
        },
      };
  }
}

function formatRowInline(row: Record<string, unknown>): string {
  const parts = Object.entries(row).map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  return `{ ${parts.join(', ')} }`;
}

export function HeroDemo() {
  const [scenario, setScenario] = useState<ScenarioId>('index');
  const [state, dispatch] = useReducer(reducer, undefined, makeInitialState);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const presetIndex = useRef(0);
  const bobIndex = useRef(0);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const actorId = useMemo(() => `v-${Math.random().toString(36).slice(2, 8)}`, []);
  const demoBase = (import.meta.env.VITE_DEMO_URL as string | undefined) ?? '/api/demo';

  useEffect(() => {
    let closed = false;
    let es: EventSource | null = null;

    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel('kyber-live-demo-v2');
      channelRef.current = bc;
      bc.onmessage = (msg) => {
        const data = msg.data as { kind?: string; mutation?: LocalMutation };
        if (data?.kind === 'mutate' && data.mutation) {
          dispatch({ type: 'local-mutate', mutation: data.mutation });
        }
      };
    }

    // Probe real shared Postgres + kyber backend; stays quietly in local multi-tab mode on static builds.
    void fetch(`${demoBase}/health`, { method: 'GET' })
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => {
        if (closed || !info?.ok) return;
        es = new EventSource(`${demoBase}/stream`);
        es.onmessage = (ev) => {
          const msg = JSON.parse(ev.data) as Record<string, unknown>;
          if (msg.type === 'snapshot') {
            dispatch({
              type: 'server-snapshot',
              visitors: Number(msg.visitors ?? 1),
              table: msg.table as TodoRow[],
              scenarios: msg.scenarios as Record<ScenarioId, ScenarioState>,
            });
          } else if (msg.type === 'event') {
            dispatch({
              type: 'server-event',
              scenario: msg.scenario as ScenarioId,
              event: msg.event as DemoEvent,
              data: msg.data as Record<string, unknown>[],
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
        // No live backend reachable; stay in local multi-tab mode without console noise.
      });

    return () => {
      closed = true;
      es?.close();
      channelRef.current?.close();
    };
  }, [demoBase]);

  async function mutate(mutation: MutationInput) {
    const full: LocalMutation = { ...mutation, actor: actorId };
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

  function handleAddAda(customTitle?: string) {
    const title = (customTitle ?? '').trim() || ADA_PRESETS[presetIndex.current++ % ADA_PRESETS.length]!;
    setDraft('');
    void mutate({ action: 'add', owner: 'ada', title });
  }

  function handleAddBob() {
    const title = BOB_PRESETS[bobIndex.current++ % BOB_PRESETS.length]!;
    void mutate({ action: 'add', owner: 'bob', title });
  }

  const active = state.scenarios[scenario];
  const meta = SCENARIO_META[scenario];
  const lastEvent = active.events[0];

  return (
    <div className="kd-shell" data-mode={state.mode}>
      {/* Top toolbar: scenario switch + live visitor status */}
      <div className="kd-top">
        <div className="kd-tabs" role="group" aria-label="Live query scenario">
          {(['index', 'group', 'rls'] as ScenarioId[]).map((id) => (
            <button
              key={id}
              type="button"
              className="kd-tab"
              aria-pressed={scenario === id}
              onClick={() => setScenario(id)}
            >
              {SCENARIO_META[id].label}
            </button>
          ))}
        </div>

        <div className="kd-status">
          <span className="kd-status-pill" data-live={state.mode === 'live' || undefined}>
            <span className="kd-dot" aria-hidden="true" />
            {state.mode === 'live'
              ? `Live Postgres · ${state.visitors} ${state.visitors === 1 ? 'visitor' : 'visitors'} watching`
              : 'Multi-tab sync · open a second tab to share events'}
          </span>
          <button
            type="button"
            className="kd-reset"
            disabled={busy}
            onClick={() => void mutate({ action: 'reset' })}
          >
            Reset
          </button>
        </div>
      </div>

      {/* Active SQL statement bar */}
      <div className="kd-sqlbar">
        <div className="kd-sqlbar-code">
          <span className="kd-sqlbar-tag">SQL</span>
          <code>{meta.sql}</code>
        </div>
        <span className="kd-sqlbar-meta">{meta.detail}</span>
      </div>

      {/* 3-pane wide workspace: Postgres table | live.data | Events (the star pane) */}
      <div className="kd-grid">
        {/* Pane 1: Postgres writes */}
        <section className="kd-pane" aria-label="Postgres table">
          <header className="kd-pane-head">
            <span className="kd-pane-title">Postgres</span>
            <span className="kd-pane-sub">table demo_todos</span>
          </header>

          <div className="kd-pane-body">
            <ul className="kd-rows">
              {state.table.map((row) => {
                const isAda = row.owner === 'ada';
                return (
                  <li key={row.id} className="kd-row" data-owner={row.owner}>
                    <label className="kd-check">
                      <input
                        type="checkbox"
                        checked={row.done}
                        disabled={busy}
                        onChange={() => void mutate({ action: 'toggle', id: row.id })}
                        aria-label={`Toggle ${row.title}`}
                      />
                      <span className={row.done ? 'kd-row-title is-done' : 'kd-row-title'}>{row.title}</span>
                    </label>
                    <span className="kd-owner" data-match={isAda || scenario === 'group' || undefined}>
                      {row.owner}
                    </span>
                    <button
                      type="button"
                      className="kd-del"
                      disabled={busy}
                      aria-label={`Delete ${row.title}`}
                      onClick={() => void mutate({ action: 'delete', id: row.id })}
                    >
                      ×
                    </button>
                  </li>
                );
              })}
            </ul>

            <form
              className="kd-add-form"
              onSubmit={(e) => {
                e.preventDefault();
                handleAddAda(draft);
              }}
            >
              <input
                type="text"
                className="kd-input"
                value={draft}
                maxLength={44}
                placeholder="New todo for ada…"
                aria-label="New todo for ada"
                onChange={(e) => setDraft(e.target.value)}
              />
              <button type="submit" className="kd-btn kd-btn-accent" disabled={busy}>
                Insert
              </button>
            </form>

            <div className="kd-quick">
              <button type="button" className="kd-btn" disabled={busy} onClick={() => handleAddAda()}>
                + Insert for ada
              </button>
              <button type="button" className="kd-btn kd-btn-skip" disabled={busy} onClick={handleAddBob}>
                + Insert for bob {scenario !== 'group' ? '(0 reruns)' : ''}
              </button>
            </div>
          </div>

          <footer className="kd-pane-foot">{meta.note}</footer>
        </section>

        {/* Pane 2: live.data current result */}
        <section className="kd-pane" aria-label="live.data current result">
          <header className="kd-pane-head">
            <span className="kd-pane-title">live.data</span>
            <span className="kd-pane-sub">{active.data.length} {active.data.length === 1 ? 'row' : 'rows'}</span>
          </header>

          <div className="kd-pane-body">
            {active.data.length === 0 ? (
              <div className="kd-empty">[] — empty result set</div>
            ) : (
              <ol className="kd-result">
                {active.data.map((row, idx) => {
                  const rowKey = String(scenario === 'group' ? row.owner : row.id);
                  const isFresh =
                    lastEvent &&
                    (lastEvent.kind === 'added' || lastEvent.kind === 'changed') &&
                    lastEvent.row &&
                    String(scenario === 'group' ? lastEvent.row.owner : lastEvent.row.id) === rowKey;
                  return (
                    <li key={rowKey} className="kd-result-row" data-fresh={isFresh || undefined}>
                      <span className="kd-idx">[{idx}]</span>
                      <code className="kd-result-json">{formatRowInline(row)}</code>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>

          <footer className="kd-pane-foot kd-metrics">
            <span>
              runCount <strong>{active.runCount}</strong>
            </span>
            <span>
              skipped <strong>{active.skipped}</strong>
            </span>
            <span>
              status <strong className="kd-live-word">&quot;live&quot;</strong>
            </span>
          </footer>
        </section>

        {/* Pane 3: Dedicated Events stream (the star pane) */}
        <section className="kd-pane kd-pane-events" aria-label="Events stream">
          <header className="kd-pane-head">
            <span className="kd-pane-title">Events</span>
            <span className="kd-pane-sub kd-pane-iter">for await (const event of live)</span>
            {active.events.length > 0 && (
              <button
                type="button"
                className="kd-clear"
                onClick={() => dispatch({ type: 'clear-events', scenario })}
              >
                Clear
              </button>
            )}
          </header>

          <div className="kd-pane-body kd-events-body">
            {active.events.length === 0 ? (
              <div className="kd-empty kd-events-empty">
                <p>No events yet.</p>
                <p>Toggle, insert, or delete a row in Postgres to watch typed <code>RowEvent</code> objects stream in.</p>
              </div>
            ) : (
              <ol className="kd-events">
                {active.events.map((ev) => {
                  const fromOther = ev.actor && ev.actor !== actorId;
                  return (
                    <li key={ev.seq} className="kd-ev" data-kind={ev.kind}>
                      <div className="kd-ev-head">
                        <span className="kd-ev-badge" data-kind={ev.kind}>
                          {ev.kind === 'skipped' ? '0 reruns' : ev.kind}
                        </span>
                        <span className="kd-ev-xid">txid {ev.txids[ev.txids.length - 1]}</span>
                        {ev.kind === 'added' && ev.newIndex !== undefined && (
                          <span className="kd-ev-pos">newIndex: {ev.newIndex}</span>
                        )}
                        {ev.kind === 'changed' && ev.oldIndex !== undefined && ev.newIndex !== undefined && (
                          <span className="kd-ev-pos">
                            {ev.oldIndex === ev.newIndex ? `index: ${ev.newIndex}` : `${ev.oldIndex} → ${ev.newIndex}`}
                          </span>
                        )}
                        {ev.kind === 'removed' && ev.oldIndex !== undefined && (
                          <span className="kd-ev-pos">oldIndex: {ev.oldIndex}</span>
                        )}
                        {fromOther && <span className="kd-ev-visitor">other visitor</span>}
                      </div>

                      {ev.kind === 'skipped' ? (
                        <div className="kd-ev-skip">{ev.reason}</div>
                      ) : (
                        <pre className="kd-ev-code">
                          {ev.kind === 'added' &&
                            `{\n  kind: "added",\n  newIndex: ${ev.newIndex},\n  row: ${formatRowInline(ev.row!)},\n  txids: ${JSON.stringify(ev.txids)}\n}`}
                          {ev.kind === 'changed' &&
                            `{\n  kind: "changed",\n  oldIndex: ${ev.oldIndex}, newIndex: ${ev.newIndex},\n  row: ${formatRowInline(ev.row!)},\n  previous: ${formatRowInline(ev.previous!)},\n  txids: ${JSON.stringify(ev.txids)}\n}`}
                          {ev.kind === 'removed' &&
                            `{\n  kind: "removed",\n  oldIndex: ${ev.oldIndex},\n  row: ${formatRowInline(ev.row!)},\n  txids: ${JSON.stringify(ev.txids)}\n}`}
                        </pre>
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
