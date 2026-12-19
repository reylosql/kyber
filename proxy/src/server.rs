use crate::auth::{Auth, SignInError};
use crate::feed::{ChangeFeedHandle, FeedMode};
use crate::pgwire::{
    handle_pg_client, PG_CANCEL_REQUEST_BYTES, PG_PROTOCOL_V3_BYTES, PG_SSL_REQUEST_BYTES,
};
use crate::pool::{ExecutorPool, Refusals};
use crate::protocol::{
    parse_client_frame, read_raw_frame, read_raw_frame_max, write_raw_frame, ClientFrame, ErrorReply, ProtocolError,
    ServerFrame, SubscribeReq, SyncedReply, WelcomeReply, MSG_ERROR,
};
use crate::state::{CoordinatorState, InitStatus, QueryKey, SubscribePlan, SubscribeSnapshot};
use bytes::BytesMut;
use std::collections::{BTreeSet, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Notify};

const CLIENT_OUTBOUND_CAPACITY: usize = 512;

/// Accept TCP clients, auto-detecting PostgreSQL Wire Protocol v3 (`SSLRequest` / `StartupMessage`)
/// vs Kyber's multiplexed binary push protocol. Every client signs in first, as a Postgres user whose
/// password Postgres checks, and its watches run as that user.
/// Binary push clients hold ZERO Postgres connections per client, scaling to 10,000+ concurrent clients.
pub async fn serve(
    listener: TcpListener,
    auth: Arc<Auth>,
    state: Arc<CoordinatorState>,
    pool: ExecutorPool,
    feed: ChangeFeedHandle,
) -> std::io::Result<()> {
    loop {
        // A failed accept is the connection's, or a passing shortage (EMFILE once clients hold every descriptor):
        // the proxy goes on serving the clients it has, rather than ending for all of them.
        let stream = match listener.accept().await {
            Ok((stream, _peer)) => stream,
            Err(e) => {
                eprintln!("[kyber-proxy] accept failed: {e}");
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let auth = Arc::clone(&auth);
        let state = Arc::clone(&state);
        let pool = pool.clone();
        let feed = feed.clone();
        tokio::spawn(async move {
            accept_and_dispatch(stream, auth, state, pool, feed).await;
        });
    }
}

/// How long a connection has to sign in, as Postgres's own authentication_timeout defaults to: one that has not is
/// closed, so that connections that never sign in cannot hold the proxy's sockets and descriptors.
const SIGN_IN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// The most a client may send before it has signed in: a HELLO, a startup message or a password.
pub(crate) const MAX_SIGN_IN_FRAME: usize = 64 * 1024;

/// When a connection's time to sign in is up: taken once, as it is accepted, and every step of its sign-in ends by it,
/// so that a client gains no time by taking the steps slowly.
#[derive(Clone, Copy)]
pub(crate) struct SignInBy(tokio::time::Instant);

impl SignInBy {
    fn accepted_now() -> Self {
        Self(tokio::time::Instant::now() + SIGN_IN_TIMEOUT)
    }

    /// `step`, or None once the time to sign in is up.
    pub(crate) async fn within<T>(self, step: impl std::future::Future<Output = T>) -> Option<T> {
        tokio::time::timeout_at(self.0, step).await.ok()
    }
}

async fn accept_and_dispatch(
    mut stream: TcpStream,
    auth: Arc<Auth>,
    state: Arc<CoordinatorState>,
    pool: ExecutorPool,
    feed: ChangeFeedHandle,
) {
    // Read the first 4 bytes (length header in both PG v3 and Kyber binary push).
    // Note: binary MSG_STATS is only 5 bytes total (len=1 + opcode 0x04), so we MUST
    // check `first_len < 8` before reading bytes 4..8 to never stall a 5-byte frame!
    let by = SignInBy::accepted_now();
    let mut len_be = [0u8; 4];
    if !matches!(by.within(stream.read_exact(&mut len_be)).await, Some(Ok(_))) {
        return;
    }
    let first_len = u32::from_be_bytes(len_be);

    if first_len < 8 {
        let mut initial = BytesMut::with_capacity(4096);
        initial.extend_from_slice(&len_be);
        handle_binary_client(stream, initial, by, auth, state, pool, feed).await;
        return;
    }

    let mut proto_be = [0u8; 4];
    if !matches!(by.within(stream.read_exact(&mut proto_be)).await, Some(Ok(_))) {
        return;
    }

    if first_len == 8 && proto_be == PG_SSL_REQUEST_BYTES {
        // Decline SSL cleanly and read the subsequent StartupMessage header.
        if stream.write_all(b"N").await.is_err() || stream.flush().await.is_err() {
            return;
        }
        let mut next_hdr = [0u8; 8];
        if !matches!(by.within(stream.read_exact(&mut next_hdr)).await, Some(Ok(_))) {
            return;
        }
        let next_len = u32::from_be_bytes([next_hdr[0], next_hdr[1], next_hdr[2], next_hdr[3]]);
        if next_hdr[4..8] == PG_PROTOCOL_V3_BYTES {
            handle_pg_client(stream, next_len, by, auth, state, pool).await;
        }
        return;
    }

    if proto_be == PG_PROTOCOL_V3_BYTES {
        handle_pg_client(stream, first_len, by, auth, state, pool).await;
        return;
    }

    if first_len == 16 && proto_be == PG_CANCEL_REQUEST_BYTES {
        // Ignore PG cancel request cleanly.
        return;
    }

    // Not PG wire v3 — pass all 8 buffered bytes into the binary push handler.
    let mut initial = BytesMut::with_capacity(4096);
    initial.extend_from_slice(&len_be);
    initial.extend_from_slice(&proto_be);
    handle_binary_client(stream, initial, by, auth, state, pool, feed).await;
}

pub(crate) struct ClientContext {
    tx: mpsc::Sender<ServerFrame>,
    subs: Mutex<HashSet<u64>>,
    closed: AtomicBool,
    disconnected: Notify,
    /// The Postgres user the client signed in as.
    user: String,
    /// Whose rights a subscription's check reads (`check_rights`). A binary client's are its login's, which names the
    /// role each watch runs as and must be able to SET ROLE to it, as a session of the login calling kyber.subscribe
    /// would. A Postgres-wire client's are its session's role's, which the session got to as Postgres allowed and
    /// watches as itself.
    rights_of_role: bool,
    /// Why the proxy ended the session, for its last word to the client.
    ended: Mutex<Option<String>>,
}

impl ClientContext {
    fn new(tx: mpsc::Sender<ServerFrame>, user: String) -> Arc<Self> {
        Self::with_rights(tx, user, false)
    }

    pub(crate) fn with_rights(tx: mpsc::Sender<ServerFrame>, user: String, rights_of_role: bool) -> Arc<Self> {
        Arc::new(Self {
            tx,
            subs: Mutex::new(HashSet::new()),
            closed: AtomicBool::new(false),
            disconnected: Notify::new(),
            user,
            rights_of_role,
            ended: Mutex::new(None),
        })
    }

    /// Who the check reads a subscription's rights as, for one that runs as `role`.
    fn caller<'a>(&'a self, role: &'a str) -> &'a str {
        if self.rights_of_role {
            role
        } else {
            &self.user
        }
    }

    /// Why the proxy ended the session, once it has.
    pub(crate) fn ended(&self) -> Option<String> {
        self.ended.lock().unwrap().clone()
    }

    pub(crate) fn register_sub(&self, sub_id: u64) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        let mut g = self.subs.lock().unwrap();
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        g.insert(sub_id);
        true
    }

    fn remove_sub(&self, sub_id: u64) -> bool {
        self.subs.lock().unwrap().remove(&sub_id)
    }

    pub(crate) async fn disconnected(&self) {
        // Subscribe before checking the flag so a disconnect cannot slip
        // between the check and the wait.
        let wake = self.disconnected.notified();
        if !self.closed.load(Ordering::Acquire) {
            wake.await;
        }
    }

    fn close_and_drain(&self) -> Vec<u64> {
        self.closed.store(true, Ordering::Release);
        self.disconnected.notify_waiters();
        let mut g = self.subs.lock().unwrap();
        g.drain().collect()
    }
}

/// A signed-in client's hold on the proxy: counted among its clients, and among those whose rights it checks
/// (`check_rights`), with its subscriptions, until its session ends, however it ends. Dropped as a session's task
/// ends, or unwinds from a panic, it releases them: a session that died holding a subscription would leave its query
/// rerunning, and its watch locks held, for nobody.
pub(crate) struct ClientHold {
    state: Arc<CoordinatorState>,
    pool: ExecutorPool,
    /// The client's subscriptions, which its context holds; weakly, since the context's sender keeps its writer open.
    ctx: std::sync::Weak<ClientContext>,
}

impl ClientHold {
    pub(crate) fn new(state: &Arc<CoordinatorState>, pool: &ExecutorPool, ctx: &Arc<ClientContext>) -> Self {
        state.stats.clients.fetch_add(1, Ordering::Relaxed);
        state.signed_in.lock().unwrap().push(Arc::downgrade(ctx));
        Self {
            state: Arc::clone(state),
            pool: pool.clone(),
            ctx: Arc::downgrade(ctx),
        }
    }

    /// Releases every subscription held: once, however often it is called.
    pub(crate) fn release(&mut self) {
        let ids: Vec<u64> = self.ctx.upgrade().map(|ctx| ctx.close_and_drain()).unwrap_or_default();
        for sub_id in ids {
            if let Some(qid) = self.state.unsubscribe(sub_id) {
                self.pool.unregister(qid);
            }
        }
    }
}

impl Drop for ClientHold {
    fn drop(&mut self) {
        self.release();
        self.state.stats.clients.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Answers a client that has not signed in with one error, and closes its connection.
async fn refuse_binary<W: tokio::io::AsyncWrite + Unpin>(writer: &mut W, message: &str) {
    let reply = ErrorReply {
        req_id: None,
        sub_id: None,
        message: message.to_string(),
    };
    let payload = serde_json::to_vec(&reply).expect("serializing ERROR cannot fail");
    let _ = write_raw_frame(writer, MSG_ERROR, &payload).await;
    let _ = writer.shutdown().await;
}

async fn handle_binary_client(
    stream: TcpStream,
    mut read_buf: BytesMut,
    by: SignInBy,
    auth: Arc<Auth>,
    state: Arc<CoordinatorState>,
    pool: ExecutorPool,
    feed: ChangeFeedHandle,
) {
    let (mut reader, mut writer) = stream.into_split();

    // The sign-in, before anything else is read or answered: Postgres checks the password, on a connection
    // as the client that is closed once it has.
    let first = by.within(read_raw_frame_max(&mut reader, &mut read_buf, MAX_SIGN_IN_FRAME)).await;
    let Some(first) = first else {
        refuse_binary(&mut writer, "kyber-proxy closes a connection that has not signed in within 60 seconds").await;
        return;
    };
    let user = match first {
        Ok(Some((msg_type, payload))) => match parse_client_frame(msg_type, &payload) {
            Ok(ClientFrame::Hello(hello)) => {
                match by.within(auth.sign_in(&hello.user, hello.password.as_deref())).await.unwrap_or_else(|| {
                    Err(SignInError::Refused { code: "57014".to_string(), message: "Postgres did not sign the client in within 60 seconds".to_string() })
                }) {
                    Ok(client) => {
                        drop(client);
                        hello.user
                    }
                    Err(SignInError::NeedsPassword) => {
                        let message = format!("Postgres asks for a password for \"{}\", and the HELLO gave none", hello.user);
                        refuse_binary(&mut writer, &message).await;
                        return;
                    }
                    Err(SignInError::Refused { message, .. }) => {
                        refuse_binary(&mut writer, &message).await;
                        return;
                    }
                }
            }
            Ok(_) => {
                refuse_binary(&mut writer, "kyber-proxy answers nothing before a HELLO that signs in as a Postgres user").await;
                return;
            }
            Err(e) => {
                refuse_binary(&mut writer, &e.to_string()).await;
                return;
            }
        },
        Err(e @ ProtocolError::FrameTooLarge(_)) => {
            refuse_binary(&mut writer, &format!("before it signs in, {e}")).await;
            return;
        }
        _ => return,
    };

    binary_session(reader, writer, read_buf, user, state, pool, feed).await;
}

/// A signed-in binary client's session, from its WELCOME.
async fn binary_session(
    mut reader: tokio::net::tcp::OwnedReadHalf,
    mut writer: tokio::net::tcp::OwnedWriteHalf,
    mut read_buf: BytesMut,
    user: String,
    state: Arc<CoordinatorState>,
    pool: ExecutorPool,
    feed: ChangeFeedHandle,
) {
    let (out_tx, mut out_rx) = mpsc::channel::<ServerFrame>(CLIENT_OUTBOUND_CAPACITY);
    let _ = out_tx.try_send(ServerFrame::Welcome(WelcomeReply { user: user.clone() }));
    let ctx = ClientContext::new(out_tx.clone(), user);
    let mut hold = ClientHold::new(&state, &pool, &ctx);

    // Dedicated writer task coalescing queued frames into a single BytesMut buffer per flush.
    let writer_handle = tokio::spawn(async move {
        let mut out_buf = BytesMut::with_capacity(4096);
        while let Some(frame) = out_rx.recv().await {
            out_buf.clear();
            frame.encode_into(&mut out_buf);
            // Drain any additional immediately-ready frames to batch writes.
            while out_buf.len() < 64 * 1024 {
                match out_rx.try_recv() {
                    Ok(next_frame) => next_frame.encode_into(&mut out_buf),
                    Err(_) => break,
                }
            }
            if writer.write_all(&out_buf).await.is_err() {
                break;
            }
        }
        let _ = writer.shutdown().await;
    });

    loop {
        // A client the rights check ended (`check_rights`) has been told why, and its connection closes.
        let read = tokio::select! {
            biased;
            _ = ctx.disconnected() => break,
            read = read_raw_frame(&mut reader, &mut read_buf) => read,
        };
        match read {
            Ok(Some((msg_type, payload))) => match parse_client_frame(msg_type, &payload) {
                Ok(frame) => {
                    dispatch_client_frame(frame, &ctx, &state, &pool, &feed);
                }
                Err(e) => {
                    let _ = out_tx.try_send(ServerFrame::Error(ErrorReply {
                        req_id: None,
                        sub_id: None,
                        message: e.to_string(),
                    }));
                }
            },
            Ok(None) => break,
            Err(_) => break,
        }
    }

    // Clean up every subscription owned by this client.
    hold.release();

    drop(out_tx);
    drop(ctx);
    let _ = writer_handle.await;
    drop(hold);
}

fn dispatch_client_frame(
    frame: ClientFrame,
    ctx: &Arc<ClientContext>,
    state: &Arc<CoordinatorState>,
    pool: &ExecutorPool,
    feed: &ChangeFeedHandle,
) {
    match frame {
        ClientFrame::Hello(_) => {
            let _ = ctx.tx.try_send(ServerFrame::Error(ErrorReply {
                req_id: None,
                sub_id: None,
                message: "this connection has already signed in".to_string(),
            }));
        }
        ClientFrame::Subscribe(req) => {
            let ctx = Arc::clone(ctx);
            let state = Arc::clone(state);
            let pool = pool.clone();
            tokio::spawn(async move {
                handle_subscribe(req, ctx, state, pool).await;
            });
        }
        ClientFrame::WatchSql(sql) => {
            let req = SubscribeReq {
                req_id: 0,
                sql,
                params: Vec::new(),
                settings: Vec::new(),
                as_role: None,
            };
            let ctx = Arc::clone(ctx);
            let state = Arc::clone(state);
            let pool = pool.clone();
            tokio::spawn(async move {
                handle_subscribe(req, ctx, state, pool).await;
            });
        }
        ClientFrame::Unsubscribe(req) => {
            if ctx.remove_sub(req.sub_id) {
                if let Some(qid) = state.unsubscribe(req.sub_id) {
                    pool.unregister(qid);
                }
            }
        }
        ClientFrame::Sync(req) => {
            let ctx = Arc::clone(ctx);
            let state = Arc::clone(state);
            let pool = pool.clone();
            let feed = feed.clone();
            tokio::spawn(async move {
                handle_sync(req.req_id, req.target_csn, ctx, state, pool, feed).await;
            });
        }
        ClientFrame::Stats => {
            let stats = state.snapshot_stats();
            let _ = ctx.tx.try_send(ServerFrame::Stats(stats));
        }
    }
}

/// Shared fleet-wide deduplicated subscribe helper used by both the binary push protocol
/// and PostgreSQL wire v3 `WATCH SELECT ...`.
pub(crate) async fn subscribe_canonical(
    key: QueryKey,
    client_tx: mpsc::Sender<ServerFrame>,
    state: &Arc<CoordinatorState>,
    pool: &ExecutorPool,
) -> Result<SubscribeSnapshot, String> {
    subscribe_with(key, client_tx, state, pool, None).await
}

async fn subscribe_with(
    key: QueryKey,
    client_tx: mpsc::Sender<ServerFrame>,
    state: &Arc<CoordinatorState>,
    pool: &ExecutorPool,
    binary: Option<(&ClientContext, u64)>,
) -> Result<SubscribeSnapshot, String> {
    loop {
        // PG wire writes the snapshot itself before reading notifications.
        // Binary has an independent writer: reserve outside the state lock,
        // then queue the snapshot inside it, before any rerun can send.
        let permit = match binary {
            Some((ctx, _)) => tokio::select! {
                slot = client_tx.reserve() => slot.ok(),
                _ = ctx.disconnected() => None,
            },
            None => None,
        };
        let publish = |s: &SubscribeSnapshot, slot: Option<mpsc::Permit<'_, ServerFrame>>| {
            if let (Some((ctx, req_id)), Some(slot)) = (binary, slot) {
                if ctx.register_sub(s.sub_id) {
                    slot.send(ServerFrame::Subscribed {
                        req_id,
                        sub_id: s.sub_id,
                        query_id: s.query_id as u64,
                        csn: s.csn,
                        locks: s.locks,
                        cols: s.cols.clone(),
                        rows: s.rows.clone(),
                    });
                }
            }
        };
        match state.begin_subscribe_with(key.clone(), client_tx.clone(), |s| publish(s, permit)) {
            SubscribePlan::Attached(snap) => return Ok(snap),
            SubscribePlan::RunInitial { query_id } => {
                let res = pool.watch_exec(query_id, key.clone()).await;
                // The first permit was released before watch_exec. If the
                // writer filled meanwhile, wake the other waiters now and
                // join them on the ready path once this client has room.
                let slot = binary.and_then(|_| client_tx.try_reserve().ok());
                let attach = binary.is_none() || slot.is_some() || client_tx.is_closed();
                let tx = attach.then(|| client_tx.clone());
                if let Some(snap) = state.finish_initial_subscribe_with(query_id, res, tx, |s| publish(s, slot))? {
                    return Ok(snap);
                }
            }
            SubscribePlan::WaitInit { mut rx, .. } => {
                loop {
                    let status = rx.borrow().clone();
                    match status {
                        InitStatus::Pending => {
                            if rx.changed().await.is_err() {
                                break;
                            }
                        }
                        InitStatus::Ready => break,
                        InitStatus::Failed(err) => return Err(err),
                    }
                }
                // Reacquire capacity and attach to the current state, or start
                // over if the last subscriber left in the meantime.
            }
        }
    }
}

async fn handle_subscribe(
    req: SubscribeReq,
    ctx: Arc<ClientContext>,
    state: Arc<CoordinatorState>,
    pool: ExecutorPool,
) {
    // A watch runs as the user that signed in, or as a role that user could SET ROLE to, and only for a user that
    // may start live queries at all: what kyber.subscribe holds a session of that user to.
    let as_role = req
        .as_role
        .clone()
        .filter(|r| !r.is_empty())
        .unwrap_or_else(|| ctx.user.clone());
    let refusal = match pool.may_watch(ctx.user.clone(), ctx.caller(&as_role).to_string(), as_role.clone()).await {
        Ok(refusal) => refusal,
        Err(message) => Some(message),
    };
    if let Some(message) = refusal {
        let _ = ctx
            .tx
            .send(ServerFrame::Error(ErrorReply {
                req_id: Some(req.req_id),
                sub_id: None,
                message,
            }))
            .await;
        return;
    }
    subscribe_as(req, as_role, ctx, state, pool).await;
}

/// A subscription the client may make, as `as_role`.
async fn subscribe_as(
    req: SubscribeReq,
    as_role: String,
    ctx: Arc<ClientContext>,
    state: Arc<CoordinatorState>,
    pool: ExecutorPool,
) {
    let key = QueryKey {
        sql: req.sql,
        params: req.params,
        settings: req.settings,
        as_role: Some(as_role),
    };

    let snap = subscribe_with(key, ctx.tx.clone(), &state, &pool, Some((&ctx, req.req_id))).await;
    match snap {
        Ok(s) => {
            if ctx.closed.load(Ordering::Acquire) || ctx.tx.is_closed() {
                if let Some(qid) = state.unsubscribe(s.sub_id) {
                    pool.unregister(qid);
                }
            }
        }
        Err(message) => {
            let _ = ctx
                .tx
                .send(ServerFrame::Error(ErrorReply {
                    req_id: Some(req.req_id),
                    sub_id: None,
                    message,
                }))
                .await;
        }
    }
}

async fn handle_sync(
    req_id: u64,
    target_csn: Option<u64>,
    ctx: Arc<ClientContext>,
    state: Arc<CoordinatorState>,
    pool: ExecutorPool,
    feed: ChangeFeedHandle,
) {
    let (target_epoch, target_csn) = match target_csn {
        Some(c) => (state.epoch(), c),
        None => match feed.mode() {
            FeedMode::Logical => match feed.flush_sync().await {
                Ok(csn) => (state.epoch(), csn),
                Err(message) => {
                    let _ = ctx
                        .tx
                        .send(ServerFrame::Error(ErrorReply {
                            req_id: Some(req_id),
                            sub_id: None,
                            message,
                        }))
                        .await;
                    return;
                }
            },
            FeedMode::Ring => match pool.core_info().await {
                Ok(info) => state.sync_target_for_core_info(&info),
                Err(message) => {
                    let _ = ctx
                        .tx
                        .send(ServerFrame::Error(ErrorReply {
                            req_id: Some(req_id),
                            sub_id: None,
                            message,
                        }))
                        .await;
                    return;
                }
            },
        },
    };

    let mut rx = state.processed_csn_receiver();
    let reached = loop {
        let (cur_epoch, cur_csn, cur_clean) = *rx.borrow();
        if cur_epoch > target_epoch
            || (cur_epoch == target_epoch
                && cur_csn >= target_csn
                && (target_csn > 0 || cur_clean))
        {
            break cur_csn;
        }
        // A future target may never be reached after the client leaves.
        tokio::select! {
            _ = ctx.disconnected() => return,
            changed = rx.changed() => if changed.is_err() {
                break rx.borrow().1;
            },
        }
    };

    let _ = ctx
        .tx
        .send(ServerFrame::Synced(SyncedReply {
            req_id,
            csn: reached,
        }))
        .await;
}

/// How often the proxy checks again that every signed-in client may still have what it holds.
const RIGHTS_CHECK_EVERY: std::time::Duration = std::time::Duration::from_secs(1);

/// Checks every signed-in client's rights again, each `RIGHTS_CHECK_EVERY`, for as long as the proxy runs. Postgres ends no session
/// when a role loses a membership, EXECUTE on kyber.subscribe or its login, but its next statement is refused, and
/// kyber's worker ends a live query whose subscriber lost the right to it on its next pass. A client of the proxy has
/// no statement to refuse and no backend of its own an administrator could end, so the proxy ends what it may no
/// longer have: a subscription, with the reason, or the whole client, where its login may no longer sign in.
pub fn spawn_rights_check(state: Arc<CoordinatorState>, pool: ExecutorPool) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(RIGHTS_CHECK_EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            check_rights(&state, &pool).await;
        }
    })
}

/// A signed-in client and what it holds: each subscription with the role it runs as.
pub(crate) struct Holding {
    ctx: Arc<ClientContext>,
    subs: Vec<(u64, String)>,
}

fn holdings(state: &CoordinatorState) -> Vec<Holding> {
    let clients: Vec<Arc<ClientContext>> = {
        let mut g = state.signed_in.lock().unwrap();
        g.retain(|c| c.upgrade().is_some_and(|c| !c.closed.load(Ordering::Acquire)));
        g.iter().filter_map(std::sync::Weak::upgrade).collect()
    };
    clients
        .into_iter()
        .map(|ctx| {
            let ids: Vec<u64> = ctx.subs.lock().unwrap().iter().copied().collect();
            let roles = state.sub_roles(&ids);
            // A subscription the state no longer holds has nothing left to take.
            let subs = ids.into_iter().zip(roles).filter_map(|(id, role)| Some((id, role?))).collect();
            Holding { ctx, subs }
        })
        .collect()
}

/// One check of every signed-in client, in one query for all their distinct logins and (caller, role) pairs, against
/// the rule a subscription is held to as it starts (`ExecutorPool::may_watch`).
pub(crate) async fn check_rights(state: &Arc<CoordinatorState>, pool: &ExecutorPool) {
    let held = holdings(state);
    if held.is_empty() {
        return;
    }
    let logins: BTreeSet<String> = held.iter().map(|h| h.ctx.user.clone()).collect();
    let pairs: BTreeSet<(String, String)> = held
        .iter()
        .flat_map(|h| h.subs.iter().map(move |(_, role)| (h.ctx.caller(role).to_string(), role.clone())))
        .collect();
    match pool.rights(logins.into_iter().collect(), pairs.into_iter().collect()).await {
        Ok(refusals) => apply_refusals(state, pool, &held, &refusals),
        // A check that could not be made takes nothing away: the next one asks again, and a run that cannot reach
        // Postgres fails by itself.
        Err(message) => eprintln!("[kyber-proxy] checking clients' rights failed: {message}"),
    }
}

pub(crate) fn apply_refusals(state: &Arc<CoordinatorState>, pool: &ExecutorPool, held: &[Holding], refusals: &Refusals) {
    for h in held {
        if let Some(why) = refusals.logins.get(&h.ctx.user) {
            end_client(state, pool, &h.ctx, why);
            continue;
        }
        for (sub_id, role) in &h.subs {
            if let Some(why) = refusals.pairs.get(&(h.ctx.caller(role).to_string(), role.clone())) {
                // A subscription the client let go meanwhile is not its to hear of.
                if h.ctx.remove_sub(*sub_id) {
                    revoke_sub(state, pool, &h.ctx.tx, *sub_id, why);
                }
            }
        }
    }
}

/// A subscription its client may no longer have: no delta reaches it after this, and the client hears why.
fn revoke_sub(state: &CoordinatorState, pool: &ExecutorPool, tx: &mpsc::Sender<ServerFrame>, sub_id: u64, why: &str) {
    if let Some(qid) = state.unsubscribe(sub_id) {
        pool.unregister(qid);
    }
    queue_frame(tx, ServerFrame::Error(ErrorReply { req_id: None, sub_id: Some(sub_id), message: why.to_string() }));
}

/// A client whose login may no longer sign in: each subscription hears why, then the client, and its session ends.
fn end_client(state: &CoordinatorState, pool: &ExecutorPool, ctx: &ClientContext, why: &str) {
    *ctx.ended.lock().unwrap() = Some(why.to_string());
    for sub_id in ctx.close_and_drain() {
        revoke_sub(state, pool, &ctx.tx, sub_id, why);
    }
    queue_frame(&ctx.tx, ServerFrame::Error(ErrorReply { req_id: None, sub_id: None, message: why.to_string() }));
}

/// Queues a frame for a client without waiting: one whose queue is full takes it once it has room.
fn queue_frame(tx: &mpsc::Sender<ServerFrame>, frame: ServerFrame) {
    if let Err(tokio::sync::mpsc::error::TrySendError::Full(frame)) = tx.try_send(frame) {
        let tx = tx.clone();
        tokio::spawn(async move {
            let _ = tx.send(frame).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pgwire::{pg_session, read_pg_message, PgLogin};
    use crate::protocol::{
        read_raw_frame, write_raw_frame, StatsReply, MSG_ERROR, MSG_HELLO, MSG_STATS,
        MSG_STATS_REPLY, MSG_SYNC, MSG_SYNCED, MSG_WELCOME,
    };
    use crate::state::WatchExecResult;
    use bytes::BufMut;

    const UNREACHABLE: &str = "postgres://postgres@127.0.0.1:1/postgres";

    fn start_pool(state: &Arc<CoordinatorState>, rerun_rx: mpsc::UnboundedReceiver<i64>) -> ExecutorPool {
        // No PG jobs will be issued in these tests, so lazy workers never dial PG: the gate a client passes to watch
        // is answered here, not by Postgres.
        let mut pool = ExecutorPool::start(
            UNREACHABLE.to_string(),
            1,
            5000,
            Arc::clone(state),
            ChangeFeedHandle::new_ring(),
            rerun_rx,
        );
        pool.trusting = true;
        pool
    }

    async fn serve_unreachable() -> (std::net::SocketAddr, tokio::task::JoinHandle<std::io::Result<()>>) {
        let (rerun_tx, rerun_rx) = mpsc::unbounded_channel();
        let state = CoordinatorState::new(rerun_tx);
        let pool = start_pool(&state, rerun_rx);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(serve(
            listener,
            Arc::new(Auth::unreachable()),
            state,
            pool,
            ChangeFeedHandle::new_ring(),
        ));
        (addr, task)
    }

    async fn expect_refusal(client: &mut TcpStream) -> String {
        let mut read_buf = BytesMut::new();
        let (op, payload) = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            read_raw_frame(client, &mut read_buf),
        )
        .await
        .expect("timeout reading the refusal")
        .unwrap()
        .unwrap();
        assert_eq!(op, MSG_ERROR);
        let reply: ErrorReply = serde_json::from_slice(&payload).unwrap();
        let eof = read_raw_frame(client, &mut read_buf).await.unwrap();
        assert!(eof.is_none(), "the connection closes after a refusal");
        reply.message
    }

    #[tokio::test]
    async fn a_binary_client_is_answered_nothing_before_it_signs_in() {
        let (addr, server_task) = serve_unreachable().await;

        // STATS is a 5-byte frame: protocol auto-detection must not stall on it.
        let mut client = TcpStream::connect(addr).await.unwrap();
        write_raw_frame(&mut client, MSG_STATS, &[]).await.unwrap();
        assert!(expect_refusal(&mut client).await.contains("HELLO"));

        // A HELLO Postgres cannot check signs nobody in.
        let mut client = TcpStream::connect(addr).await.unwrap();
        write_raw_frame(&mut client, MSG_HELLO, br#"{"user":"postgres","password":"x"}"#)
            .await
            .unwrap();
        assert!(expect_refusal(&mut client).await.contains("could not sign in"));

        // Nothing larger than a sign-in needs is read before one: a frame that says it is larger is refused unread.
        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(&((MAX_SIGN_IN_FRAME + 2) as u32).to_be_bytes()).await.unwrap();
        client.write_all(&[MSG_HELLO, b'{', b'"', b'u']).await.unwrap();
        assert!(expect_refusal(&mut client).await.contains("before it signs in"));

        server_task.abort();
    }

    /// On a clock that moves on by itself whenever every task waits.
    #[tokio::test(start_paused = true)]
    async fn a_sign_in_has_one_deadline_however_slowly_its_client_takes_the_steps() {
        let (addr, server_task) = serve_unreachable().await;
        let startup = [&64u32.to_be_bytes()[..], &PG_PROTOCOL_V3_BYTES].concat();
        let cases = [
            // An SSLRequest in two halves, a startup message's header, and some of its body.
            (vec![8u32.to_be_bytes().to_vec(), PG_SSL_REQUEST_BYTES.to_vec(), startup, b"user\0".to_vec()], ""),
            // A HELLO's length, its first bytes, and some of the rest.
            (vec![64u32.to_be_bytes().to_vec(), vec![MSG_HELLO, b'{', b'"', b'u'], b"ser".to_vec()], "within 60 seconds"),
        ];
        for (steps, answer) in cases {
            let accepted = tokio::time::Instant::now();
            let (mut reader, mut writer) = TcpStream::connect(addr).await.unwrap().into_split();
            let sending = tokio::spawn(async move {
                for step in steps {
                    tokio::time::sleep(std::time::Duration::from_secs(25)).await;
                    let _ = writer.write_all(&step).await;
                }
                std::future::pending::<()>().await;
            });
            let mut said = Vec::new();
            let _ = reader.read_to_end(&mut said).await;
            let took = accepted.elapsed().as_secs();
            assert!((60..75).contains(&took), "closed after {took} s");
            assert!(String::from_utf8_lossy(&said).contains(answer));
            sending.abort();
        }
        server_task.abort();
    }

    #[tokio::test]
    async fn a_pg_client_postgres_cannot_check_is_refused_at_startup() {
        let (addr, server_task) = serve_unreachable().await;
        let mut pg = TcpStream::connect(addr).await.unwrap();
        let mut buf = BytesMut::new();

        // SSLRequest -> 'N'
        let mut ssl_req = BytesMut::new();
        ssl_req.put_u32(8);
        ssl_req.put_slice(&PG_SSL_REQUEST_BYTES);
        pg.write_all(&ssl_req).await.unwrap();
        let mut ssl_reply = [0u8; 1];
        pg.read_exact(&mut ssl_reply).await.unwrap();
        assert_eq!(ssl_reply, [b'N']);

        let params = b"user\0postgres\0database\0postgres\0\0";
        let mut startup = BytesMut::new();
        startup.put_u32((8 + params.len()) as u32);
        startup.put_slice(&PG_PROTOCOL_V3_BYTES);
        startup.put_slice(params);
        pg.write_all(&startup).await.unwrap();
        let (t, body) = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            read_pg_message(&mut pg, &mut buf),
        )
        .await
        .expect("timeout during PG startup")
        .unwrap()
        .unwrap();
        assert_eq!(t, b'E');
        assert!(String::from_utf8_lossy(&body).contains("FATAL"));
        assert!(read_pg_message(&mut pg, &mut buf).await.unwrap().is_none());

        // A database other than the proxy's is refused before Postgres is asked.
        let mut pg = TcpStream::connect(addr).await.unwrap();
        let params = b"user\0postgres\0database\0other\0\0";
        let mut startup = BytesMut::new();
        startup.put_u32((8 + params.len()) as u32);
        startup.put_slice(&PG_PROTOCOL_V3_BYTES);
        startup.put_slice(params);
        pg.write_all(&startup).await.unwrap();
        let (t, body) = read_pg_message(&mut pg, &mut buf).await.unwrap().unwrap();
        assert_eq!(t, b'E');
        assert!(String::from_utf8_lossy(&body).contains("3D000"));

        server_task.abort();
    }

    /// A connected pair of sockets: the proxy's end, and the client's.
    async fn socket_pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let client = TcpStream::connect(addr).await.unwrap();
        let (server, _) = listener.accept().await.unwrap();
        (server, client)
    }

    #[tokio::test]
    async fn binary_snapshot_precedes_a_concurrent_rerun() {
        use std::future::Future;

        let (rerun_tx, rerun_rx) = mpsc::unbounded_channel();
        let state = CoordinatorState::new(rerun_tx);
        let pool = start_pool(&state, rerun_rx);
        let key = QueryKey {
            sql: "SELECT id FROM items".into(),
            params: vec![],
            settings: vec![],
            as_role: Some("postgres".into()),
        };
        let result = |csn: u64| WatchExecResult {
            csn,
            cols: vec![("id".into(), 23)],
            rows: vec![vec![Some(csn.to_string())]],
            ..Default::default()
        };
        let (seed, _rx) = mpsc::channel(4);
        let SubscribePlan::RunInitial { query_id } = state.begin_subscribe(key.clone(), seed.clone()) else {
            panic!("expected a new query");
        };
        state.finish_initial_subscribe(query_id, Ok(result(1)), seed).unwrap();
        let (tx, mut rx) = mpsc::channel(2);
        let ctx = ClientContext::new(tx, "postgres".into());
        let req = SubscribeReq {
            req_id: 7,
            sql: key.sql,
            params: vec![],
            settings: vec![],
            as_role: None,
        };
        let mut subscribe = std::pin::pin!(subscribe_as(req.clone(), "postgres".into(), ctx.clone(), state.clone(), pool.clone()));
        // Force the queue's async send to yield despite having room. A rerun
        // uses try_send, so it can make progress in this gap.
        while tokio::task::coop::has_budget_remaining() {
            tokio::task::coop::consume_budget().await;
        }
        std::future::poll_fn(|cx| {
            assert!(subscribe.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        state.complete_rerun(query_id, Ok(result(2)));
        subscribe.await;
        let ServerFrame::Subscribed { req_id: 7, sub_id, csn, .. } = rx.try_recv().unwrap() else {
            panic!("rerun overtook SUBSCRIBED");
        };
        assert_eq!(ctx.close_and_drain(), [sub_id]);
        assert_eq!(csn, 2);
        state.unsubscribe(sub_id);

        // While the queue is full, reruns neither block nor get ahead of
        // the snapshot. A client that leaves during the wait owns nothing.
        for disconnect in [false, true] {
            let (tx, mut rx) = mpsc::channel(1);
            tx.try_send(ServerFrame::Stats(state.snapshot_stats())).unwrap();
            let ctx = ClientContext::new(tx, "postgres".into());
            let mut pending = std::pin::pin!(subscribe_as(req.clone(), "postgres".into(), ctx.clone(), state.clone(), pool.clone()));
            std::future::poll_fn(|cx| {
                assert!(pending.as_mut().poll(cx).is_pending());
                std::task::Poll::Ready(())
            })
            .await;
            assert_eq!(state.snapshot_stats().subscriptions, 1);
            if disconnect {
                assert!(ctx.close_and_drain().is_empty());
                std::future::poll_fn(|cx| {
                    assert!(pending.as_mut().poll(cx).is_ready(), "still waiting for the writer");
                    std::task::Poll::Ready(())
                })
                .await;
                assert_eq!(state.snapshot_stats().subscriptions, 1);
                assert!(matches!(rx.try_recv(), Ok(ServerFrame::Stats(_))));
                assert!(rx.try_recv().is_err());
            } else {
                state.complete_rerun(query_id, Ok(result(3)));
                rx.try_recv().unwrap();
                pending.await;
                assert!(matches!(rx.try_recv(), Ok(ServerFrame::Subscribed { csn: 3, .. })));
                state.complete_rerun(query_id, Ok(result(4)));
                assert!(matches!(rx.try_recv(), Ok(ServerFrame::Delta { .. })));
                for id in ctx.close_and_drain() {
                    state.unsubscribe(id);
                }
            }
        }
    }

    /// A session that ends any way, a panic included, releases what it held: its subscriptions and its place among the
    /// proxy's clients.
    #[tokio::test]
    async fn a_session_that_panics_releases_its_subscriptions() {
        let (rerun_tx, rerun_rx) = mpsc::unbounded_channel();
        let state = CoordinatorState::new(rerun_tx);
        let pool = start_pool(&state, rerun_rx);
        let key = QueryKey { sql: "SELECT 1".into(), params: vec![], settings: vec![], as_role: Some("postgres".into()) };
        let (tx, _rx) = mpsc::channel(4);
        let SubscribePlan::RunInitial { query_id } = state.begin_subscribe(key, tx.clone()) else { panic!("expected a new query") };
        let snap = state.finish_initial_subscribe(query_id, Ok(WatchExecResult::default()), tx.clone()).unwrap();
        let ctx = ClientContext::new(tx, "postgres".into());
        assert!(ctx.register_sub(snap.sub_id));
        let (s2, p2, c2) = (Arc::clone(&state), pool.clone(), Arc::clone(&ctx));
        let session = tokio::spawn(async move {
            let _hold = ClientHold::new(&s2, &p2, &c2);
            panic!("a session's handler panicked");
        });
        assert!(session.await.unwrap_err().is_panic());
        let stats = state.snapshot_stats();
        assert_eq!((stats.subscriptions, stats.queries, stats.clients), (0, 0, 0));
    }

    /// A subscription of `ctx`'s to a new query that runs as `role`.
    fn hold_as(state: &Arc<CoordinatorState>, ctx: &Arc<ClientContext>, sql: &str, role: &str) -> u64 {
        let key = QueryKey { sql: sql.into(), params: vec![], settings: vec![], as_role: Some(role.into()) };
        let SubscribePlan::RunInitial { query_id } = state.begin_subscribe(key, ctx.tx.clone()) else { panic!("expected a new query") };
        let snap = state.finish_initial_subscribe(query_id, Ok(WatchExecResult::default()), ctx.tx.clone()).unwrap();
        assert!(ctx.register_sub(snap.sub_id));
        snap.sub_id
    }

    /// What the check took from each client: the subscriptions Postgres refused, each told why, and the whole client
    /// whose login it refused. A binary client's rights are its login's, a Postgres-wire client's its role's.
    #[tokio::test]
    async fn the_rights_check_takes_what_postgres_refuses_and_nothing_else() {
        let (rerun_tx, rerun_rx) = mpsc::unbounded_channel();
        let state = CoordinatorState::new(rerun_tx);
        let pool = start_pool(&state, rerun_rx);
        let (alice_tx, mut alice_rx) = mpsc::channel(16);
        let alice = ClientContext::new(alice_tx, "alice".into());
        let _alice_hold = ClientHold::new(&state, &pool, &alice);
        let as_reader = hold_as(&state, &alice, "SELECT 1", "reader");
        let as_alice = hold_as(&state, &alice, "SELECT 2", "alice");
        let (pg_tx, mut pg_rx) = mpsc::channel(16);
        let pg = ClientContext::with_rights(pg_tx, "bob".into(), true);
        let _pg_hold = ClientHold::new(&state, &pool, &pg);
        let pg_as_reader = hold_as(&state, &pg, "SELECT 3", "reader");
        let (carol_tx, mut carol_rx) = mpsc::channel(16);
        let carol = ClientContext::new(carol_tx, "carol".into());
        let _carol_hold = ClientHold::new(&state, &pool, &carol);
        let carols = hold_as(&state, &carol, "SELECT 4", "carol");

        let held = holdings(&state);
        let mut pairs: Vec<(String, String)> = held
            .iter()
            .flat_map(|h| h.subs.iter().map(move |(_, role)| (h.ctx.caller(role).to_string(), role.clone())))
            .collect();
        pairs.sort();
        // The Postgres-wire client's watch as reader is asked of reader, the binary client's of alice.
        assert_eq!(
            pairs,
            [("alice", "alice"), ("alice", "reader"), ("carol", "carol"), ("reader", "reader")].map(|(c, r)| (c.to_string(), r.to_string()))
        );
        let mut refusals = Refusals::default();
        refusals.pairs.insert(("alice".into(), "reader".into()), "alice cannot SET ROLE to reader".into());
        refusals.logins.insert("carol".into(), "carol may not log in".into());
        apply_refusals(&state, &pool, &held, &refusals);

        let Ok(ServerFrame::Error(e)) = alice_rx.try_recv() else { panic!("alice hears nothing") };
        assert_eq!((e.sub_id, e.message.as_str()), (Some(as_reader), "alice cannot SET ROLE to reader"));
        assert!(alice_rx.try_recv().is_err(), "alice hears of nothing else");
        assert_eq!(alice.subs.lock().unwrap().iter().copied().collect::<Vec<_>>(), [as_alice], "and keeps its own");
        assert!(!alice.closed.load(Ordering::Acquire));
        assert!(pg_rx.try_recv().is_err(), "reader may still watch as itself");
        assert_eq!(pg.subs.lock().unwrap().iter().copied().collect::<Vec<_>>(), [pg_as_reader]);
        let Ok(ServerFrame::Error(e)) = carol_rx.try_recv() else { panic!("carol's subscription hears nothing") };
        assert_eq!((e.sub_id, e.message.as_str()), (Some(carols), "carol may not log in"));
        let Ok(ServerFrame::Error(e)) = carol_rx.try_recv() else { panic!("carol hears nothing") };
        assert_eq!((e.sub_id, e.message.as_str()), (None, "carol may not log in"));
        assert!(carol.closed.load(Ordering::Acquire), "carol's session ends");
        assert_eq!(carol.ended().as_deref(), Some("carol may not log in"));
        assert_eq!(state.snapshot_stats().subscriptions, 2, "alice's own and the Postgres-wire client's remain");
        // A client that has ended is checked no more.
        assert_eq!(holdings(&state).len(), 2);
    }

    #[tokio::test]
    async fn disconnect_releases_a_sync_waiting_for_a_future_commit() {
        use std::future::Future;

        let (rerun_tx, rerun_rx) = mpsc::unbounded_channel();
        let state = CoordinatorState::new(rerun_tx);
        let pool = start_pool(&state, rerun_rx);
        let (tx, mut rx) = mpsc::channel(1);
        let ctx = ClientContext::new(tx, "postgres".into());
        let mut sync = std::pin::pin!(handle_sync(
            1, Some(42), ctx.clone(), state, pool, ChangeFeedHandle::new_ring(),
        ));
        std::future::poll_fn(|cx| {
            assert!(sync.as_mut().poll(cx).is_pending());
            ctx.close_and_drain();
            assert!(sync.as_mut().poll(cx).is_ready(), "still waiting for a commit after disconnect");
            std::task::Poll::Ready(())
        })
        .await;
        drop(ctx);
        assert!(matches!(rx.try_recv(), Err(mpsc::error::TryRecvError::Disconnected)));
    }

    #[tokio::test]
    async fn binary_stats_and_sync_roundtrip_once_signed_in() {
        let (rerun_tx, rerun_rx) = mpsc::unbounded_channel();
        let state = CoordinatorState::new(rerun_tx);
        state.init_csn(42);
        let pool = start_pool(&state, rerun_rx);
        let (server, mut client) = socket_pair().await;
        let (reader, writer) = server.into_split();
        let session = tokio::spawn(binary_session(
            reader,
            writer,
            BytesMut::new(),
            "postgres".to_string(),
            Arc::clone(&state),
            pool,
            ChangeFeedHandle::new_ring(),
        ));
        let mut read_buf = BytesMut::new();
        let timeout = std::time::Duration::from_secs(2);

        let (op0, welcome) = tokio::time::timeout(timeout, read_raw_frame(&mut client, &mut read_buf))
            .await
            .expect("timeout reading WELCOME")
            .unwrap()
            .unwrap();
        assert_eq!(op0, MSG_WELCOME);
        assert_eq!(&welcome[..], br#"{"user":"postgres"}"#);

        write_raw_frame(&mut client, MSG_STATS, &[]).await.unwrap();
        let (op, payload) = tokio::time::timeout(timeout, read_raw_frame(&mut client, &mut read_buf))
            .await
            .expect("timeout reading STATS_REPLY")
            .unwrap()
            .unwrap();
        assert_eq!(op, MSG_STATS_REPLY);
        let stats: StatsReply = serde_json::from_slice(&payload).unwrap();
        assert_eq!(stats.mode, "ring");
        assert_eq!(stats.clients, 1);
        assert_eq!(stats.latest_csn, 42);
        assert_eq!(stats.processed_csn, 42);

        // Request SYNC for target_csn = 42 (already satisfied)
        write_raw_frame(&mut client, MSG_SYNC, br#"{"req_id":9,"target_csn":42}"#)
            .await
            .unwrap();
        let (op2, payload2) = tokio::time::timeout(timeout, read_raw_frame(&mut client, &mut read_buf))
            .await
            .expect("timeout reading SYNCED")
            .unwrap()
            .unwrap();
        assert_eq!(op2, MSG_SYNCED);
        let synced: SyncedReply = serde_json::from_slice(&payload2).unwrap();
        assert_eq!(synced.req_id, 9);
        assert_eq!(synced.csn, 42);

        // A second HELLO is refused; the session goes on.
        write_raw_frame(&mut client, MSG_HELLO, br#"{"user":"other"}"#).await.unwrap();
        let (op3, _) = read_raw_frame(&mut client, &mut read_buf).await.unwrap().unwrap();
        assert_eq!(op3, MSG_ERROR);

        drop(client);
        session.await.unwrap();
    }

    #[tokio::test]
    async fn pgwire_watch_delta_and_terminate_once_signed_in() {
        let (rerun_tx, rerun_rx) = mpsc::unbounded_channel();
        let state = CoordinatorState::new(rerun_tx);
        state.init_csn(10);

        // Pre-seed a canonical live query, as the user the session signs in as, so WATCH attaches with zero PG dials.
        let seed_key = QueryKey {
            sql: "SELECT id FROM items".to_string(),
            params: vec![],
            settings: vec![],
            as_role: Some("postgres".to_string()),
        };
        let (seed_tx, _seed_rx) = mpsc::channel(16);
        let qid = match state.begin_subscribe(seed_key, seed_tx.clone()) {
            SubscribePlan::RunInitial { query_id } => query_id,
            _ => panic!("expected RunInitial"),
        };
        state
            .finish_initial_subscribe(
                qid,
                Ok(WatchExecResult {
                    csn: 10,
                    locks: 1,
                    cols: vec![("id".to_string(), 23)],
                    rows: vec![vec![Some("1".to_string())]],
                    mode: Some("ring".to_string()),
                    ..Default::default()
                }),
                seed_tx,
            )
            .unwrap();

        let pool = start_pool(&state, rerun_rx);
        let (server, mut pg) = socket_pair().await;
        let login = PgLogin {
            user: "postgres".to_string(),
            custom_gucs: std::collections::HashSet::new(),
            passthrough: None,
            lost: false,
        };
        let session = tokio::spawn(pg_session(
            server,
            BytesMut::new(),
            login,
            Arc::clone(&state),
            pool,
        ));
        let mut buf = BytesMut::new();

        // Expect AuthenticationOk ('R'), ParameterStatus ('S'...), BackendKeyData ('K'), ReadyForQuery ('Z')
        let mut saw_auth_ok = false;
        let mut saw_key_data = false;
        loop {
            let (t, body) = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                read_pg_message(&mut pg, &mut buf),
            )
            .await
            .expect("timeout during PG startup")
            .unwrap()
            .unwrap();
            match t {
                b'R' => {
                    assert_eq!(&body[..], &[0, 0, 0, 0]);
                    saw_auth_ok = true;
                }
                b'K' => saw_key_data = true,
                b'Z' => {
                    assert_eq!(&body[..], b"I");
                    break;
                }
                b'S' => {}
                other => panic!("unexpected startup message: {}", other as char),
            }
        }
        assert!(saw_auth_ok && saw_key_data);

        // SimpleQuery: empty query -> EmptyQueryResponse ('I') + ReadyForQuery ('Z')
        let mut empty_q = BytesMut::new();
        empty_q.put_u8(b'Q');
        empty_q.put_i32(4 + 2);
        empty_q.put_slice(b";\0");
        pg.write_all(&empty_q).await.unwrap();

        let (t_emp, _) = read_pg_message(&mut pg, &mut buf).await.unwrap().unwrap();
        assert_eq!(t_emp, b'I');
        let (t_z1, _) = read_pg_message(&mut pg, &mut buf).await.unwrap().unwrap();
        assert_eq!(t_z1, b'Z');

        // SimpleQuery: `WATCH SELECT id FROM items;`
        let watch_sql = b"WATCH SELECT id FROM items;\0";
        let mut watch_q = BytesMut::new();
        watch_q.put_u8(b'Q');
        watch_q.put_i32((4 + watch_sql.len()) as i32);
        watch_q.put_slice(watch_sql);
        pg.write_all(&watch_q).await.unwrap();

        // RowDescription ('T'), DataRow ('D'), CommandComplete ('C' "WATCH 1"), ReadyForQuery ('Z')
        let (t_rowdesc, _) = read_pg_message(&mut pg, &mut buf).await.unwrap().unwrap();
        assert_eq!(t_rowdesc, b'T');
        let (t_datarow, _) = read_pg_message(&mut pg, &mut buf).await.unwrap().unwrap();
        assert_eq!(t_datarow, b'D');
        let (t_cmd, cmd_body) = read_pg_message(&mut pg, &mut buf).await.unwrap().unwrap();
        assert_eq!(t_cmd, b'C');
        assert_eq!(&cmd_body[..], b"WATCH 1\0");
        let (t_z2, _) = read_pg_message(&mut pg, &mut buf).await.unwrap().unwrap();
        assert_eq!(t_z2, b'Z');

        // A live rerun delta -> NoticeResponse ('N') carrying KYBER_DELTA
        state.handle_ring_frame(11, 500, false, &[qid]);
        state.complete_rerun(
            qid,
            Ok(WatchExecResult {
                csn: 11,
                locks: 1,
                cols: vec![("id".to_string(), 23)],
                rows: vec![vec![Some("1".to_string())], vec![Some("2".to_string())]],
                mode: Some("ring".to_string()),
                ..Default::default()
            }),
        );
        let (t_notice, notice_body) = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            read_pg_message(&mut pg, &mut buf),
        )
        .await
        .expect("timeout waiting for KYBER_DELTA notice")
        .unwrap()
        .unwrap();
        assert_eq!(t_notice, b'N');
        let notice_str = String::from_utf8_lossy(&notice_body);
        assert!(
            notice_str.contains("KYBER_DELTA "),
            "expected KYBER_DELTA notice, got: {notice_str:?}"
        );
        assert!(notice_str.contains(r#""csn":11"#));

        // Unsupported Extended Parse ('P') -> ErrorResponse ('E') + ReadyForQuery ('Z')
        let mut parse_msg = BytesMut::new();
        parse_msg.put_u8(b'P');
        parse_msg.put_i32(4 + 4);
        parse_msg.put_slice(b"\0\0\0\0");
        pg.write_all(&parse_msg).await.unwrap();
        let (t_err, err_body) = read_pg_message(&mut pg, &mut buf).await.unwrap().unwrap();
        assert_eq!(t_err, b'E');
        assert!(String::from_utf8_lossy(&err_body).contains("extended query protocol not supported"));
        let (t_z3, _) = read_pg_message(&mut pg, &mut buf).await.unwrap().unwrap();
        assert_eq!(t_z3, b'Z');

        // Terminate ('X') -> clean EOF
        let mut term = BytesMut::new();
        term.put_u8(b'X');
        term.put_i32(4);
        pg.write_all(&term).await.unwrap();
        let eof = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            read_pg_message(&mut pg, &mut buf),
        )
        .await
        .expect("timeout waiting for clean EOF after Terminate")
        .unwrap();
        assert!(eof.is_none());
        session.await.unwrap();
    }
}
