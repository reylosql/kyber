use crate::feed::{ChangeFeedHandle, FeedMode};
use crate::state::{CoordinatorState, CoreInfo, QueryKey, WatchExecResult};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, Notify};
use tokio_postgres::{Client, NoTls};

enum PriorityJob {
    WatchExec {
        query_id: i64,
        key: QueryKey,
        reply: oneshot::Sender<Result<WatchExecResult, String>>,
    },
    Unregister {
        query_id: i64,
    },
    CoreInfo {
        reply: oneshot::Sender<Result<CoreInfo, String>>,
    },
    Rights {
        logins: Vec<String>,
        pairs: Vec<(String, String)>,
        reply: oneshot::Sender<Result<Refusals, String>>,
    },
}

/// What Postgres refuses of what clients hold through the proxy, each with its reason: the logins that may no longer
/// sign in, and the (caller, role) pairs where the caller may no longer start a live query as the role. Anything not
/// named here is allowed.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Refusals {
    pub logins: HashMap<String, String>,
    pub pairs: HashMap<(String, String), String>,
}

enum Work {
    Priority(PriorityJob),
    Rerun(i64),
}

struct QueueInner {
    priority: VecDeque<PriorityJob>,
    reruns: VecDeque<i64>,
    closed: bool,
}

struct WorkQueue {
    inner: Mutex<QueueInner>,
    notify: Notify,
}

impl WorkQueue {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(QueueInner {
                priority: VecDeque::new(),
                reruns: VecDeque::new(),
                closed: false,
            }),
            notify: Notify::new(),
        })
    }

    fn push_priority(&self, job: PriorityJob) {
        self.inner.lock().unwrap().priority.push_back(job);
        self.notify.notify_one();
    }

    fn push_rerun(&self, query_id: i64) {
        self.inner.lock().unwrap().reruns.push_back(query_id);
        self.notify.notify_one();
    }

    fn close(&self) {
        self.inner.lock().unwrap().closed = true;
        self.notify.notify_waiters();
    }

    async fn pop(&self) -> Option<Work> {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut g = self.inner.lock().unwrap();
                if let Some(job) = g.priority.pop_front() {
                    return Some(Work::Priority(job));
                }
                if let Some(qid) = g.reruns.pop_front() {
                    return Some(Work::Rerun(qid));
                }
                if g.closed {
                    return None;
                }
            }
            notified.await;
        }
    }
}

/// Ephemeral parallel executor pool of `N` ordinary Postgres connections.
/// Each worker executes `kyber.watch_exec`, `kyber.watch_unregister`, and `kyber.core_info`,
/// gracefully recycling its Postgres backend every `recycle_after` queries with zero client resyncs.
#[derive(Clone)]
pub struct ExecutorPool {
    queue: Arc<WorkQueue>,
    feed: ChangeFeedHandle,
    /// For tests whose Postgres nobody answers: every client may watch as every role.
    #[cfg(test)]
    pub(crate) trusting: bool,
}

impl ExecutorPool {
    pub fn start(
        pg_url: String,
        num_workers: usize,
        recycle_after: u64,
        state: Arc<CoordinatorState>,
        feed: ChangeFeedHandle,
        mut rerun_rx: mpsc::UnboundedReceiver<i64>,
    ) -> Self {
        let queue = WorkQueue::new();

        // Pump rerun_rx from CoordinatorState into the work-stealing queue.
        {
            let q = Arc::clone(&queue);
            tokio::spawn(async move {
                while let Some(qid) = rerun_rx.recv().await {
                    q.push_rerun(qid);
                }
                q.close();
            });
        }

        let workers = num_workers.max(1);
        for worker_id in 0..workers {
            let pg_url = pg_url.clone();
            let state = Arc::clone(&state);
            let q = Arc::clone(&queue);
            let feed = feed.clone();
            tokio::spawn(async move {
                worker_loop(worker_id, pg_url, recycle_after, state, feed, q).await;
            });
        }

        Self {
            queue,
            feed,
            #[cfg(test)]
            trusting: false,
        }
    }

    pub async fn watch_exec(
        &self,
        query_id: i64,
        key: QueryKey,
    ) -> Result<WatchExecResult, String> {
        let (tx, rx) = oneshot::channel();
        self.queue.push_priority(PriorityJob::WatchExec {
            query_id,
            key,
            reply: tx,
        });
        rx.await
            .map_err(|_| "executor worker dropped reply".to_string())?
    }

    pub fn unregister(&self, query_id: i64) {
        if self.feed.mode() == FeedMode::Logical {
            self.feed.drop_readset(query_id);
        }
        self.queue
            .push_priority(PriorityJob::Unregister { query_id });
    }

    pub async fn core_info(&self) -> Result<CoreInfo, String> {
        let (tx, rx) = oneshot::channel();
        self.queue.push_priority(PriorityJob::CoreInfo { reply: tx });
        rx.await
            .map_err(|_| "executor worker dropped reply".to_string())?
    }

    /// What Postgres refuses of these logins and (caller, role) pairs, in one query (`run_rights`): the one rule a
    /// subscription is held to as it starts (`may_watch`) and for as long as it lasts (`server::check_rights`).
    pub async fn rights(&self, logins: Vec<String>, pairs: Vec<(String, String)>) -> Result<Refusals, String> {
        #[cfg(test)]
        if self.trusting {
            return Ok(Refusals::default());
        }
        let (tx, rx) = oneshot::channel();
        self.queue.push_priority(PriorityJob::Rights {
            logins,
            pairs,
            reply: tx,
        });
        rx.await
            .map_err(|_| "executor worker dropped reply".to_string())?
    }

    /// Whether a client signed in as `login` may start a live query that runs as `role`, with `caller`'s rights: the
    /// login may still sign in, and `caller` holds what kyber.subscribe holds a session of it to, EXECUTE on
    /// kyber.subscribe and a role it could `SET ROLE` to. None where it may, else the refusal.
    pub async fn may_watch(&self, login: String, caller: String, role: String) -> Result<Option<String>, String> {
        let pair = (caller, role);
        let mut refusals = self.rights(vec![login.clone()], vec![pair.clone()]).await?;
        Ok(refusals.logins.remove(&login).or_else(|| refusals.pairs.remove(&pair)))
    }
}

async fn connect_pg(pg_url: &str) -> Result<Client, String> {
    let (client, connection) = tokio_postgres::connect(pg_url, NoTls)
        .await
        .map_err(|e| format!("postgres connect failed: {e}"))?;
    tokio::spawn(async move {
        if let Err(e) = connection.await {
            eprintln!("[kyber-proxy] executor pg connection closed: {e}");
        }
    });
    Ok(client)
}

enum ExecError {
    Pg(tokio_postgres::Error),
    Json(String),
}

async fn run_watch_exec(
    client: &Client,
    query_id: i64,
    key: &QueryKey,
) -> Result<WatchExecResult, ExecError> {
    // $5 is a role's exact name: quoted, so that regrole's input neither folds "Bob" to the role bob nor
    // reads a name as something else, and an unknown one is an error rather than NULL, which would run the
    // query as the proxy's own user.
    let row = client
        .query_one(
            "SELECT kyber.watch_exec($1::bigint, $2::text, $3::text[], $4::text[], quote_ident($5::text)::regrole)",
            &[
                &query_id,
                &key.sql,
                &key.params,
                &key.settings,
                &key.as_role,
            ],
        )
        .await
        .map_err(ExecError::Pg)?;
    let json_text: String = row.get(0);
    serde_json::from_str(&json_text)
        .map_err(|e| ExecError::Json(format!("invalid JSON from kyber.watch_exec: {e}")))
}

/// The function whose EXECUTE says who may start a live query (the extension's install script).
const SUBSCRIBE_FUNCTION: &str = "kyber.subscribe(bigint, text, text[], text[], regrole)";

/// Each login's standing (whether it exists, may log in, and its VALID UNTIL has not passed), and each pair's: whether
/// both roles exist, the caller may execute kyber.subscribe, and it could SET ROLE to the role (Postgres 16 takes a
/// membership with the SET option, any membership before).
const RIGHTS_SQL: &str = "\
SELECT 0, u.n, CASE WHEN r.oid IS NULL THEN 'gone' WHEN NOT r.rolcanlogin THEN 'nologin' \
  WHEN r.rolvaliduntil IS NOT NULL AND r.rolvaliduntil < pg_catalog.now() THEN 'expired' END \
FROM pg_catalog.unnest($1::text[]) WITH ORDINALITY AS u(name, n) LEFT JOIN pg_catalog.pg_roles r ON r.rolname = u.name \
UNION ALL \
SELECT 1, u.n, CASE WHEN c.oid IS NULL THEN 'caller gone' WHEN r.oid IS NULL THEN 'gone' \
  WHEN NOT pg_catalog.has_function_privilege(c.oid, $4::text, 'EXECUTE') THEN 'execute' \
  WHEN NOT pg_catalog.pg_has_role(c.oid, r.oid, CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 160000 THEN 'SET' ELSE 'MEMBER' END) THEN 'set' END \
FROM ROWS FROM (pg_catalog.unnest($2::text[]), pg_catalog.unnest($3::text[])) WITH ORDINALITY AS u(caller, role, n) \
  LEFT JOIN pg_catalog.pg_roles c ON c.rolname = u.caller LEFT JOIN pg_catalog.pg_roles r ON r.rolname = u.role";

async fn run_rights(client: &Client, logins: &[String], pairs: &[(String, String)]) -> Result<Refusals, ExecError> {
    let callers: Vec<&str> = pairs.iter().map(|(c, _)| c.as_str()).collect();
    let roles: Vec<&str> = pairs.iter().map(|(_, r)| r.as_str()).collect();
    let rows = client
        .query(RIGHTS_SQL, &[&logins, &callers, &roles, &SUBSCRIBE_FUNCTION])
        .await
        .map_err(ExecError::Pg)?;
    let mut refusals = Refusals::default();
    for row in rows {
        let (which, n, why): (i32, i64, Option<String>) = (row.get(0), row.get(1), row.get(2));
        let (Some(why), Ok(i)) = (why, usize::try_from(n - 1)) else { continue };
        if which == 0 {
            let Some(login) = logins.get(i) else { continue };
            let message = match why.as_str() {
                "gone" => format!("the role \"{login}\" this client signed in as no longer exists"),
                "nologin" => format!("role \"{login}\" is not permitted to log in"),
                _ => format!("role \"{login}\" may no longer sign in: its VALID UNTIL has passed"),
            };
            refusals.logins.insert(login.clone(), message);
        } else {
            let Some((caller, role)) = pairs.get(i) else { continue };
            let message = match why.as_str() {
                "caller gone" => format!("role \"{caller}\" does not exist"),
                "gone" => format!("role \"{role}\" does not exist"),
                "execute" => format!("permission denied to start a live query: \"{caller}\" may not execute {SUBSCRIBE_FUNCTION}"),
                _ => format!("permission denied to watch as role \"{role}\": \"{caller}\" cannot SET ROLE to it"),
            };
            refusals.pairs.insert((caller.clone(), role.clone()), message);
        }
    }
    Ok(refusals)
}

async fn run_core_info(client: &Client) -> Result<CoreInfo, ExecError> {
    let row = client
        .query_one(
            "SELECT kyber.core_info(), pg_postmaster_start_time()::text",
            &[],
        )
        .await
        .map_err(ExecError::Pg)?;
    let json_text: String = row.get(0);
    let boot_time: Option<String> = row.get(1);
    let mut info: CoreInfo = serde_json::from_str(&json_text)
        .map_err(|e| ExecError::Json(format!("invalid JSON from kyber.core_info: {e}")))?;
    info.boot_time = boot_time;
    Ok(info)
}

async fn ensure_connected<'a>(
    worker_id: usize,
    pg_url: &str,
    mode: FeedMode,
    instance: &str,
    conn: &'a mut Option<Client>,
    runs_on_conn: &mut u64,
) -> &'a Client {
    if conn.as_ref().map(|c| c.is_closed()).unwrap_or(true) {
        *conn = None;
        *runs_on_conn = 0;
        loop {
            match connect_pg(pg_url).await {
                Ok(c) => {
                    if mode == FeedMode::Logical {
                        // If running --mode logical against a Gear 2 patched server,
                        // force watch_exec into logical mode (best-effort; ignored if non-SU).
                        let _ = c.simple_query("SET kyber.core_mode = 'logical'").await;
                    } else if let Err(e) = register(&c, instance).await {
                        // The ring's WatchLocks are this proxy's sessions' alone, and a session must say it is one.
                        eprintln!("[kyber-proxy] worker {worker_id} {e}");
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        continue;
                    }
                    *conn = Some(c);
                    break;
                }
                Err(e) => {
                    eprintln!("[kyber-proxy] worker {worker_id} reconnect error: {e}");
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            }
        }
    }
    conn.as_ref().unwrap()
}

/// Registers a session as one of this proxy's (`kyber.watch_register`), whose WatchLocks no other proxy's touch.
pub(crate) async fn register(client: &Client, instance: &str) -> Result<(), String> {
    match client.query_one("SELECT kyber.watch_register($1::text)", &[&instance]).await {
        Ok(_) => Ok(()),
        Err(e) if e.code() == Some(&tokio_postgres::error::SqlState::UNDEFINED_FUNCTION) => Err(
            "kyber.watch_register() is missing: the kyber extension in this database is older than kyber-proxy, \
             which needs 0.3.0 or later (ALTER EXTENSION kyber UPDATE)"
                .to_string(),
        ),
        Err(e) => Err(format!("kyber.watch_register() failed: {}", format_pg_err(&e))),
    }
}

fn maybe_recycle(
    conn: &mut Option<Client>,
    runs_on_conn: &mut u64,
    recycle_after: u64,
    state: &CoordinatorState,
) {
    *runs_on_conn += 1;
    if recycle_after > 0 && *runs_on_conn >= recycle_after {
        // Drop this single Postgres backend connection; next job opens a fresh one.
        // Client connections and deduplicated query state are completely unaffected.
        *conn = None;
        *runs_on_conn = 0;
        state.stats.recycles.fetch_add(1, Ordering::Relaxed);
    }
}

fn format_exec_err(e: ExecError) -> String {
    match e {
        ExecError::Pg(pg) => format_pg_err(&pg),
        ExecError::Json(s) => s,
    }
}

async fn worker_loop(
    worker_id: usize,
    pg_url: String,
    recycle_after: u64,
    state: Arc<CoordinatorState>,
    feed: ChangeFeedHandle,
    queue: Arc<WorkQueue>,
) {
    let mut conn: Option<Client> = None;
    let mut runs_on_conn: u64 = 0;
    let mode = feed.mode();
    let instance = state.instance().to_string();

    while let Some(work) = queue.pop().await {
        match work {
            Work::Priority(PriorityJob::WatchExec {
                query_id,
                key,
                reply,
            }) => {
                let mut res = {
                    let client = ensure_connected(
                        worker_id,
                        &pg_url,
                        mode,
                        &instance,
                        &mut conn,
                        &mut runs_on_conn,
                    )
                    .await;
                    match run_watch_exec(client, query_id, &key).await {
                        Ok(r) => Ok(r),
                        Err(ExecError::Pg(_)) if client.is_closed() => {
                            conn = None;
                            runs_on_conn = 0;
                            let client = ensure_connected(
                                worker_id,
                                &pg_url,
                                mode,
                                &instance,
                                &mut conn,
                                &mut runs_on_conn,
                            )
                            .await;
                            run_watch_exec(client, query_id, &key)
                                .await
                                .map_err(format_exec_err)
                        }
                        Err(e) => Err(format_exec_err(e)),
                    }
                };
                maybe_recycle(&mut conn, &mut runs_on_conn, recycle_after, &state);

                // Gear 1: register observer.c readset on the dedicated logical feed session
                // BEFORE returning the initial snapshot so zero commits are missed!
                if let Ok(ref exec_res) = res {
                    if let Some(ref rs) = exec_res.readset {
                        if let Err(e) = feed.set_readset(query_id, rs.clone()).await {
                            res = Err(e);
                        }
                    }
                }

                let _ = reply.send(res);
            }
            Work::Priority(PriorityJob::Unregister { query_id }) => {
                if mode == FeedMode::Logical {
                    // Logical cleanup already dispatched via feed.drop_readset(query_id).
                    continue;
                }
                let client =
                    ensure_connected(worker_id, &pg_url, mode, &instance, &mut conn, &mut runs_on_conn).await;
                if let Err(e) = client
                    .execute("SELECT kyber.watch_unregister($1::bigint)", &[&query_id])
                    .await
                {
                    eprintln!(
                        "[kyber-proxy] worker {worker_id} watch_unregister({query_id}) failed: {}",
                        format_pg_err(&e)
                    );
                    if client.is_closed() {
                        conn = None;
                        runs_on_conn = 0;
                    }
                }
            }
            Work::Priority(PriorityJob::Rights { logins, pairs, reply }) => {
                let res = {
                    let client = ensure_connected(
                        worker_id,
                        &pg_url,
                        mode,
                        &instance,
                        &mut conn,
                        &mut runs_on_conn,
                    )
                    .await;
                    match run_rights(client, &logins, &pairs).await {
                        Ok(ok) => Ok(ok),
                        Err(ExecError::Pg(_)) if client.is_closed() => {
                            conn = None;
                            runs_on_conn = 0;
                            let client = ensure_connected(
                                worker_id,
                                &pg_url,
                                mode,
                                &instance,
                                &mut conn,
                                &mut runs_on_conn,
                            )
                            .await;
                            run_rights(client, &logins, &pairs)
                                .await
                                .map_err(format_exec_err)
                        }
                        Err(e) => Err(format_exec_err(e)),
                    }
                };
                let _ = reply.send(res);
            }
            Work::Priority(PriorityJob::CoreInfo { reply }) => {
                let res = {
                    let client = ensure_connected(
                        worker_id,
                        &pg_url,
                        mode,
                        &instance,
                        &mut conn,
                        &mut runs_on_conn,
                    )
                    .await;
                    match run_core_info(client).await {
                        Ok(info) => Ok(info),
                        Err(ExecError::Pg(_)) if client.is_closed() => {
                            conn = None;
                            runs_on_conn = 0;
                            let client = ensure_connected(
                                worker_id,
                                &pg_url,
                                mode,
                                &instance,
                                &mut conn,
                                &mut runs_on_conn,
                            )
                            .await;
                            run_core_info(client).await.map_err(format_exec_err)
                        }
                        Err(e) => Err(format_exec_err(e)),
                    }
                };
                let _ = reply.send(res);
            }
            Work::Rerun(query_id) => {
                let run_epoch = state.epoch();

                let Some(key) = state.get_query_key(query_id) else {
                    continue;
                };
                let mut res = {
                    let client = ensure_connected(
                        worker_id,
                        &pg_url,
                        mode,
                        &instance,
                        &mut conn,
                        &mut runs_on_conn,
                    )
                    .await;
                    match run_watch_exec(client, query_id, &key).await {
                        Ok(r) => Ok(r),
                        Err(ExecError::Pg(_)) if client.is_closed() => {
                            conn = None;
                            runs_on_conn = 0;
                            let client = ensure_connected(
                                worker_id,
                                &pg_url,
                                mode,
                                &instance,
                                &mut conn,
                                &mut runs_on_conn,
                            )
                            .await;
                            run_watch_exec(client, query_id, &key)
                                .await
                                .map_err(format_exec_err)
                        }
                        Err(e) => Err(format_exec_err(e)),
                    }
                };
                maybe_recycle(&mut conn, &mut runs_on_conn, recycle_after, &state);

                // Gear 1: refresh readset on the dedicated logical feed session BEFORE completing rerun.
                if let Ok(ref exec_res) = res {
                    if let Some(ref rs) = exec_res.readset {
                        if let Err(e) = feed.set_readset(query_id, rs.clone()).await {
                            res = Err(e);
                        }
                    }
                }

                state.complete_rerun_for_epoch(query_id, run_epoch, res);
            }
        }
    }
}

fn format_pg_err(e: &tokio_postgres::Error) -> String {
    if let Some(db) = e.as_db_error() {
        format!("{}: {}", db.code().code(), db.message())
    } else {
        e.to_string()
    }
}
