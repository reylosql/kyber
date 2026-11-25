import { Check, Plus, RotateCcw, X } from 'lucide-react';
import { useMemo, useReducer } from 'react';

type Owner = 'ada' | 'bob';

type Todo = {
  id: number;
  owner: Owner;
  title: string;
  done: boolean;
};

type ScenarioId = 'filter' | 'aggregate' | 'rls';

type LogEntry = {
  seq: number;
  kind: 'added' | 'changed' | 'removed' | 'skipped';
  badge: string;
  index?: string;
  detail: string;
  subscriber?: Owner;
};

type RlsStatus = {
  ada: 'matched' | 'skipped' | null;
  bob: 'matched' | 'skipped' | null;
};

type DemoState = {
  scenario: ScenarioId;
  todos: Todo[];
  nextId: number;
  adaCursor: number;
  bobCursor: number;
  renameCursor: number;
  xid: number;
  lsn: number;
  reruns: number;
  skipped: number;
  lastSql: string;
  lastOutcome: 'matched' | 'skipped' | null;
  rlsStatus: RlsStatus;
  flashes: Record<string, 'added' | 'changed'>;
  logs: LogEntry[];
  seq: number;
};

type DemoAction =
  | { type: 'reset'; scenario: ScenarioId }
  | { type: 'toggle'; id: number }
  | { type: 'delete'; id: number }
  | { type: 'insert'; owner: Owner }
  | { type: 'rename' };

const INITIAL_TODOS: Todo[] = [
  { id: 1, owner: 'ada', title: 'Write docs', done: false },
  { id: 2, owner: 'ada', title: 'Ship 0.1.0', done: false },
  { id: 3, owner: 'bob', title: 'Fix CI flake', done: false },
];

const ADA_TITLES = ['Add standby guide', 'Benchmark fan-out', 'Tag release', 'Check slot lag'];
const BOB_TITLES = ['Not for ada', 'Audit WAL size', 'Tune work_mem', 'Test failover'];
const RENAME_TITLES = ['Write the quickstart', 'Review delta path', 'Verify PG 19 slot', 'Write docs'];

const SCENARIOS: {
  id: ScenarioId;
  label: string;
  sql: string;
  readSet: string;
}[] = [
  {
    id: 'filter',
    label: 'Index filter',
    sql: "select id, title, done from todos where owner = 'ada' order by id",
    readSet: "idx_todos_owner ['ada']",
  },
  {
    id: 'aggregate',
    label: 'Join + count',
    sql: 'select u.name, count(t.id)::int as open from users u left join todos t on t.owner = u.id and not t.done group by u.id order by open desc, u.id',
    readSet: 'users (full), idx_todos_owner',
  },
  {
    id: 'rls',
    label: 'Per-user RLS',
    sql: 'select id, title, done from todos order by id  -- RLS: owner = current_user',
    readSet: "as('ada') + as('bob')",
  },
];

type AggRow = { id: Owner; name: string; open: number };

function computeAggregate(todos: Todo[]): AggRow[] {
  const counts: Record<Owner, number> = { ada: 0, bob: 0 };
  for (const t of todos) {
    if (!t.done) counts[t.owner] += 1;
  }
  const rows: AggRow[] = [
    { id: 'ada', name: 'Ada', open: counts.ada },
    { id: 'bob', name: 'Bob', open: counts.bob },
  ];
  rows.sort((a, b) => b.open - a.open || a.id.localeCompare(b.id));
  return rows;
}

function diffByKey<T>(
  prev: T[],
  next: T[],
  keyOf: (row: T) => string,
  equal: (a: T, b: T) => boolean,
  format: (row: T) => string,
  seqStart: number,
  subscriber?: Owner,
): { entries: LogEntry[]; flashes: Record<string, 'added' | 'changed'>; nextSeq: number } {
  const entries: LogEntry[] = [];
  const flashes: Record<string, 'added' | 'changed'> = {};
  let seq = seqStart;

  const prevMap = new Map(prev.map((row, idx) => [keyOf(row), { row, idx }]));
  const nextMap = new Map(next.map((row, idx) => [keyOf(row), { row, idx }]));

  for (const [k, { row, idx }] of prevMap) {
    if (!nextMap.has(k)) {
      entries.push({
        seq: seq++,
        kind: 'removed',
        badge: 'removed',
        index: `[${idx}]`,
        detail: format(row),
        subscriber,
      });
    }
  }

  for (const [k, { row, idx }] of nextMap) {
    const before = prevMap.get(k);
    if (!before) {
      entries.push({
        seq: seq++,
        kind: 'added',
        badge: 'added',
        index: `[${idx}]`,
        detail: format(row),
        subscriber,
      });
      flashes[subscriber ? `${subscriber}:${k}` : k] = 'added';
    } else if (!equal(before.row, row) || before.idx !== idx) {
      entries.push({
        seq: seq++,
        kind: 'changed',
        badge: 'changed',
        index: `${before.idx}→${idx}`,
        detail: format(row),
        subscriber,
      });
      flashes[subscriber ? `${subscriber}:${k}` : k] = 'changed';
    }
  }

  return { entries, flashes, nextSeq: seq };
}

function makeInitialState(scenario: ScenarioId, seqBase = 1): DemoState {
  return {
    scenario,
    todos: INITIAL_TODOS,
    nextId: 4,
    adaCursor: 0,
    bobCursor: 0,
    renameCursor: 0,
    xid: 841,
    lsn: 0x1c7ea40,
    reruns: scenario === 'rls' ? 2 : 1,
    skipped: 0,
    lastSql: 'Click a row or button to commit a write',
    lastOutcome: null,
    rlsStatus: { ada: null, bob: null },
    flashes: {},
    logs: [
      {
        seq: seqBase,
        kind: 'added',
        badge: 'initial',
        detail: scenario === 'rls' ? 'ada: 2 rows · bob: 1 row' : '2 rows delivered · watching WAL',
      },
    ],
    seq: seqBase + 1,
  };
}

function applyCommit(state: DemoState, sql: string, touchedOwners: Owner[], nextTodos: Todo[], extra?: Partial<DemoState>): DemoState {
  const nextXid = state.xid + 1;
  const nextLsn = state.lsn + 0x88;
  const base: DemoState = {
    ...state,
    ...extra,
    todos: nextTodos,
    xid: nextXid,
    lsn: nextLsn,
    lastSql: sql,
  };

  if (state.scenario === 'filter') {
    if (!touchedOwners.includes('ada')) {
      return {
        ...base,
        skipped: state.skipped + 1,
        lastOutcome: 'skipped',
        flashes: {},
        logs: [
          {
            seq: state.seq,
            kind: 'skipped' as const,
            badge: 'skipped',
            detail: `xid ${nextXid} touched owner='bob' · 0 reruns`,
          },
          ...state.logs,
        ].slice(0, 5),
        seq: state.seq + 1,
      };
    }

    const prevAda = state.todos.filter((t) => t.owner === 'ada');
    const nextAda = nextTodos.filter((t) => t.owner === 'ada');
    const { entries, flashes, nextSeq } = diffByKey(
      prevAda,
      nextAda,
      (r) => String(r.id),
      (a, b) => a.title === b.title && a.done === b.done,
      (r) => `{ id: ${r.id}, title: '${r.title}', done: ${r.done} }`,
      state.seq,
    );
    return {
      ...base,
      reruns: state.reruns + 1,
      lastOutcome: 'matched',
      flashes,
      logs: [...entries.reverse(), ...state.logs].slice(0, 5),
      seq: nextSeq,
    };
  }

  if (state.scenario === 'aggregate') {
    const prevAgg = computeAggregate(state.todos);
    const nextAgg = computeAggregate(nextTodos);
    const { entries, flashes, nextSeq } = diffByKey(
      prevAgg,
      nextAgg,
      (r) => r.id,
      (a, b) => a.open === b.open,
      (r) => `{ name: '${r.name}', open: ${r.open} }`,
      state.seq,
    );
    const nextLogs = entries.length
      ? [...entries.reverse(), ...state.logs].slice(0, 5)
      : [
          {
            seq: state.seq,
            kind: 'skipped' as const,
            badge: 'no diff',
            detail: `xid ${nextXid} reran · open counts unchanged`,
          },
          ...state.logs,
        ].slice(0, 5);
    return {
      ...base,
      reruns: state.reruns + 1,
      lastOutcome: 'matched',
      flashes,
      logs: nextLogs,
      seq: entries.length ? nextSeq : state.seq + 1,
    };
  }

  // Per-user RLS: two isolated watches (ada and bob)
  const adaHit = touchedOwners.includes('ada');
  const bobHit = touchedOwners.includes('bob');
  let cursor = state.seq;
  const newEntries: LogEntry[] = [];
  const newFlashes: Record<string, 'added' | 'changed'> = {};

  for (const who of ['ada', 'bob'] as const) {
    if (!(who === 'ada' ? adaHit : bobHit)) continue;
    const prevRows = state.todos.filter((t) => t.owner === who);
    const nextRows = nextTodos.filter((t) => t.owner === who);
    const { entries, flashes, nextSeq } = diffByKey(
      prevRows,
      nextRows,
      (r) => String(r.id),
      (a, b) => a.title === b.title && a.done === b.done,
      (r) => `{ id: ${r.id}, title: '${r.title}', done: ${r.done} }`,
      cursor,
      who,
    );
    cursor = nextSeq;
    newEntries.push(...entries);
    Object.assign(newFlashes, flashes);
  }

  return {
    ...base,
    reruns: state.reruns + (adaHit ? 1 : 0) + (bobHit ? 1 : 0),
    skipped: state.skipped + (adaHit ? 0 : 1) + (bobHit ? 0 : 1),
    lastOutcome: 'matched',
    rlsStatus: {
      ada: adaHit ? 'matched' : 'skipped',
      bob: bobHit ? 'matched' : 'skipped',
    },
    flashes: newFlashes,
    logs: [...newEntries.reverse(), ...state.logs].slice(0, 5),
    seq: cursor,
  };
}

function demoReducer(state: DemoState, action: DemoAction): DemoState {
  if (action.type === 'reset') {
    return makeInitialState(action.scenario, state.seq + 1);
  }
  if (action.type === 'toggle') {
    const todo = state.todos.find((t) => t.id === action.id);
    if (!todo) return state;
    const nextDone = !todo.done;
    const nextTodos = state.todos.map((t) => (t.id === todo.id ? { ...t, done: nextDone } : t));
    return applyCommit(state, `update todos set done = ${nextDone} where id = ${todo.id};`, [todo.owner], nextTodos);
  }
  if (action.type === 'delete') {
    const todo = state.todos.find((t) => t.id === action.id);
    if (!todo) return state;
    const nextTodos = state.todos.filter((t) => t.id !== todo.id);
    return applyCommit(state, `delete from todos where id = ${todo.id};`, [todo.owner], nextTodos);
  }
  if (action.type === 'insert') {
    const pool = action.owner === 'ada' ? ADA_TITLES : BOB_TITLES;
    const idx = action.owner === 'ada' ? state.adaCursor : state.bobCursor;
    const title = pool[idx % pool.length];
    const id = state.nextId;
    const nextTodos = [...state.todos, { id, owner: action.owner, title, done: false }];
    return applyCommit(
      state,
      `insert into todos values (${id}, '${action.owner}', '${title}', false);`,
      [action.owner],
      nextTodos,
      {
        nextId: id + 1,
        adaCursor: action.owner === 'ada' ? state.adaCursor + 1 : state.adaCursor,
        bobCursor: action.owner === 'bob' ? state.bobCursor + 1 : state.bobCursor,
      },
    );
  }
  const target = state.todos.find((t) => t.owner === 'ada') ?? state.todos[0];
  if (!target) return state;
  const title = RENAME_TITLES[state.renameCursor % RENAME_TITLES.length];
  const nextTodos = state.todos.map((t) => (t.id === target.id ? { ...t, title } : t));
  return applyCommit(state, `update todos set title = '${title}' where id = ${target.id};`, [target.owner], nextTodos, {
    renameCursor: state.renameCursor + 1,
  });
}

function formatLsn(offset: number): string {
  return `0/${offset.toString(16).toUpperCase()}`;
}

export function HeroDemo() {
  const [state, dispatch] = useReducer(demoReducer, undefined, () => makeInitialState('filter', 1));
  const activeScenario = SCENARIOS.find((s) => s.id === state.scenario)!;

  const adaRows = useMemo(() => state.todos.filter((t) => t.owner === 'ada'), [state.todos]);
  const bobRows = useMemo(() => state.todos.filter((t) => t.owner === 'bob'), [state.todos]);
  const aggRows = useMemo(() => computeAggregate(state.todos), [state.todos]);

  return (
    <div className="kdemo not-prose" aria-label="Interactive Kyber live query demo">
      <div className="kdemo-bar">
        <div className="kdemo-tabs" role="group" aria-label="Live query scenario">
          {SCENARIOS.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-pressed={state.scenario === s.id}
              className="kdemo-tab"
              onClick={() => dispatch({ type: 'reset', scenario: s.id })}
            >
              {s.label}
            </button>
          ))}
        </div>
        <div className="kdemo-telemetry">
          <span className="kdemo-stat" title="Last decoded WAL LSN">
            lsn <b>{formatLsn(state.lsn)}</b>
          </span>
          <span className="kdemo-stat" title="Total query reruns">
            reruns <b>{state.reruns}</b>
          </span>
          <span className="kdemo-stat" title="Commits skipped by read-set matching">
            skipped <b>{state.skipped}</b>
          </span>
          <button
            type="button"
            className="kdemo-reset"
            onClick={() => dispatch({ type: 'reset', scenario: state.scenario })}
            title="Reset demo state"
            aria-label="Reset demo state"
          >
            <RotateCcw size={12} strokeWidth={2} />
          </button>
        </div>
      </div>

      <div className="kdemo-query">
        <code className="kdemo-sql">{activeScenario.sql}</code>
        <span
          className="kdemo-readset"
          data-outcome={state.lastOutcome ?? 'idle'}
          title="Index ranges and tables recorded by the observer"
        >
          read set: {activeScenario.readSet}
        </span>
      </div>

      <div className="kdemo-grid">
        <section className="kdemo-pane" aria-label="Write to Postgres">
          <div className="kdemo-pane-head">
            <span className="kdemo-pane-title">Postgres</span>
            <span className="kdemo-pane-sub">todos table</span>
          </div>

          <div className="kdemo-rows">
            {state.todos.length === 0 ? (
              <div className="kdemo-empty">No rows in todos. Insert one below.</div>
            ) : (
              state.todos.map((todo) => (
                <div key={todo.id} className="kdemo-row">
                  <button
                    type="button"
                    className="kdemo-check"
                    data-checked={todo.done ? 'true' : 'false'}
                    onClick={() => dispatch({ type: 'toggle', id: todo.id })}
                    aria-label={`Toggle todo ${todo.id}`}
                    title={`UPDATE todos SET done = ${!todo.done} WHERE id = ${todo.id}`}
                  >
                    {todo.done ? <Check size={10} strokeWidth={3} /> : null}
                  </button>
                  <span className="kdemo-id">#{todo.id}</span>
                  <span className="kdemo-owner" data-owner={todo.owner}>
                    {todo.owner}
                  </span>
                  <span className="kdemo-title" data-done={todo.done ? 'true' : 'false'}>
                    {todo.title}
                  </span>
                  <button
                    type="button"
                    className="kdemo-del"
                    onClick={() => dispatch({ type: 'delete', id: todo.id })}
                    aria-label={`Delete todo ${todo.id}`}
                    title={`DELETE FROM todos WHERE id = ${todo.id}`}
                  >
                    <X size={12} strokeWidth={2} />
                  </button>
                </div>
              ))
            )}
          </div>

          <div className="kdemo-actions">
            <button type="button" className="kdemo-btn" onClick={() => dispatch({ type: 'insert', owner: 'ada' })}>
              <Plus size={11} strokeWidth={2.25} />
              <span>Insert for ada</span>
            </button>
            <button type="button" className="kdemo-btn" onClick={() => dispatch({ type: 'insert', owner: 'bob' })}>
              <Plus size={11} strokeWidth={2.25} />
              <span>Insert for bob</span>
            </button>
            <button
              type="button"
              className="kdemo-btn kdemo-btn-quiet"
              onClick={() => dispatch({ type: 'rename' })}
              disabled={state.todos.length === 0}
            >
              <span>Rename row</span>
            </button>
          </div>

          <div className="kdemo-commit" title={state.lastSql}>
            <span className="kdemo-prompt">psql&gt;</span>
            <code className="kdemo-commit-sql">{state.lastSql}</code>
          </div>
        </section>

        <section className="kdemo-pane kdemo-pane-live" aria-label="Live query output">
          <div className="kdemo-pane-head">
            <span className="kdemo-pane-title">kybersql</span>
            <span className="kdemo-pane-sub">
              {state.scenario === 'rls' ? '2 watches · isolated by RLS' : 'live.data'}
            </span>
          </div>

          <div className="kdemo-live-data">
            {state.scenario === 'filter' && (
              <div className="kdemo-result-list">
                {adaRows.length === 0 ? (
                  <div className="kdemo-empty">[]</div>
                ) : (
                  adaRows.map((row, idx) => (
                    <div
                      key={row.id}
                      className="kdemo-result-row"
                      data-flash={state.flashes[String(row.id)] ?? ''}
                    >
                      <span className="kdemo-idx">[{idx}]</span>
                      <span className="kdemo-id">#{row.id}</span>
                      <span className="kdemo-title" data-done={row.done ? 'true' : 'false'}>
                        {row.title}
                      </span>
                      <span className="kdemo-bool">{row.done ? 'done' : 'open'}</span>
                    </div>
                  ))
                )}
              </div>
            )}

            {state.scenario === 'aggregate' && (
              <div className="kdemo-result-list">
                {aggRows.map((row, idx) => (
                  <div
                    key={row.id}
                    className="kdemo-result-row"
                    data-flash={state.flashes[row.id] ?? ''}
                  >
                    <span className="kdemo-idx">[{idx}]</span>
                    <span className="kdemo-owner" data-owner={row.id}>
                      {row.name}
                    </span>
                    <span className="kdemo-title">open todos</span>
                    <span className="kdemo-count">{row.open}</span>
                  </div>
                ))}
              </div>
            )}

            {state.scenario === 'rls' && (
              <div className="kdemo-rls-stack">
                {(['ada', 'bob'] as const).map((who) => {
                  const rows = who === 'ada' ? adaRows : bobRows;
                  const st = state.rlsStatus[who];
                  return (
                    <div key={who} className="kdemo-rls-box">
                      <div className="kdemo-rls-head">
                        <code>sql.as({`{ role: '${who}' }`})</code>
                        {st ? (
                          <span className="kdemo-rls-badge" data-state={st}>
                            {st === 'matched' ? 'rerun' : 'skipped'}
                          </span>
                        ) : null}
                      </div>
                      <div className="kdemo-result-list">
                        {rows.length === 0 ? (
                          <div className="kdemo-empty">[]</div>
                        ) : (
                          rows.map((row, idx) => (
                            <div
                              key={row.id}
                              className="kdemo-result-row"
                              data-flash={state.flashes[`${who}:${row.id}`] ?? ''}
                            >
                              <span className="kdemo-idx">[{idx}]</span>
                              <span className="kdemo-id">#{row.id}</span>
                              <span className="kdemo-title" data-done={row.done ? 'true' : 'false'}>
                                {row.title}
                              </span>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="kdemo-events" aria-label="Event log">
            <div className="kdemo-events-head">events</div>
            <div className="kdemo-events-list">
              {state.logs.map((entry) => (
                <div key={entry.seq} className="kdemo-event" data-kind={entry.kind}>
                  <span className="kdemo-ev-badge" data-kind={entry.kind}>
                    {entry.subscriber ? `${entry.subscriber}:${entry.badge}` : entry.badge}
                  </span>
                  {entry.index ? <span className="kdemo-ev-idx">{entry.index}</span> : null}
                  <span className="kdemo-ev-detail">{entry.detail}</span>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>

      <div className="kdemo-foot">
        Simulated in-browser with the same read-set matching and row diffing as the Postgres extension.
      </div>
    </div>
  );
}
