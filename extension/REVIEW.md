# Reviewing a change to the extension

Each rule below is a Postgres contract that a past bug in `extension/src` broke. Each names the bug that taught it, the commit that fixed it, and how to check new code against it.

- **Which rules to read:** those for the parts of Postgres a change touches.
- **When a review finds a new bug of this kind:** add its rule here, with the commit that fixes it.
- **What a review cannot see:** sanitizers and assertions find what reading misses. Run the crash hunt (`test/hunt/README.md`) on any change that could crash a server.

## Memory

A Postgres function allocates in whatever memory context is current when it is called. These rules are about which context that is, and how long it lives.

### Allocations made inside Postgres calls

Make the context current at a call live as long as whatever keeps the result. A reader or decoder keeps some of what it allocates between calls.

- **Taught by:** the probe's catch-up read WAL with the batch's context current. On Postgres 14 the WAL reader kept record buffers there, so the batch's end left the next record written into freed memory: a use after free, and a segfault on x86-64 Linux (826fdcf).
- **Check:**
  - Every `XLogReadRecord` and `LogicalDecodingProcessRecord` call runs in `dctx->context`, through `decode_to`.
  - For any other call on a Postgres object that lives across batches, name the context current at the call and when it is reset.

### Allocations in loops and long-lived contexts

Put anything allocated per pass, per row or per commit in a context that is reset at that boundary, or free it explicitly.

- **Taught by:**
  - The main loop allocated 32 KB a second in `TopMemoryContext`, and each query's list of commits grew for its whole life (bc85d80).
  - A capture kept a row key's text for every row its scans returned (ee85ccd).
  - TOAST values flattened for a change stayed in the changes' memory, 8 MB a second (3b3a164).
- **Check:**
  - For each `palloc`, `lappend` or Postgres call that returns memory inside a loop, name the context and when it is reset.
  - Run the leak soak (`test/hunt/leak.ts`) on any change that keeps something.

### Memory Postgres frees without telling Kyber

Keep no pointer into memory Postgres owns past that memory's lifetime. Copy what you keep, and clear any process-wide pointer from a reset callback.

- **Taught by:**
  - A decoding error freed the plugin's state without its shutdown callback, and the relcache callback read that freed state at the next invalidation (be62cda).
  - A `DeltaPlan` kept pointers to the constants, targets and limit of a plan that was freed after its run (a799a9a).
  - The coalesced writes' apply allocated its list of writes after `SPI_connect`, in SPI's procedure context, and read it after `SPI_finish` had deleted that context. The crash hunt's AddressSanitizer caught it in the sweeper before coalesced writes shipped.
- **Check:**
  - For each pointer stored in a static or in a structure that outlives the call, name who frees what it points to.
  - A static that a callback reaches is cleared through `MemoryContextRegisterResetCallback`.
  - Anything kept from a plan or a tuple is copied into Kyber's own context.
  - Between `SPI_connect` and `SPI_finish` the current context is SPI's: anything read after `SPI_finish` comes from `SPI_palloc` or from a context named at the call.

### Values kept past the statement that read them

A value the worker keeps past the statement that read it is whole, in Kyber's own memory. A varlena read from a table may be a pointer into its TOAST table, which is good for that snapshot only, and a state whose type is `internal` is whatever its functions allocated, which only its memory context frees.

- **Taught by:**
  - A kept `min` or `max` state copied its first input as the scan handed it over, a TOAST pointer, and read it under later snapshots. A review caught it before aggregates on the delta path shipped.
  - A group's `numeric` sum state was let go at each read of the group again, and nothing freed it: 1 MB for 11 groups after 1,500 changes. The same review caught it.
- **Check:**
  - A varlena copied into anything that outlives the statement goes through `detoast_external_attr` first (`keep_datum` in `maintain.c`).
  - For each `internal` state let go, name the context reset that frees it, and what bounds how many are let go before it (`KyberGroups.garbage`).

### Caches that never shrink

Postgres keeps some things for a process's whole life: the time zones it loaded, custom setting names, and the compiled bodies of functions since dropped. In the worker, every such thing a subscriber can name needs a bound.

- **Taught by:**
  - A subscriber naming a new time zone spelling each time filled the worker's budget for good (95d3a7e).
  - A worker full of such memory refused every new live query until it restarted (adac44e).
- **Taught by** (the same in Kyber's own lists):
  - A read set learned the key of every row a commit brought into its range, and for a statement on the path by group nothing took a key away again: 57 bytes an insert, for as long as the query lived. A review caught it before it shipped.
  - On the commit ring, the index of each query's row keys takes several times what its seeds take, and no budget counted it. A worker past its budget shed nothing for it (7693624d).
- **Check:**
  - For each value from a subscriber that Postgres looks up or loads (a zone, a setting, a function), name what bounds how many distinct values there can be.
  - For each list of Kyber's that a commit adds to, name what removes from it, or what bounds it (`DRel.nlearned`).
  - Whatever the worker keeps for one query is charged to that query (`budget_charge`, `ring_key_bytes`), and a run that would pass the budget leaves the path before it builds any of it.

### Shared memory an area keeps after a free

When the last piece of a size class's superblock is freed, Postgres keeps that superblock mapped for the next piece of that size (`dsa_free`). It holds nothing that Kyber's byte counts see, so no eviction frees it, yet it pins its segment.

- **Taught by:** four channels filled most of an 8 MB `kyber.delivery_memory` with 4 kB results, then read them all. The empty superblocks left behind pinned their segments, so no run of pages was long enough for a 7 MB result. With nothing queued anywhere, the worker evicted that result's channel, then refused the result made again as larger than shared memory. An audit found it, and the fix added this rule.
- **Check:** every allocation from one of Kyber's areas goes through `kyber_area_allocate`, which gives those superblocks back (`dsa_trim`) and tries once more before saying no.

### Shared memory made by a look

Postgres's calls for named shared memory get a segment or create it, and do not say which they are about to do. A function that only reports or ends something must find nothing without making it.

- **Taught by:** without the preload, `kyber.server()`, `kyber.next()`, `kyber.unsubscribe()` and a refused `kyber.subscribe()` each made the segment live queries share, only to say that none was running. It lasts until the server restarts, and from Postgres 17 takes the DSM registry's first 1 MB with it: 1.3 MB for good on a server that monitoring polls and that runs no live query. Measuring what an idle server holds found it, and the fix added this rule.
- **Check:**
  - Only what starts a live query creates the segment: `find_db` with `launch`, and `require_shared` for what needs its counters. Everything else goes through `find_db` without `launch`, which returns NULL and leaves `shared` NULL where there is none, so nothing after it reads `shared` unless a slot was found.
  - What a function reports with no segment is what it reports of a database with no live query on a server that has one, field for field (`server.test.ts`).
  - The word that says there is a segment is set after the segment is made, and before anything that can refuse it.

## Errors and interrupts

Almost any Postgres call can raise an ERROR, and `ereport` at any level can check for interrupts. These rules are about what Kyber's own state looks like when that happens.

### State set before a call that can raise

Mark a structure ready only after every call that fills it has returned. Some of Postgres's callers swallow an ERROR and carry on, and that leaves a half-made structure in use.

- **Taught by:**
  - A term was marked ready before its catalog reads. A rolled-back streamed transaction failed one of those reads, the reorder buffer took the failure for the rollback and carried on, and the next change called a null function pointer (ac6f175).
  - A read set's intervals went into its table's tree before the rest of its indexing, and dropping its query took them out only once that indexing had finished. An error partway through `kyber_decoder_extend`, which the probe's catch carries on from, would have left intervals pointing at a freed read set, and the relations not reached yet with no read set at all. A review caught it before the range index shipped.
  - The same function's other links had the same gap. A watcher, an index entry and a group's count each went where others walk them, then into a `List` by which a drop finds them, and growing a `List` allocates. An error in between left the index pointing at memory the drop freed.
  - A probe recorded its outcome before it registered what it had read, and its catch leaves a query with an outcome alone. An error in the registration still delivered the result, and the next change to a row the probe had joined was missed. A performance audit found both, and the fix added these rules.
- **Check:**
  - Each flag or count that says ready, registered or held is set after the last call that can raise.
  - Before calling through a function pointer, show that it cannot still be NULL.
  - Nothing that can raise comes between linking something where others walk it and recording it where its owner's drop looks. A link inside the thing itself (`Watcher.next`, `Entry.next`) allocates nothing, where a `List` can.
  - A result is its query's to deliver only once what it read is watched.
  - A drop finds what a half-finished registration linked by what it holds (`w->spans`, `w->counted`), not by a flag set at the end. Until the registration finishes, its query is reached by every change (`st->all`), never by none.

### What a catch block reads

A catch block runs after work that stopped partway, on a path tests seldom reach. Read what it walks through the same checks the work used: a list gathered before the work can hold members that the work, or an earlier turn, took apart.

- **Taught by:**
  - A probe's catch read `m->delta->outcome` for each query of its batch. One of them had run earlier in the batch and left the delta path, which frees its delta state, and the worker crashed with SIGSEGV (b006bde).
  - The sweeper's catch copied a table's error with `pstrdup` after `AbortCurrentTransaction`, which leaves `TopMemoryContext` current. Each sweep that passed a locked table over kept 72 bytes there for good, about one a second for as long as the lock lasted. A soak that held rows locked found it.
  - The same probe's catch takes a lock's timeout for no failure and has the query probe again. A timeout while the probe's reads joined the read set left them there unwatched, and the next probe took them for watched. A review of the fix for the registration's other errors found it.
- **Check:**
  - For each list a `PG_CATCH` walks, name what can have freed or detached its members since the list was made, and read each member through the check the `PG_TRY` uses (`delta_usable`, not a bare `m->delta`).
  - After `RollbackAndReleaseCurrentSubTransaction`, the transaction's memory is current, not what was current before the subtransaction began. Switch back before keeping anything.
  - After `AbortCurrentTransaction`, `TopMemoryContext` is current. Whatever the catch allocates afterward goes in a named context (`MemoryContextStrdup(sweep_cxt, …)`), never with a bare `palloc` or `pstrdup`.
  - Where a catch tells one error from another, what the work left half done is undone on every branch, the retry's too.
  - A new error path that a test cannot reach without help gets a fault-build setting that plants the error (`kyber.probe_faults`, `kyber.delta_faults`), and a test. `kyber.extend_faults` fails every allocating call of a read set's extension in turn, calls added to `decoder.c` later among them, for want of memory at 1 and by a lock's timeout at 2.

### Errors raised in the output plugin

An ERROR that leaves a decoding callback ends the worker, and the worker that replaces it decodes the same change. Nothing a subscriber registers may raise out of the plugin: stop the error where it is raised, and count what raised as a match.

- **Taught by:** a read set's term raised as a commit was decoded. A composite's value no longer read after `ALTER TYPE … ADD ATTRIBUTE` (`wrong number of columns`), an enum's after its label was renamed in the writing transaction, and a `LIKE` whose pattern ends in an escape raised on the first row it met. Each ended the worker for every live query of the database, again at every restart (6cf5f63).
- **Check:**
  - For each call the plugin makes with a subscriber's value or function (a receive function, an operator, a send function), name what it can raise and where that error stops.
  - A catch that swallows an error passes on `ERRCODE_TRANSACTION_ROLLBACK`, which is how the reorder buffer learns that a streamed transaction rolled back, and with it a cancel that is not its own limit's, a shutdown, a resource or I/O error and a damaged page (`term_fault`).
  - It puts back `InterruptHoldoffCount` and `QueryCancelHoldoffCount`, which the error zeroed, and the memory context.
  - It has no subtransaction to roll back, so name what the failed call can leave behind and what releases it. A function in C that is immutable, not `SECURITY DEFINER` and has no `SET` leaves a catalog read's pins and locks, which the replayed transaction's abort releases.
  - What it falls back to is a match, never a non-match.

### Time spent in the output plugin

Decoding is every live query's, and `kyber.rerun_timeout` does not apply to it. Bound what one subscriber's value can cost there, and count what passes the bound as a match.

- **Taught by:**
  - A read set's term was called with no limit as a commit was decoded. One `jsonb` array of 40,000 numbers held against another took 10 s in a call that takes no cancel, and a `jsonpath` of ten `.**` steps over a row of 100 nested arrays, 201 bytes, was asked for about 10^13 items. Every live query of the database waited behind it.
  - Counted as a match, the nested row went to the delta path's probe, which called the same function on it in the executor for the whole of `kyber.rerun_timeout`.
  - The first test of the size limit measured a run. With 2,001 keys to look up, the planner read the table by its primary key, no term was recorded, and the test failed on both builds for that reason.
  - On the commit ring no plugin presumes the match, and a probe called the same `jsonpath` term for the whole of `kyber.rerun_timeout` on every change. A probe there now has a bound of its own (7693624d). Its first floor, 100 ms, sent a probe that reads a 100 MB value to a run on every change.
- **Check:**
  - For each call the plugin makes with a subscriber's value or function, name what bounds its time: the size it is given (`TERM_WORK`), or a limit whose cancel the function takes (`TERM_MS`).
  - A limit that lets cancels through holds them off again on every way out, and takes back a cancel that no call took (`term_stop`).
  - A cancel that is not the limit's marks no term. In the worker it is dropped, as any cancel outside a rerun is, and the row counts as a match. In any other session it is passed on.
  - A match the plugin presumes goes to a run and never to a probe (`term_presumed`). A probe asks about the one row by its key, where a run's index decides which rows the function sees.
  - A test of a term's limit first asserts that its query has the term: its statement is not among `coarse_queries` in `kyber.server()`.
  - The commit ring's worker weighs a frame's rows against its queries' filter terms with no time limit either. A term there costs a row a bounded amount by its type alone: a scalar's comparison, or an array's against a literal of at most `HYBRID_ARRAY_ITEMS` elements, on a row's array stored uncompressed, which a page bounds. A compressed one is not unpacked, and the term refuses nothing.
  - A probe on the commit ring runs within `probe_cap_ms`: ten times its statement's last run, and at least a second. One that passes it gives way to a run, and the query's changes run until its runs take longer than that (`probe_overran_ms`).

### Spinlocks and shared references

Under a spinlock, run nothing that can allocate, raise or check for interrupts. Hold interrupts off while a process holds a reference to shared memory that only it can release.

- **Taught by:**
  - `kyber.server()` formatted its JSON under the spinlock, where an out-of-memory error would have left the spinlock held.
  - An `ereport(LOG)` checked interrupts while a body's text was referenced, so a SIGTERM there kept the text counted until a restart (5c31744).
- **Check:**
  - Between `SpinLockAcquire` and `SpinLockRelease` there are only plain loads and stores.
  - Code that holds a shared body's reference runs under `HOLD_INTERRUPTS`.

### Cancels and terminations

Decide where the worker accepts a cancel, and hold cancels off everywhere else, except across a wait that only a cancel can end. An exit outside a transaction must clean up what a transaction's abort would have.

- **Taught by:**
  - A cancel outside a rerun ended the worker for every subscriber (cd82fcb).
  - With cancels held while a standby's worker made its slot, recovery could not cancel it, and replay stopped for good (1e77c59).
  - A SIGTERM while waiting on a lock outside any transaction left the worker's PGPROC in the lock's queue (4305dec).
  - The catch around an allocation from a shared memory area swallowed a full device's error without restoring the cancel holdoff that the error had zeroed. A worker whose area could not grow would then have taken a cancel outside a rerun, and ended. A review found it beside the rule above on an area's superblocks.
  - The same in `sql_body_folds`, which reads a SQL function's body to learn whether the planner folds it, again after the run (`keep_types`). A body naming a table since dropped raised there, so a `pg_cancel_backend` on the idle worker ended it, for every live query of the database. The check below found it.
  - `ProcessInterrupts` clears `InterruptPending`, raises a cancel, and never comes to what else arrived with it. A sweeper held up by a slow disk met its cancel and a `ProcSignalBarrier` together, caught the cancel and went on. From Postgres 15, `DROP DATABASE` waits for every process to answer that barrier, so each one waited for good.
- **Check:**
  - For each new wait (a latch, a lock, a condition variable, WAL), name what ends it and whether cancels are held there.
  - For each new exit path, note whether it runs outside a transaction.
  - A catch that swallows an error leaves `InterruptHoldoffCount` and `QueryCancelHoldoffCount` as they were before its `PG_TRY`: it puts them back, or, in the worker, holds cancels off again (`hold_cancel`).
  - Only `kyber_drop_cancel` clears `QueryCancelPending`, where cancels are held off again. It sets `InterruptPending`, so the next look for interrupts finds what the cancel cut off. `git grep 'QueryCancelPending = false' extension/src` names it alone.

### A slot's holder

Postgres asks whoever holds a replication slot to let go before it invalidates the slot, and waits: the checkpointer of the whole server, or a standby's replay. A process lets go at its next interrupt check. Hold the worker's slot only where every call checks for interrupts, which a subscriber's code does not promise.

- **Taught by:**
  - A rerun called `jsonb @>` over arrays of arrays, quadratic and with no interrupt check, while the worker held its temporary slot. Neither `kyber.rerun_timeout` nor the overrun watchdog could end the call, `max_slot_wal_keep_size` held nothing back, WAL grew for as long as the call ran, and the checkpointer waited on the slot (a security review's F1). The worker now holds its slot only while it decodes (`hold_slot`, `let_slot_go`).
  - `let_slot_go` cleared the holder under the slot's spinlock alone. Postgres reads the holder under that spinlock, releases it, and only then queues on the slot's condition variable, holding `ReplicationSlotControlLock` across the two. A release in between woke nobody, and replay on a standby of Postgres 17, 18 or 19 stopped for good: it signals the holder once, and a worker that holds no slot goes on. A primary's checkpointer was not left waiting, since its signal ends the worker, whose exit wakes it.
- **Check:**
  - The slot is held only inside `decode_to`. Nothing a subscriber's statement, setting or function decides runs there but the output plugin's terms, which `TERM_WORK` and `TERM_MS` bound.
  - A slot let go of is ephemeral in memory and temporary on disk, so whoever takes it next drops it, and no start keeps it. Code that takes it back checks that it is still the one let go of (`take_slot_back`), and the worker ends when it is not.
  - The holder is cleared under `ReplicationSlotControlLock`, held exclusively, as Postgres drops a slot. `ReplicationSlotRelease` clears a persistent slot's under the spinlock alone, so it is no pattern to copy.
  - A wait on a condition variable, latch or lock while the slot is held has an interrupt check that a recovery conflict or a termination reaches.
  - A process queues on a condition variable (`ConditionVariablePrepareToSleep`) before it looks at what it waits for. One that looks first holds a lock across the two, and whoever wakes it takes that lock.
  - What another process does with the slot is Postgres's code for that version, its minor releases included, so read it in each before changing what the slot looks like to it. A standby on 16 stopped when its startup process invalidated an ephemeral slot: 16 drops the slot's statistics again after its release (`SLOT_LET_GO`).

## Catalog, invalidations and snapshots

The worker decodes as of each commit and reruns as of now, in one process. These rules come from the places where those two views met.

### One cache for decoding and reruns

Decoding's historic catalog view and a rerun's present view share one set of caches. From a catalog change's commit until decoding has passed it, empty the caches between decoding and a rerun.

- **Taught by:** a rerun cached a relation with a column's new type, and decoding then read a row from before the `ALTER TYPE` with it. That crashed the server (ff8aacc).
- **Check:**
  - New code that reads the catalog while decoding, or between decoding and a rerun, follows the `empty_caches` rule.
  - No relation descriptor is carried from one view to the other.

### Invalidations the process takes in

A relcache or syscache callback fires for every message the process takes in, other sessions' messages included, not only those of the transaction being replayed. Count a transaction's DDL from the messages that transaction logged.

- **Taught by:**
  - The relcache callback counted messages taken in during a replay, which caused an extra rerun and an empty delivery at whatever transaction happened to be replaying (9aaf6e3).
  - On the commit ring, a frame of DDL reached the queries of every relation the callback saw named since the last pass. A VACUUM's message ran queries. A domain's new check names no relation, so it reached none (a131169b).
  - The syscache callback told the queue's messages from decoding's replays of them by whether the count of messages taken in had moved since the last one it handled. Messages no callback hears move it too: another database's, a snapshot's, a cache nothing watches. A replay after one of them counted as new, and where the queue's own message had already been swept, a function's message ran its queries twice.
  - On the ring, an overflowed frame — one the ring dropped the changes of — reran every query of the worker's database, to be safe about what it could not see. A frame marked DDL is published for every database, for commit order, and the worker takes those in too. So another database's overflowed DDL reran every query here, though its own changes reached none of them (a change to a shared catalog reaches us as that catalog's own invalidation, whatever the frame carries).
- **Check:**
  - A new callback states which messages it is meant to see, and how it excludes the rest.
  - A callback that tells the queue's messages from replays by the count has it marked seen wherever decoding may replay next with nothing in between that takes in messages (`kyber_invalidations_seen`): before each record, after `begin` and `stream_start`, and after `commit`, `stream_stop` and `stream_abort`.
  - On the ring, a frame of DDL reaches queries by the relations its own messages named (`KyberRingTxnHeader.ninval`).
  - On the ring, an overflowed frame reruns this database's queries only when it is this database's own, or a backend's with no database (`hdr.dboid == MyDatabaseId || !OidIsValid(hdr.dboid)`); a change to a shared catalog reaches the queries that read it through that catalog's invalidation message, which every worker takes in.

### Flags a callback sets

A flag a callback sets for the next pass is taken, read and cleared together, before anything is done for it. `StartTransactionCommand`, a lock and a catalog read all take in messages, so a callback can set the flag again while the pass acts on what it read.

- **Taught by:** the sweep of catalog changes chose between every query and those that call a changed function, looked the functions up in a transaction, and cleared its flags at the end. A role, a cast or a setting changed right after a function, as by the next statement of a migration, was taken in by that transaction and cleared unread. A live query under a policy that asks about a membership kept the rows from before a `GRANT` or a `REVOKE` until something else ran it.
- **Check:**
  - Between the last read of a flag and its clearing, nothing opens a transaction, takes a lock or reads the catalog.
  - A choice that needs a transaction to make is made again if the flags moved while it was (`sweep_catalog_changes`).

### Invalidation counts and the snapshot they guard

A guard that compares invalidation counts must record its count when the snapshot it protects is taken. It compares after the last `AcceptInvalidationMessages` before the read. It gives way only to a message that can change what it guards: one naming a relation the read reaches, a function its statement calls, a type or a name a run watched, or one it cannot tie to anything. A bare count also gives way to every other session's `ANALYZE` and to autovacuum, and a guard that gives way to every function's message stalls behind any session that replaces functions.

- **Taught by:**
  - A TRUNCATE or table rewrite that committed after a batch's snapshot and before its probe read the catalog. Its invalidation was taken in by `AcceptInvalidationMessages` before the guard recorded its count, so the probe read the new, empty storage under the old snapshot (0e8bb78).
  - That guard then compared bare counts, as the probe's other checks did. Under an `ANALYZE` of an unrelated table every millisecond, half of a statement's probes gave way to runs, and a message taken in while the probe took its locks marked the statement as needing a run per query for good (d5f45fb, on `probe-narrow`).
  - Runs, families and a kept plan's check of its parse went on comparing bare counts, so autovacuum of an unrelated table split families and sent kept plans to a fresh parse (ee9a9e9). That change's first version asked the kept plan's check only about the relations the plan cache's parse read. The worker's emptied caches make the plan cache parse again with the parameter types it kept, so after a composite type's attribute changed from `bigint` to `int`, a parameter cast to it stayed a `bigint` and the live query matched nothing, where a fresh run fails. A review caught it before it merged.
  - Another database's row in `pg_database` counted as a message that names no relation. Every `CREATE`, `DROP` and `ALTER DATABASE` on the server writes one, and so does a `VACUUM` that moves a database's frozen xid. Each sent every check and probe under way, in every database's worker, to a run, split families and emptied the caches.
  - Only a batch's probes asked about the messages since its snapshot. Its runs, families and checks asked about those during themselves, from counts of their own. A commit after the snapshot that changed a policy, a function a policy called, a role's membership or a view, along with the rows, was read by a run as it is now, over the rows from before it: a live query delivered a result, or ended on an error, that the database never had.
  - That fix's first version counted every function's message for every run, and stopped a batch at its first run once anything had come since its snapshot. Two sessions replacing functions no query called, or making temporary tables, held live queries back for seconds, and a failing query's error for 19 seconds. Its second held a run past its bound only to relations up to its executor's start, which let a reset through, and a table a function locked only later. DDL that locked a table its queries read, every 20 ms, held them back until clients' awaits timed out. And the wait it added for commits' messages waited on the batch's own xid, which a run's PL/pgSQL expression can assign, and held the worker for good. Its third locked a put-back run's tables before the snapshot with no bound on the wait, since the worker holds cancels off and a lock timeout arrives as one, so a migration holding one of those tables stopped every live query in the database. Its catch left cancels allowed, so a deadlock there ended the worker. It held those locks to the end of the batch, and took them from the read set's dependencies, which name a `regclass` constant's table as well as the tables a plan locks. And past the bound it held a run to every type any query had watched, so one role granting on its own domain with no pause held back every query, and to every relation once its list was cut off, so any role's temporary tables held back a query on 300 partitions. A query its own dependencies held back for good also held back the database's position and every sweep's answer, so every client's `sync()` there waited for it. Reviews and the tests below caught these before it merged. Then CI's runners, where `fsync` costs next to nothing, ran each storm several times faster than the machines that had passed them. A storm of grants on a domain then outran decoding itself, on the unmodified worker too, and a query that never watched the domain went back to being held to everything at each run that slipped between two grants, so it was put back three more times before it could show the next commit. A query at the bound also led every batch though its runs were shown: on Postgres 15 its run took each batch's whole time, the query that watched the domain never ran again, and no client's position moved. Then a query put back at every run, though it led with all it held locked, led every batch at `kyber.rerun_max_share` 100, which puts nothing off: one expensive query whose function was replaced over and over left no other expensive query a run, and no cheap one when its run took 50 ms. That fix's first version sent an expensive query put back to take its turn to lead as any expensive query does, every other batch, a second after it was put back or a lock put it off, and without its relations locked before the snapshot until then: under an `ALTER TABLE` every 20 ms, six slow queries were put back at nearly every run, held the database's position, and every client's `sync()` there timed out.
  - What a statement calls was what its last parse found. A parse made after a function was dropped finds another of its name, such as Postgres's own, and the dropped function's message then named nothing the statement called. The run it came in showed the old rows through the other function, a state the database never had, and at the next sweep every other query of the statement kept the result the dropped one gave. The judge of a change on probation passed no list at all, so any function made meanwhile cost it the judgement, and a check read the list its own run could have freed. That fix's first version added each parse's functions to the list, and took only a query's first run to have had one parse. A sweep empties the list, so the next run of a query already live has had one too: a function dropped between its batch's snapshot and that parse reached nothing again. A review caught it before it merged. The list also held only what the fresh parses found, not what the plan that ran was parsed as after them, so a function made in between was called over the rows from before it.
- **Check:**
  - Every reader in a batch (a probe, a run alone, a family's run, a check) is asked from the batch's count (`batch_invalidations`), read just before `GetTransactionSnapshot`, never from a count of its own. A run that fails it comes to nothing and goes back where it was, with its commits (`give_back_turn`), so that `sync()` and `awaitTxId()` still wait for the run that shows them. A failure is held to more than a result, since it ends the live query.
  - A function's message reaches a reader as a sweep reaches a kept plan (`calls_reach`, `functions_reach`): where its statement calls the function, or can reach code no list of functions says. What it calls is every function any parse of it found since a sweep last let go of its plan: the fresh parses (`note_calls`), and what the plan that ran was itself parsed as, which comes after them (`note_plan_calls`). The parse that begins a list has none before it to name a function gone by then, whether it is a query's first or the first since a sweep, so every function's message counted before it reaches the reader (`Calls.from`, which the list carries). A reader with a result in hand asks `result_invalidated`, which looks the list up after the run, never a copy taken before it.
  - A guard that holds a reader back while messages keep coming has a bound, and the bound still holds it to everything a message names that it depends on. A run put back has the relations it held locked, read from the lock table (`held_of`), locked before the next batch's snapshot (`lock_before_snapshot`), so DDL that takes their locks cannot come between the two again; those locks go once the queries put back have run (`release_pre_locks`). A query put back is of a kind that leads a batch at once, cheap or expensive, past its bound too, in turn with the other kinds that wait (`turn_leads`), unless the run put back had led with every relation it held locked before the snapshot (`outran_locked`): leading again changes nothing then, so it takes its turn as any query of its cost does. It leads no more once a run of it reads its last row and is not put back (`run_outrun`), at the bound or not. A standby locks nothing before its snapshot, and a query that held more relations than `PRELOCK_MAX` is never locked whole, so there it stays of that kind until it is shown: at `kyber.rerun_max_share` 100, which puts none of its runs off, one put back at every run past its bound takes that kind's turns for as long as what it depends on keeps changing. After `OUTRUN_MAX` runs put back, with fewer than `OUTRUN_MAX` in a row between them that met nothing (`calm`), a run lets go only of messages that name anything at all, which any role can send (`bound_moved`), and stays there until `OUTRUN_MAX` runs in a row meet none. It is still held to its relations, and where its list was cut off, to any relation it holds locked; to the functions its plans name; to the types and names its own plans watch, never another query's; to its own role's row; and to the membership rows its role reaches, read at the batch's snapshot and now, whenever a membership, another role's row or this database's row has a message (`member_closure`). A relation's message after its executor started is let go only where it already held that relation's lock. Lost messages (a reset, an overflowed ring) it lets go of only after `OUTRUN_MAX` more runs. Anything a role can write with no pause that one query depends on holds back that query alone: a query put back past its bound is put off (`query_put_off`), so its own subscriptions wait for it and neither the database's position, a sweep's answer, nor another query of the same commit on the same client (`hold_back`) does. A test drives a storm of each kind, one that reaches the query and one that does not, and requires each commit to show while the storm goes on.
  - A lock the worker waits for outside a run has the deadline a run's lock has, and allows cancels for that wait alone: the worker holds them off, and a lock timeout arrives as one. Its catch restores the holdoffs and clears the pending cancel and the timeout's indicator, or the next cancel ends the worker, and the next statement timeout reads as a lock timeout.
  - A wait for another transaction never names the worker's own: a batch's transaction has an xid once anything in it asks for one, and its own snapshot does not show it.
  - A key that names a catalog row by its cache (`watch_key`) is past every OID, for every cache, the one numbered 0 too.
  - A message decoding replays is no message for a reader: the queue's own comes once the commit shows. It still counts for what a fresh parse would make.
  - The count is read where the snapshot is taken, with nothing in between that can take in messages: `StartTransactionCommand`, a lock or a catalog read.
  - The comparison comes after the last accept before the read.
  - The guard asks what the messages since its count named, not whether the count moved: `probe_invalidated` for a probe, `run_invalidated` for a run, `kept_verified` for a kept plan's parse. The relations it checks are every one the read reaches: those in the plan's range table and `relationOids`, their indexes and TOAST, a partition's ancestors, and the relations of the composite types in its values (`kyber_plan_type_relations`). A message that names no relation (a relcache reset, an overflowed queue, a syscache row other than a name no run watched, a setting) gives way. So does any relation's message once something outside the plan read under it, such as a function's own executor.
  - A guard on a parse adds the composite types of its values and parameters (`kyber_query_type_relations`), which the plan cache does not track.
  - A new kind of message whose effect is in doubt gives way.
  - A message about a shared catalog's row says whose row it is. Another database's row in `pg_database` changes nothing here, since no live query reads a system catalog, and this database's own row changes who is a member of `pg_database_owner`.

### Catalog changes that are not MVCC-safe

A TRUNCATE, an `ALTER TABLE` that rewrites the table, and a change to a column's type all look to an older snapshot as if they had always been so. A rewrite logs no change for decoding to see.

- **Taught by:**
  - The TRUNCATE above.
  - A column retyped under a registered term, after which the decoder applied `texteq` to an int4 datum and crashed the server (b9e5f9c).
- **Check:** code that reads a table under a snapshot older than now, or that caches anything about a column (its type, its output function), states what happens after a rewrite or a TRUNCATE that the snapshot does not show.

### What a plan depends on

A plan lists the relations, functions and domains it depends on, and nothing else a result is made from. For every other catalog object that a value's text or a statement's parse reads, record what speaks for its change.

- **Taught by:**
  - `ALTER TYPE … ADD ATTRIBUTE` writes a composite type's attributes in the type's own relation, which no plan lists. A live query that returned a value of the type kept the old shape until another write reran it, and a keyed probe put a row in the new shape beside rows held in the old one (1565c55).
  - A function's body holds types no plan shows at all: a PL/pgSQL variable of a composite type or a domain, or an expression that builds one. No read set named the type, so its `ALTER TYPE`, `ALTER DOMAIN` or `DROP` left the query's result as it was.
- **Check:**
  - For a new kind of value a result can hold, name the catalog rows its text or its parse reads, and what reaches the query when each changes: a relation in the read set's dependencies (`note_depends`), a watched row (`note_watch`), or a cache the worker sweeps on.
  - A probe gives way to the same messages (`probe_relations`).
  - For what only a function's body can hold, the plugin reads the catalog rows the transaction wrote (`changes_a_type`) and reaches every query. A new catalog whose rows shape a value gets a case there.
  - On the commit ring, the frame carries those rows, and `kyber_ring_changes_a_type` asks the same of them. A new catalog there is staged whole in the core patch (`stage_catalog`). Whether an object was there before is asked of the frame: an insert of its `pg_class` or `pg_type` row says the transaction made it.
  - A block of a streamed transaction starts with a snapshot that shows what the transaction's earlier commands made. Whether an object was there before the transaction is asked of the first snapshot, or of what earlier blocks found missing (`OpenTxn.made_types`): asked of a later block's catalog, a type the transaction made and then changed reran every query.
  - Nothing locks a type against its DDL. A run that answers for a type's change starts from emptied caches, once its snapshot shows the commit (`kyber_types_changed`).
  - A table's row type is held the same way, by a variable declared as the table, and a table's DDL is too common to reach every query. A run says in its read set that it called a function with a body of its own (`any_procedural_function`, and `statement_folds` for one the planner ran and left out of the plan), and a table's shape changing reaches those runs alone (`reach_bodies`). A new way for a query to run code whose body no plan shows sets that flag.

### Catalog reads outside a transaction

Read the catalog or a syscache only inside a transaction. That includes the hash lookup that opens a cache the first time it is used.

- **Taught by:**
  - The worker computed its database's hash in the `pg_database` cache at start, outside any transaction, and assertion builds ended every worker (9c26e2d).
  - On the commit ring, the worker weighs a row against its query's filter terms outside any transaction. The term for a `LIMIT`'s last row took the sort column's comparison whatever its type, and an enum's, a record's or a range's reads the type cache the first time it runs (9f6498ad).
  - There, a term that compared text under a collation other than the database's or `"C"` asked for that collation at each row. The run had left it in a cache, which a release build read, and an assertion build ended the worker.
- **Check:**
  - Run an assertion build (`hunt.sh`) on any change to the worker's start or main loop.
  - What weighs a row says whether a transaction is open there. Decoding weighs one inside its own, under its historic snapshot, where a term may look up what it needs. The commit ring's rows are weighed with none open, so nothing there may need a lookup: a filter term takes only a type `hybrid_safe_type` accepts and a collation `hybrid_safe_collation` does, and a key is sent only by a type's function that `type_send_is_pure` lists. An array's operators look up the element type on their first call, which the run makes inside its transaction (`hybrid_term_warm`).

### A portal's snapshot

A statement's portal holds the backend's xmin for as long as the statement runs. A wait inside a SQL function holds vacuum back unless it gives the xmin up.

- **Taught by:** a waiting `kyber.next` held its xmin for its whole wait, and on a standby with feedback it held the primary's too (526482f).
- **Check:** a wait inside a SQL function states which snapshot it holds while it waits.

### The snapshot decoding can leave behind

Decoding reads the catalog with a historic snapshot, which holds no xmin. Building a catalog's own relcache entry is the exception: `RelationInitPhysicalAddr` reads `pg_class` with a snapshot of the present, and Postgres keeps that one, xmin included, until the transaction being decoded ends.

- **Taught by:** a standby's worker decoded a large transaction holding an xmin whenever its caches had been emptied before, so replay could wait on it. The test that says it holds none passed by itself, and failed once the whole file ran before it.
- **Check:** code that decodes, and says it holds no snapshot, lets go of this one too (`InvalidateCatalogSnapshotConditionally`, in `kyber_change`).

### A new slot's first snapshots

A new slot's snapshot builder reads no catalog change while it is building its snapshot. Until it decodes another catalog commit, it hands out snapshots that miss catalog changes.

- **Taught by:** a DELETE was dropped, and a column was missing from `select *`, after a new slot's builder missed a catalog commit (edbbad0).
- **Check:** decoding code does not assume a new slot's historic snapshot is complete. The comment on `kyber_decoder_settle` says what it mends.

### Commits decoded before a snapshot shows them

A commit's record is flushed, and decoded, before the commit shows in any snapshot. A read set's registration reports each such commit to its query, so whatever a run sets up for the query after registering must take in what that registration reported.

- **Taught by:** a query's first run registered its read set before the query had a place on the delta path. The commits reported there had nothing to mark for a run, and the query's next turn applied a later commit's change alone. The row the earlier commit wrote stayed as the first run saw it, in the state delivered (8053541).
- **Check:**
  - Whatever `finish_run` creates or resets after `kyber_decoder_set` reads `q->txids`, which holds the commits that call reported.
  - A new mark for what only a run can answer is kept where a query not yet on the delta path still sees it, or is set again when the query joins the path (`delta_register`).

### Commits on their way to the commit ring

On the commit ring, a commit shows in snapshots once it leaves the proc array, and publishes its frame after that. A batch's snapshot can show a commit whose frame the worker has not read.

- **Taught by:**
  - A batch read the ring before its runs only when it probed. A run in any other batch showed commits whose frames came after it, and named none of them (7693624d).
  - A rebase kept the read of `batch_open` and lost its setters, so no frame read during a batch counted as read in it. The settle step waited for such a frame as if it were still to come. Its change never reached a query whose run had not shown it (7693624d).
  - Every commit in flight held back every database's position. A commit that one database's synchronous standby held back stalled `sync()` in all of them (7693624d).
  - Every transaction that sends invalidation messages, in any database, publishes a frame every worker reads. The settle step counted another database's as one that wrote every table, so each CREATE DATABASE and DROP DATABASE on the server that committed while a run settled sent its query to another run (1eed7a88).
  - The settle step weighed a frame it read after a run as a WatchLock's hit is weighed, by whether the query's filters refuse its rows. A frame with no change to a table the run read reached the query, so a commit to another table that was running when the run took its snapshot sent the query to another run. A frame that could lack rows of a table the run had only begun to watch reached nothing when the rows it did carry were refused, and a join kept a partner's value from before the commit (b275e190).
- **Check:**
  - Code that acts on the frames read so far says how it covers commits the snapshot shows whose frames are still on their way (`KyberRingInflightXid`, `probe_catch_up`).
  - A frame read while a batch is open is recorded with the tables it wrote (`ring_seen_note`), and the settle step asks whether it wrote what the run read. Another database's frame wrote none of them: what it changed of the shared catalogs reaches the queries by its invalidation messages.
  - Both halves of the settle step ask the same question. A frame that can lack rows of a table the run depended on (`ring_complete_xid`) reaches the query whatever it carries, as `settle_hit` has it. One that carries them all reaches it only with a change to a table the run read that its filters do not refuse (`core_ring_frame_matches`, not the hit's `core_ring_hit_matches`).
  - A commit's slot names its database, or no database where its frame can reach another database's queries: a catalog change, or a prepared transaction.

### Where a pass ends

The worker takes in commits, and then reads its clients' requests and runs its queries. Writers can commit faster than it takes commits in, so a loop that ends when there are no more may never end.

- **Taught by:** on the commit ring, a pass read until it found the ring empty. While commits kept coming to a table many queries read, it never did: the worker ran no query and took no request, and in a soak it grew from 0.7 to 2.3 GB in a minute.
- **Check:**
  - A pass takes its end before it starts: the WAL flushed by then (`decode_to`), or the ring's write position (`decode_available`). On the ring, the end is read after the slots the pass's proofs go by (`KyberRingInflightXid`, `KyberRingInflightLSN`), so that a commit they no longer name has its frame before it.
  - Nothing after a pass takes the ring to be empty. The position `sync()` goes by is the one taken as the pass began. The clients that have asked are counted before the pass, which answers them and no later one. The settle step lets go of a query once the worker has read as far as the ring went when the last transaction it waits on had published its frame (`batch_begin`), and a frame that waits for its commit's flush is not read yet.
  - Under more commits than the worker can weigh, each pass is as long as what came during the last one, up to the ring's size. A bound on a pass is no answer to too much work.
  - `kybersql/test/progress.test.ts` holds a query's first answer to come while the commits do.

### Frames read together

One pass of the worker reads many frames of the commit ring, and a query's last run can show any of them and not the one before it: a transaction is visible before its frame is in the ring, and one that drops many files publishes it long after. So what a frame says is kept by its own xid until each query has been asked about it, and no frame's xid answers for another's.

- **Taught by:** a pass kept what its frames of DDL said in one list, under the last one's xid. A query whose last run showed that last commit was told nothing of the DDL before it: the view it read was replaced, and its result stayed the old view's. Any role's DDL could be that last commit, from any database of the server. A review found it, and the fix added this rule.
- **Check:**
  - Whatever a pass gathers from its frames for later holds each frame's xid and position with it (`RingDdl`), and reaches a query by them (`on_hit`), as decoding reaches one at each commit. What has no room goes to every query, whatever its last run showed (`catalog_changed`).
  - `kybersql/test/server.test.ts` stops a backend between its commit and its frame (`dropper`), for a test of what comes in between.

### Whether a transaction ended, and how

A commit is in the commit log (`TransactionIdDidCommit`) before it leaves the proc array (`TransactionIdIsInProgress`), and no lock holds the two still. Postgres asks the proc array first (the note at the top of `heapam_visibility.c`): a transaction it no longer holds has ended, and the commit log then says how. Asked the other way round, one that commits between the two questions is in neither, as one that rolled back is.

- **Taught by:** the commit ring's settle step asked the commit log first, of every transaction a run's or a probe's snapshot did not show. One that committed between the two was taken for rolled back. Its write had met none of the WatchLocks and nothing waited for its frame, so the query kept its old result, after `sync()` too (the fix that added this rule).
- **Check:**
  - Code that takes a transaction in neither for rolled back asks through `xact_committed`, whose order is written once. `kyber.settle_pause` stops it between the two questions, so that a test can commit there.
  - Code that asks only the commit log says what becomes of a transaction that is not in it yet:
    - `ring_unframed` settles a transaction only once the log says it committed or aborted. One that is in neither is asked about again at the next pass.
    - `report_recent` asks about a transaction in a snapshot's list, once `RECENT` (16,384) later commits have pushed it out of those kept. The commit it asks about was decoded, so its record is flushed. To be missed, its commit log entry would have to come after those commits were decoded, where Postgres writes it right after the flush. A synchronous standby's wait comes after the entry. This has not been seen, and is left as it is.

### A commit's position and its flush

`RecordTransactionCommit` resets `XactLastRecEnd`, and an asynchronous commit shows in snapshots before its record is flushed. A live query shows a commit only once it is flushed, as logical decoding reads only what is.

- **Taught by:** every frame on the commit ring carried position 0, because the patch read `XactLastRecEnd` after the commit had reset it. The worker also read an asynchronous commit's frame before its flush, so a batch flushed a commit before its table's loss window ended (7693624d).
- **Check:**
  - A position taken for a commit after `RecordTransactionCommit` is `XactLastCommitEnd`.
  - A frame whose commit is not flushed waits in the worker, and nothing after it is read (`ring_held`).

### What a frame says a transaction wrote

A frame on the commit ring holds the rows the core patch's heapam hooks staged. It says what a transaction wrote only if every function that writes or takes back a row stages it.

- **Taught by:** Postgres's `heap_abort_speculative` takes back an upsert's insert when another session inserted the same key first. It staged nothing, so the frame carried an insert that never committed, and a kept aggregate counted the row. In the ephemeral chaos bench, the count of a room whose rows are written in pairs went odd under concurrent upserts (6661c5f4). Redo already staged that take-back, since it replays a delete record.
- **Check:**
  - Both builds of the patched Postgres run `scripts/check-core-hooks.py`. It fails unless each function of `heapam.c` that logs an insert, a delete or a multi-insert, or calls `log_heap_update`, calls a `KyberRingRecord*` hook.
  - A function that changes a row in a way those records don't name stages it by hand, and goes into the script.

### What a probe reads

A later change to anything a probe read must reach its query, as a change to what its last run read does. On logical decoding, the probe's capture extends the query's read set. On the commit ring, the probe's WatchLocks go in beside its last run's.

- **Taught by:**
  - On the commit ring, three changes went unheard and left a stale result: a join partner inserted after a probe found it missing, a sublink's row under a value only a probe had read, and the table a policy's sublink reads (26b6b3e).
  - On the commit ring, a probe registers what it read only after reading it. A commit after the batch's snapshot renamed a join partner, and the batch's catch-up read its frame before the probe ran. The probe then read that partner for the first time, at the snapshot, and no WatchLock covered the row, so the query kept the old name (be19efc8).
  - On the commit ring, a probe took no WatchLocks and marked each table it read beside the driving table instead, so every change to that table reached the query until its next run. With a message moving in every room, each room's query probed and marked the authors table, and every rename reached all 500 queries where logical decoding reached one (db3d9e19).
  - On logical decoding, a probe's reads of its own driving table were recorded nowhere, on the argument that the result holds those rows by key. A group's key names none of its rows. Where the run had stopped at a group's first row (a `max` through an index, a `DISTINCT ON` of one group, a window under `rn <= 2`), the probe after that row went came to one nothing had recorded, and the result stayed as it was once that row went too (the fix that added this lesson).
- **Check:**
  - Each new probe, or new read inside one, does one of three things. It extends the read set (`kyber_decoder_extend`). On the ring, it reads between `KyberWatchBeginQuery` and `ring_probe_watches`, which installs its WatchLocks beside the run's, or where they find no room marks what it read until the query's next run (`ring_delta_note_probed`). Or it sends the turn to a run.
  - A scan the probe's executor began before the recording did locks nothing more on a rescan, and a TID scan locks only the rows it found: those tables are taken whole (`kyber_capture_whole_rels`, `probe_lock_rowless`).
  - Whether a probe's driving rows are recorded is one question, `probe_records_driving`. The probe's own executor, a group's fold, a whole fold, the maps' notes and a family probe all ask it, and a new reader of the driving table does too.
  - What lets a group's rows go unrecorded is that the last run read the driving table to its end, whatever the probe's plan does. `reads_to_end` says so by naming the plan nodes that do: a node it does not name counts as one that may stop, and naming one needs a proof.
  - On the ring, the driving rows a probe reads by key reach the query by the ring's index of its keys (`ring_delta_note_key`), a group's key too, since a change there holds its old row whole and [no filter refuses it](#what-a-runs-watchlocks-cover) for where the run stopped. And its WatchLocks leave the driving tables out: a probe of a partitioned table reads every partition (`probes_partitions`), so they would reach the query with every write to a partition its statement prunes. A secondary probe reads driving rows by a partner's values, and keeps them.
  - On the ring, a commit the probe's snapshot does not show, which wrote before the probe's WatchLocks were installed, reaches the query too: by its frame where the batch read it (`ring_seen_after_probe`), and by the settle step where it is still to come (`ring_probe_settle`).

### Rows a probe reads that the policies hide

A probe that stands a changed row's values in for a table, or reads a table without its policies, evaluates the subscriber's own joins, `WHERE` and sublinks on rows the policies hide from it. The result stays right, since each key's own probe is the statement whole, but how many keys a probe found, and whether it raised an error, are work `kyber.server()` counts for any role.

- **Taught by:** a joined table's image (`image_rte`) and a sublink's lookup (`kyber_sec_probe_stmt`) both dropped the table's policies. A role watching 64 statements, each dividing by zero on a hidden row past a threshold, read the exact value of a column hidden from it from the rerun count after one write by another role. Writing values into a table it owned, read by an `EXISTS` over a table whose policies hid rows from it, a role read how many hidden rows held each value it wrote.
- **Check:** a probe that leaves out a table's policies, or puts the changed row's values in its place, is made only for tables with no `securityQuals` for the query's role (`classify_images`, `classify_sublinks`). The rows that move a kept group keep the policies of their table on the entry that stands for it (`image_rows_rte`), and are run whether or not anything the statement reads changed. Nothing else asks what such a row holds: it names no group (`kyber_delta_guarded`), and a commit is weighed by how many of them it has, not by which groups they would be in.

### What a map says of a row it does not hold

Where the log does not say what a row was, the worker's map of its table does (`DeltaQuery.rows`), and a row the map does not hold is taken as one the query never read: its change reaches no row of the result. So every row the statement's own plan reads goes to its table's map, in a run and in a probe alike, whichever table's change the probe answers.

- **Taught by:**
  - A probe noted a table's rows only where another table had changed, on the argument that a row comes into what a query reads by its own change or by another table's. A sub-select that stops at its first row (an `EXISTS` or `IN` under a nested loop, a `max` or `min` through an index, a `LIMIT 1`) reads on to the next row when the first is deleted: a row of the changed table itself, which no run had returned. Its own deletion then named a row the map did not hold, nothing was probed, and the result stayed as it was until a check repaired it (the fix that added this rule).
- **Check:**
  - `notes_turn` asks for every map the query holds, less those that hold their tables whole (`notes_due`, in `noted.h`). `make check-noted` holds that function, as the worker compiles it, to every set of maps a query can hold, so a new condition goes there and not in `notes_turn`. It needs a proof that covers every plan that stops a scan early, not an argument from which table changed.
  - A probe's turn notes nothing where its driving rows are not recorded and it reads no other table (`probe_records_driving`): its maps hold every row of its groups from the run.
  - Each executor a probe's turn starts whose rows can come into the result reads under `kyber_capture_note`: `kyber_capture_push` starts a capture that notes nothing until asked.
  - A map takes only rows whose keys the read set holds, so that a later change to one always reaches the query and moves it there: those of reads that joined the read set, and of changes handed over, whose keys it learns. So what an abandoned statement noted is thrown away (`notes_turn` starts again), and a map is said to hold its table whole (`NotedMaps.whole`, `maps_whole`) only by one whose reads joined.
  - A test of a statement with a sub-select keeps several rows behind each value the sub-select looks up, and removes them one at a time from the end the scan starts at.

### A row's place past its snapshot

A `ctid` names a row only while a snapshot that shows the row is held. After that, `VACUUM` can give its place to another row, and `TRUNCATE` numbers every place afresh.

- **Taught by:** the sweeper remembers the rows that refused from one sweep to the next. Kept by their place alone, a row written later in a held row's place would have been left out of the delete, and its expiry held back for up to a minute. Designing it found this before it shipped.
- **Check:** anything that keeps a `ctid` past the transaction that read it keeps the row's `xmin` too, and each statement that uses it matches both and repeats the condition the row was chosen by (`retry_held`). A rewrite (`CLUSTER`, `VACUUM FULL`) moves rows and keeps their `xmin`, so that repeated condition is what keeps such a statement right.

### What a run's WatchLocks cover

On the commit ring, a change reaches a query through the WatchLocks its last run took. Postgres takes them only where a scan locks, and some scans read more than they lock.

- **Taught by:**
  - Three changes went unheard and a family's result came out wrong (cfc0de3a):
    - A row the filter refused was updated without touching an index. The lock on its old version is not on its new one.
    - A family's later queries rescan, and a rescan takes no table lock. A TID scan locks only the rows it found.
    - An index scan that found nothing locks the index alone, so its table looked unread.
    - A family's runs were captured as on logical decoding, with no filter and no whole tables, and a hash join came out wrong.
  - The shared table of WatchLocks filled, and a run kept only the locks that fit. Its query heard part of what it read (c01e9e58).
  - A WatchLock is on the row version its run read. A commit to that row sent the query to a run, and the next commit to the row wrote a version no lock was on. The run that showed that commit never named it (7693624d).
  - A `DISTINCT ON` of one group stops its run at the group's first row, and the filter refused every row past it. A probe read on to the next row, whose own deletion the ring's index of keys took to the query and the filter dropped (the fix that added this lesson). A check whose rows shared one heap page did not find it with an index-only scan, which locks the page whole.
- **Check:**
  - A new kind of scan, or a scan run again, says what it locks: rows, pages, the table or nothing (`kyber_capture_whole_rels`).
  - A caller of `KyberWatchCommitRecord` or `KyberWatchAppendRecord` handles -1, which means some locks found no room: the worker hears the run's tables whole (`ring_coarse_hits`), or the probe's (`ring_delta_note_probed`), and `kyber.watch_exec` refuses.
  - A table is compared with a run's tables (`watched_rels`) as the table, never its index.
  - A row the filter refuses keeps its key until the next run wherever the scan could have read it (`hybrid_filter_read`).
  - A filter term that no condition of the scan gives, the statement's own LIMIT watermark (`hybrid_watermark`), holds only while nothing but a run moves the window's last row past it: a row that leaves a full window sends its query to a run. A probe of a group reads past it, so a grouped statement's filters leave it out (`ring_capture_filters`).
  - Until a query's next run takes WatchLocks, every change to a table its last run read names its commit to it (`ring_pending_watch`).

### Rows a subscriber cannot see

The worker weighs a change against a query's read set under no policy, and each rerun or probe it starts delays every other live query in the database, which any role can time with a live query of its own. So which queries a change to a row the subscriber cannot see reaches must not turn on that row's values. Postgres conceals a row by row-level security, a `security_barrier` view or a `SECURITY DEFINER` function, and so does Kyber. It applies a table's policies, those for the role the table is checked as, as conditions of that table's own scan (`process_security_barrier_quals`), while such a view or function restricts what its caller sees by anything it likes: a join, a grouping, a limit, or the caller's own arguments. A plain view conceals nothing, since a function or a cast of the caller's own can run before its condition.

- **Taught by:**
  - A role subscribed 15 statements bounding a column a plpgsql membership policy hid from it (`secret > 1000`, `> 2000`, …), and read from the gaps in a live query of its own table, written every 2 ms, how many of them each hidden write reran: about 2.4 bits of the value per write on a loaded machine, and the exact count on a quiet write. The policy's function gave no term, so the ranges held only the statement's bounds.
  - A policy the observer reads (`owner = current_user`) lost its term past the fourth unique lookup of a nested loop, and past the 64th of any other, where a range is kept without its filter's terms: a join with a list of candidate values said which of them a hidden row held.
  - A `SECURITY DEFINER` function's scans held the bounds its caller passed as arguments.
  - Once those reads were whole, the first probe of a hidden query on the delta path to start the policy function's executor sent its query to a run, and the planner checks the statement's leakproof conditions before the policy, so only a hidden row that passed them did (the fix that added this rule).
  - The decoder presumed a term it could not weigh: an unchanged TOASTed value, or one past TERM_WORK. With `label = current_user` over a label in TOAST, or a policy's long value over a longer label in line, the statement's own bounds decided whether a hidden row's update reached each query. The first fix matched such a range whole when any of its terms was presumed, the statement's too. The subscriber picks the length of a statement's value, which sets where TERM_WORK falls, so the hidden row's length chose which statements its write reached.
  - The commit ring's filter, on a guarded table locked whole, did three such things. On the delta path it noted the key of a hidden row that the scan's index condition (the statement's bound) let in, and a transaction of 100 hidden rows beside one of the subscriber's own sent the query to a run once those keys passed `RING_NOTED_MAX`, exactly when the hidden values passed the bound. It stopped at the first term it could not ask of a row, a policy column in TOAST, so where the statement's bound came first that bound decided. And the frame's candidates, sorted by the statement's equality term, passed over such a row by its value. A policy over an array, compressed in line in a hidden row, refused nothing and left the statement's terms to decide.
- **Check:**
  - A new place that leaves a condition of a scan out of a range, or out of a hybrid filter on the commit ring, tells a guarded scan's state (`st->guard == GUARD_TERMS`, `h->lost`), and that scan reads its table whole (`coarsen`) rather than keep the range.
  - Whether a plan conceals rows is asked of its tables in one way: the role each is checked as (`checked_as`), the policies for that role, and a `security_barrier` view anywhere in the plan's range table (`reads_barrier`). `scan_guard` and `note_hidden` both use it, and a third place would too. A plan Kyber rewrites keeps its views' entries: `flatten_from` leaves a view's own in place, for its permission, and does not flatten one that is a `security_barrier`.
  - A new kind of scan that records ranges takes its guard from `scan_guard` (through `hook_node`), and on the commit ring a guarded scan's table is locked whole (`rel->seq`).
  - A probe of a hidden query whose plan could start an executor of its own is captured from the first (`probe_prepare`).
  - A guarded range is matched whole only on what the subscriber does not choose: a column the table's policies read (`P`, `policy_columns`) that the change leaves out, or that was retyped or dropped, or a term on such a column that is unusable (`guard_unweighable`), or one past TERM_WORK where every other term on those columns holds (`in_some_range`). Its terms on those columns are asked first, and a statement's term on another column only for a row they pass. Each change that could match whole goes to every indexed read set (`guarded_unknown`), so no index leaves a range out by a statement's term. The residual is a fixed size class of a hidden policy value: held out of line in TOAST, past about 2 kB, or in line but past TERM_WORK for the policy's own term. A row of the second class still answers the statement's own terms on the policy's columns.
  - On the commit ring, a guarded filter (`KyberHybridFilter.guarded`) asks a row its policy's terms first (`policy_weigh`), and a row whose policy columns it cannot weigh passes whole and goes to a run (`KYBER_FILTER_PRESUMED`). Nothing weighs a guarded filter's row by part of its terms: `ring_filter_by_part` gates the candidates' screen (`ring_filter_candidates`) and the noting of a refused row's key (`ring_filter_notes`), and a new place that passes over a row by some of a filter's terms goes through one of those.
  - `kybersql/test/hidden.test.ts` holds each shape to the same reruns, probes and delta-path changes whatever the hidden value, and a new shape gets a case there.

### A policy's condition that is not on its scan

Postgres applies a policy as a condition of the table's scan, and the planner says it elsewhere where it can. A scan of a partial index leaves out a condition the index's predicate implies, since every row the index holds passes it. Where the statement fixes the policy's column to a value of its own (`tenant = 2`, under `tenant = current_setting('app.tenant')::int`), the planner leaves the scan the statement's half and compares the two values above it, once (`process_implied_equality`, EXPLAIN's One-Time Filter). What stays on the scan is then the subscriber's own choice.

- **Taught by:** the commit ring's filter was made of what the scan's own node says. Through an index on `(secret) where shown`, under the policy `using (shown)`, it held only the statement's bound on `secret`, so which queries a hidden row's write reached told which bounds its value passed. A role that asked for another tenant's rows was told the same by a result that stayed empty, through a SQL function's query and a shared-plan family too. Logical decoding had both right: a range carries its index's predicate, and a scan that never ran records none.
- **Check:**
  - A place that makes terms of a scan's conditions takes them from everywhere the planner can have put one: the scan, its index condition, a partial index's predicate (`with_predicate`) and the gates above it (`hybrid_scan_shut`). A bitmap scan's recheck condition holds its predicate.
  - A gate that let the run through makes the two halves one condition, and the filter stands. One that did not, or was never asked, leaves a guarded scan no filter: every write to its table reaches the query.
  - A gate's outcome is read from its own state, for each run of a shared-plan family. Whether the scan ever ran is the family's, and says nothing of one member's run.
  - A policy that reads no column of its table stays on the scan (`process_security_barrier_quals`), where it is no term.
  - `kybersql/test/hidden.test.ts` holds each shape to one cost whatever the hidden value, and to a plan whose scan does not say the policy's condition.

## Values and arguments

A `Datum` carries no type, and an argument or field can be NULL or never set. These rules are about checking before reading.

### Arguments and fields that may be unset

Check a value before reading it whenever it may be unset. A SQL argument or a node's argument may be NULL, a runtime scan key may never have been computed, an array pointer may be NULL with a count of zero, and an OID may be invalid.

- **Taught by:**
  - `kyber.subscribe(…, NULL)` dereferenced a NULL text (bc85d80).
  - `CREATE DATABASE … TEMPLATE = DEFAULT` gave the utility hook a NULL argument (435dcda).
  - A BitmapAnd stopped before its later children computed their keys (b9e5f9c).
  - An empty or NULL array left a hash index's scan key unset (76a85a7).
  - A `memcpy` read from a snapshot's NULL `xip` (fdefdf1), and twice more in code since removed: UBSan in the crash hunt's corpus (794924fb).
  - An `as_role` of 0 reached an assertion (1b78820).
  - Dropping a read set took the address of its relation's keys before the guard that a watcher never posted has no relation: UBSan at the end of fuzz seeds on Postgres 19.
  - A flattened view's entry was left with a NULL subquery, as the planner leaves its own. Postgres 14's `range_table_mutator` copies the subquery with no look at whether there is one, and the next rewrite of the query crashed the worker. Later versions pass over it, so only the tests on 14 found it.
- **Check:**
  - A query tree Kyber makes or rewrites is one the parser could have made: a `RTE_SUBQUERY` entry holds a query, an empty one where nothing reads it.
  - Every SQL function argument has `PG_ARGISNULL` or a `STRICT` declaration.
  - A field read through a pointer the guard below it says may be unset (`w->rel`, `w->br`) is read after that guard, not in a declaration above it.
  - Each `DefElem`'s `arg` is tested before `defGetString`.
  - `biss_RuntimeKeysReady` is checked before reading a bitmap index scan's keys.
  - A count is tested before each `memcpy`.
  - Each OID from SQL is tested for validity and existence.

### The type of a Datum

Read a `Datum` only as the type it was made with. Check the descriptor where the value is used, and resolve a pseudo-type to the column's real type.

- **Taught by:**
  - SPI ran two statements through one receiver made for the first, applying its output functions to the second statement's datums. That crashed the server and disclosed a heap pointer (5d3fd82).
  - An operator's `sk_subtype` of `anyenum` or `anyarray` was taken for the type of the value (b9e5f9c).
  - A read set's term named `range_contains_elem(anyrange, anyelement)` on a `numrange` column with an `int8` value. `IsBinaryCoercible` accepts each polymorphic argument alone, so the function read the `int8` as a `numeric` and the backend crashed.
- **Check:**
  - A receiver or cache built from a `TupleDesc` refuses any other descriptor.
  - A type taken from an operator or an opclass is checked with `get_typtype` for `TYPTYPE_PSEUDO`.
  - A function with polymorphic arguments is checked against all its actual types together (`check_generic_type_consistency`), never one argument at a time.

### The version of a row a tuple was formed under

A tuple that `heap_form_tuple` made says which version of its row type it was formed under. From 16.16 and 18.7, Postgres raises an error where a tuple of one version is read by the columns of another. So a tuple kept past the statement that formed it says no version (`flat_copy` in `delta.c`), and what reads it compares the columns themselves.

- **Taught by:** a change's row was formed as it was decoded, and read by the columns its query's plan was made with. `ALTER TABLE … ALTER COLUMN … TYPE` to the same type left those columns the same and the version another, and the worker exited at the next change that carried a long value. Fixed with `test/retyped.test.ts`.
- **Check:**
  - A tuple formed from decoded values and kept for a later batch has its `t_ctid` set invalid.
  - A kept tuple is read only after the columns it was formed by are found to match the reader's (`same_shape`).

### A ring row's layout and the descriptor that reads it

A commit ring frame carries a change's rows as the heap wrote them. A query's filter reads them by the tuple descriptor its last run captured, and the delta path by the one its plan was made with. A rewrite that changes a column's type gives the table another file, whose rows are laid out by the new type, and the query keeps its filter until it runs again, which a lock on any table it reads can put off.

No frame need have said so first. A transaction's locks go before its frame is in the ring, and a rewrite deletes the old file in between, so a writer that waited for the `ALTER` can have its row read before anything says the table changed.

- **Taught by:**
  - A table owner retyped a text column to int while a live query that read it through an index waited to run behind a lock on another table it read. The worker read the rewritten table's new rows by the old descriptor, as text, and stopped at an assertion in `nocachegetattr` on an assertion-enabled build; the server restarted every session.
  - The fix held the filters to their file, and the delta path to what the DDL frames read so far had named. The lookup of the queries that hold a row's key asked neither. One transaction that retyped a text column to `timestamptz` and inserted rows ended the worker with SIGSEGV, release builds too, since a timestamp's bytes read as a text's length put the key up to a gigabyte away. A review found it, and the fix put the delta path under the file as well.
- **Check:**
  - A filter weighs only rows of the file its run read (`ring_filter_fits`), and a delta plan's descriptors read only rows of the files they were found to describe (`kyber_delta_fits`): a change to another file of its table reaches the query whole, and a run answers it. On logical decoding a change comes with its table's own descriptor, and the plan's is held to that one (`kyber_delta_desc_ok`).
  - What says a row may be read is the row's own file, never what the frames before it said.
  - A new place that reads a ring row by a descriptor kept from before compares the change's `relnumber` with the one kept. `kybersql/test/catalog.test.ts` holds the shape for a filter, and `kybersql/test/server.test.ts` for a delta plan, in one transaction and with the row's frame first.

### A column a row says nothing of

`ALTER TABLE … ADD COLUMN … DEFAULT` rewrites no row. One written before it stores nothing for the column, and Postgres reads the value the column was added with from the table's descriptor, which keeps it with the constraints (`constr->missing`, from `pg_attribute.attmissingval`). `CreateTupleDescCopy` leaves the constraints out, and a row read by its copy has NULL there, with no error.

- **Taught by:** on the commit ring, a live query with a condition on such a column kept a row that was deleted or given another key, until something else ran it. Its filter read the column as NULL in the row as it was, so the change met no condition of the query's, or of the policy its role reads the table under. The delta path's descriptors were copied with their constraints, and the filter's without. Logical decoding hands each change over with its table's own descriptor, and had it right.
- **Check:**
  - A descriptor kept to read a table's rows by is copied with `CreateTupleDescCopyConstr`. `CreateTupleDescCopy` is for a result's, whose rows have every column.
  - One kept for each live query leaves out the defaults and the checks (`num_defval`, `num_check`), which no reader of rows needs: their texts doubled what a live query holds, on a table with nine defaults and three checks.
  - `kybersql/test/terms.test.ts` holds the shape, under a statement's condition and a policy's.

### What a TOAST pointer in a change says

Decoding puts a changed value together from its TOAST chunks, so a pointer left in a logged row is a value the change left alone, and the old row, where it was logged whole, holds the value itself. A commit ring frame carries rows as the heap stores them: a pointer there is any value stored out of line, the one the change wrote among them.

- **Taught by:** on the commit ring, a kept `sum(length(body))` took an update that wrote a long text over a short one for no change to it. The new row's pointer read as one left alone, so the state took in the old row's text again, and the total stayed wrong until the group was read anew. The crash hunt's soak found it.
- **Check:**
  - Code that reads a change's new row, and finds a pointer, asks `kyber_change_kept` for the value, or says the change does not hold it. Nothing else takes an old row's value for a new row's.
  - Whoever makes a change says whether its rows are as stored (`kyber_change_make`).
  - `kybersql/test/aggregates.test.ts` moves a value out of line and back under kept aggregates.

### What a classification proved from the catalog

A statement is put on the delta path by facts read from the catalog once: a unique index, a column with no NULL, an operator's class. Each must be a fact about every row, and each is read again when the plan cache analyzes the statement anew.

- **Taught by:** An aggregate with an `ORDER BY` inside went by probe where the ordering's columns held a unique index and were `NOT NULL`. From Postgres 18 a `NOT NULL` added `NOT VALID` sets `attnotnull` over rows nobody checked, and a unique index holds any number of NULLs: two of them tie, and a probe returned an `array_agg` in another order than a run. The index could also be dropped, or the column made nullable, under a statement already classified, and `ORDER BY … USING` an operator of another class tied values the index tells apart. An audit found the first on the commit that added the rule, and the fix took the rest (the observer's `LIMIT` watermark and a window's peers read `attnotnull` the same way).
- **Check:**
  - Nothing reads `attnotnull` for a proof: `kyber_att_never_null` says whether a column holds no NULL.
  - A unique index proves two rows differ under its own equality. Code that sorts or compares by an operator names that operator's class, or takes only the type's default.
  - Every catalog fact a classification read has its line in `driving_unchanged`, with a test that takes the fact away under a watched statement and sees it run.

### Equal values and their bytes

Two values a type's equality calls equal are the same bytes only for the types Kyber lists. A key made from a value's bytes, and an aggregate handed one of several equal values (`min`, `max`, anything read `DISTINCT`), are right only for those. An operator class's claim that a B-tree may deduplicate by its values (`BTEQUALIMAGE_PROC`) is necessary and not enough.

- **Taught by:** Postgres made that claim for `character` until its October 2026 minors, where `'a'` equals `'a  '`, and still makes it for `oidvector`, whose equality ignores the lower bound its output carries. An `oidvector` grouping column delivered one group as two rows. A review caught it before aggregates on the delta path shipped.
- **Check:**
  - Code that takes a value's bytes for its identity, or lets Postgres pick among equal values, asks `kyber_equal_is_identical`, and a type new to its list has an argument for why equal values are identical.
  - An expression with no collation (two that conflict) is refused before its equality is asked.

### Text forms and settings

A value's text form depends on the session's settings and on its encoding. Anything compared or stored as text is made under fixed settings, or kept in binary.

- **Taught by:**
  - With `client_encoding` set in a query's settings, the plugin could not read a term, and a non-ASCII value ended the worker (4911c9c).
  - A date term written under `DateStyle = 'SQL, DMY'` was read back as another date (b9e5f9c).
- **Check:**
  - No text form of a value crosses from one session's settings to another's.
  - A query's settings never change the worker's `client_encoding`.

### Messages any role can log

Any role can log a logical decoding message under any prefix, as `pg_logical_emit_message` is open to `PUBLIC`. Read only a message signed with the server's key, and hold what it names to the transaction that decoding replays.

- **Taught by:** tracked tables' message named its transaction and its tables, unsigned. A role with no rights forged one that reran every live query on a table, and one naming another transaction's id could take that transaction's rows. A review caught it before tracked tables shipped.
- **Check:**
  - The plugin checks a message's MAC (`kyber_track_signed`) before it reads anything else in it, and a forged one changes nothing.
  - A transaction id in a message is held to the one decoding replays (`txn->xid`).

### SQL kyber runs in a caller's session

An event trigger, a trigger or a function of kyber's runs in the session of whoever set it off, as that role, under that session's `search_path`. Postgres resolves an operator by exact match first, through the path, so an unqualified `oid = regclass`, which `pg_catalog` lacks, finds whatever a role made in a schema earlier on the path. Run kyber's own statements under a fixed path, and qualify them.

- **Taught by:** `kyber_check_altered` ran its query with an unqualified `oid = regclass` under the caller's path. A role that could create in `public` made that operator, and the next `ALTER TABLE` a superuser ran made the role a superuser.
- **Check:**
  - Every SPI statement in an event trigger, a trigger or a function a role can call runs between `kyber_fixed_path_begin` and `kyber_fixed_path_end`, with its operators written `OPERATOR(pg_catalog.=)` and its casts to `pg_catalog` types.
  - The surface test (`kybersql/test/surface.test.ts`) shadows each operator kyber's statements use, and runs every DDL that fires kyber's event triggers under that path.

### Rows that name a relation

A row of kyber's that names a table by OID must go when the table goes. After wraparound, the next table to take the OID takes the row's expiry or loss window. Event triggers miss a temporary table dropped at session end, and a `REPEATABLE READ` drop's snapshot misses a row committed while the drop waited.

- **Taught by:** a temporary table's expiry row outlived its session, and a `REPEATABLE READ` drop left a row kyber.expiry committed while it waited. A table that later took the OID had its rows deleted by the sweeper.
- **Check:**
  - Anything that writes such a row, a restore's `INSERT` included (`kyber.check_owner`), refuses a temporary table and holds the table with a lock until it commits.
  - kyber's own reads and writes of these tables use the latest snapshot (`kyber_write_as_owner`), as foreign keys do.

### A relation of kyber's found by name

A preloaded kyber runs in every database, those without the extension among them. There a schema named `kyber`, and what is in it, can be any role's that may create one.

- **Taught by:** `kyber.loss_windows` and `kyber.expirations` were found by name alone, so in a database without kyber its hooks opened whatever had the name. A view or a partitioned table has no table access method to scan it by, and a table's rows and locks held everyone's commands there.
- **Check:**
  - A hook, or anything else that can run where kyber is not created, finds a table of kyber's through `kyber_table`, which returns only the extension's own, before it opens or locks it.
  - `kybersql/test/ddl-guard.test.ts` gives those names to tables, partitioned tables and views in a database without kyber, and writes and alters tables beside them.

### What a row's table must go on being

A row of `kyber.loss_windows` or `kyber.expirations` goes in only for a table that passes a check, and a restore asks it again. DDL can take away what the check asked for. The database then dumps, and its dump does not restore.

- **Taught by:** `ALTER TABLE … SET UNLOGGED` and `ATTACH PARTITION` were let through on a table with a loss window. So were `ALTER TYPE … CASCADE` and `ALTER VIEW … RENAME COLUMN` on one whose rows expire, since the check after DDL was an event trigger on the tag `ALTER TABLE`, and every command under `session_replication_role = replica`. The restore of each failed at the row.
- **Check:**
  - What a row's insert refuses is a `kyber_refuses_…` function, and `check_touched` (`guard.c`) asks it after DDL. A requirement a restore's row cannot meet yet is one of its own, held to only where the command took it away.
  - What DDL reached comes from `object_access_hook`, never from a list of command tags. Postgres before 17 tells it nothing of `FORCE ROW LEVEL SECURITY`: for a catalog field a new requirement reads, find what changes it in every supported version, and whether it calls the hook.
  - A command can run others inside it: an event trigger's, or a function's in a `USING`. The end of one settles only what it reached (`level`). Settling all of it took an `ALTER TABLE`'s own table off the list before its change, and on Postgres 14 to 16 `FORCE ROW LEVEL SECURITY` went through beside anyone's `ddl_command_start` trigger that ran a `SET LOCAL`.
  - What is noted of a table before a command is true only while nothing else can change it. Read before the command's lock, a transaction it waits for can change it, and a savepoint's rollback takes it back. Either way `ALTER TABLE t ADD COLUMN` deleted a live expiry, whose column another by the same name had replaced. So a column's number is read under the lock (`touch`), and a rollback drops what its subtransaction noted (`guard_subxact_callback`). What the check writes belongs to the subtransaction it runs in, so nothing noted waits past a `SAVEPOINT`.
  - A role can always drop what is its own. `DROP DOMAIN … CASCADE` takes a coalesced table's key with it, and the table can be another role's, which alone can end the row. Only a requirement that a restore checks may refuse a role that does not own the table.
  - A call that ends a row goes through `kyber_check_ending`, preloaded or not: the refusal's hint says to run it, so it asks nothing of the table but its owner, and refuses kyber's own. Without that last, `kyber.expiry('kyber.proxies', null)` kept every lapsed proxy.
  - A new requirement, or a new table of kyber's that names one, gets its rows in `kybersql/test/ddl-guard.test.ts`, whose dump restores what every command left.

### Functions a lock-down grants

The usual lock-down grants `EXECUTE` on every function in the schema, so a function's `REVOKE ... FROM PUBLIC` keeps no role out. A function that makes a replication slot or changes state shared with other roles checks its caller's attributes itself.

- **Taught by:** `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA kyber TO app` handed out `kyber.logical_init`, so a role without `REPLICATION` made a slot. Its read sets then told it whether new rows of a table it could not read matched values it chose. `kyber.watch_exec` ran as any role whose privileges its caller had, rather than a role it could `SET ROLE` to.
- **Check:**
  - Every function of kyber-proxy's (the logical bridge, the ring, its watches) calls `require_replication` itself, a slot's too.
  - A function that runs as another role checks `kyber_may_act_as`, as `kyber.subscribe` does.

### Grants on kyber's tables

A grant on one of kyber's tables reaches further than the table. `REFERENCES` lets a role hang a foreign key and triggers on its rows. Those run inside whatever deletes a referenced row, in that session.

- **Taught by:** `REFERENCES (id)` on `kyber.connections` was granted to `PUBLIC`. A role's child table pinned another role's connection open, and a cascade trigger ran in the victim's `kyber.close_connection`, where it changed the victim's `search_path`.
- **Taught by:** the first fix granted it to the role that owned the database at install. In a database made from a template the app's role held nothing and could make no presence table, and after a change of owner the old one still held it.
- **Check:**
  - A grant to `PUBLIC` on a table of kyber's is `SELECT` on columns any role may read, or `INSERT` behind `kyber.check_owner`, and nothing else.
  - A grant meant for the database's owner names `pg_database_owner`, never the role that owns it now.
  - An update script that takes a grant back names what the grant left behind: a foreign key made before still cascades.
  - The code a close runs, a referencing table's key and triggers, is of roles the database's owner chose, and the docs say so.

### Foreign keys onto kyber's tables

Postgres checks each row written to a referencing table by reading the referenced table as that table's owner, with the row's value cast to the referenced column's type where the two differ. A cast from a type a role made is that role's function, so a foreign key onto a superuser's table runs it as the superuser, on every row the role writes. A domain over the referenced type needs no cast: Postgres reads it as its base type, and the domain's checks run as a value is written, as its writer.

- **Taught by:** the database's owner made an enum, an implicit cast from it to `uuid`, and a table whose enum column referenced `kyber.proxies (id)`. Each row it inserted ran the cast as the superuser who owned `kyber.proxies`.
- **Check:**
  - Every foreign key onto a table of kyber's takes a column of the referenced column's type, or of a domain over it, compared by that type's own equality. `references.c` holds each key to this as Postgres makes it (`OAT_POST_CREATE`), which every way of making one goes through, `ALTER COLUMN TYPE` and a partition's copy of its parent's keys included.
  - Without the preload, a session loads kyber only when something calls a function of kyber's. A check that must hold in every session is installed in `_PG_init` whether or not kyber is preloaded, and something loads kyber before the command it checks: here the event trigger `kyber_check_references`, at the start of any DDL command, under `session_replication_role = replica` too.
  - An update from a version that lacked a check runs it over what is there already, and refuses (`kyber.check_existing_references`).

### Writes applied as their writer

A write held for later and applied as its writer is checked against the writer's privileges and policies only when it is applied. One writer's write must never stand in for another's.

- **Taught by:**
  - A coalesced table kept the newest write for each key, whoever made it. A tenant's write to another tenant's key, which its policy refused when applied, replaced the write the key's owner had committed. That write never landed.
  - A write kept for a later try was tried again after the writes that had come since. One writer's older write to a key landed over another's newer one.
- **Check:**
  - A write supersedes another only when both have the same role and the same settings (`same_writer`).
  - A write waits for the one before it of its key, by whatever the key's type calls equal (`chain_writes`).

## The worker's session

The worker is one Postgres session shared by every subscriber, and it holds a replication slot. A subscriber's statement therefore runs in a process with powers and state that its own backend lacks.

### Functions called for a query outside its run

The plugin and the worker's own code run as the worker, under the server's settings. A function called there on a query's values gives the query's answer only if no setting changes it, so call only immutable functions there.

- **Taught by:** the plugin called a range's operator in the worker's session. A `timestamptz` compared with a `date` is a stable operator that reads `TimeZone`: under the server's zone it left out rows the query's zone let in, and those inserts never reached the query (6cf5f63).
- **Check:**
  - Every function the plugin calls is `PROVOLATILE_IMMUTABLE` (`callable_term`), and the capture leaves a term on any other out of its range (`record_range`).
  - A new evaluation outside a rerun (a comparison, a sort, a cast) uses immutable functions only, or runs under the query's role and settings.

### Code a value's type runs

Postgres's own functions run a user's code for a value's type with no node of the plan to name it: a domain's check as a value is made, a type's cast to json, a range's canonical and difference functions, a base type's input and comparison. One answer says whether a plan can run code of the database's own, and every rule that turns on it reads that answer: whether a setting is the run's own (`session_fixed`), whether another identity's turn can follow with no rollback (`kyber_plan_shares_a_run`), and whether a table's shape reaches a body the run called (`calls_bodies`).

- **Taught by:** each rule kept its own list of what could run such code, and the lists drifted. A type's code counted where a setting is read between two rows and not where identities share a run, so a composite's domain check under `jsonb_populate_record`, a composite column of XMLTABLE and an enum's cast under `to_json` each ran in a family, and what one identity's turn set reached the next's rows. A domain was looked for one level into a type, and a parameter's type by a third rule in the worker.
- **Check:**
  - A new way for a run to call code goes into the plan's walk (`PlanCalls`) or into `type_code`, never into one flag's own condition.
  - Whatever is asked of what a type holds is asked through `walk_type`.
  - A function of Postgres's own that finds code for a type by itself, as `to_json` finds a cast, adds that code to `type_code`.
  - A function a type runs counts unless it is in C or internal. Who can attach one says less: PL/Tcl compiles a range's canonical function for any role, and a function's owner can replace a C body in PL/pgSQL. Of a type's operator classes only its defaults are asked. A class an index or `ORDER BY … USING` names is not counted, and a default class made only of functions its family already holds changes no verdict until the plan is made again, since `pg_opclass` has no callback here. Both take a superuser, which is the limit of the rule and not a reason the code is safe.
  - A value is made by every node but those that only hand one on (`hands_on`). A function of Postgres's own that makes a value of a type its result does not name, as `jsonb_populate_record_valid` and `record_in` do, goes into `note_makers`.
  - The parser makes a literal's value, and the planner can fold its node away: `statement_folds` gives each identity a plan of its own for one.
  - A verdict read from the catalog holds only as of the invalidations taken in (`verdict_epoch`). The plan cache keeps a plan through a new cast, a send function given to a type and the new language of a function no node names, so the plan's lifetime is not the verdict's. Every message the worker hears moves it. Sorting a temporary table's messages from the rest was built and measured, and bought nothing.

### What a login brings a process of kyber's own

A background process logs in as any session does, as the bootstrap superuser, and takes what `ALTER SYSTEM`, `ALTER DATABASE … SET` and that role's `ALTER ROLE … SET` give: settings their owner chose for clients. What a process's own work needs is set before it connects, with `PGC_S_OVERRIDE`, as autovacuum sets its own. No login's value, reload or `RESET` takes the place of one set so. A value set after the connection is a list of what someone thought of, applied once the login has already run under the rest.

- **Taught by:**
  - `ALTER DATABASE … SET default_transaction_read_only = on`, for a database whose clients should only read, stopped every expiry in it, and dropped every coalesced write, though each had been acknowledged. The sweeper put a few settings back after its login, and this was not one of them.
  - A sweep of every setting then found three more. `row_security = off` dropped each coalesced write under a policy. Under `session_replication_role = replica` an expired row went without its cascade or its triggers, and left the rows that referenced it. With `lock_timeout` set for the server, a live worker could not wait for the transactions open as it made its slot, and no live query started.
  - A run applies its role's settings with a `SET`, where a login passes over a value that no longer holds. `temp_tablespaces` is an error in a `SET` and not at a login, so naming one that was gone failed every live query in the database.
  - The sweeper's own `lock_timeout`, a second, was first pinned before its login too, and the login waits for the database's lock. Of two `CREATE DATABASE … TEMPLATE` of one database that overlapped, the first let its sweeper go and the second still held the lock: the sweeper gave up, and no other was started.
  - With `default_transaction_isolation = serializable`, read-only and deferrable set for the server, a transaction's snapshot waits until no serializable one that writes is open. The launcher took one to ask every database for work, so a long transaction anywhere kept a sweeper from every database.
- **Check:**
  - A new background process connects through `kyber_connect`, and nothing else calls `BackgroundWorkerInitializeConnection`.
  - A setting its work cannot do without is pinned before that call, with the reason beside it. Any other stays the database's: a user's trigger reads it, `default_transaction_isolation` included.
  - A process that runs no one else's code pins `default_transaction_isolation` too, as autovacuum does.
  - A limit on what its work may wait for is set after that call, still with `PGC_S_OVERRIDE`. Connecting waits as long as it takes.
  - One pinned in the live worker is one a run may not ask about (`held_by_worker`), and so is one a run is set to something other than its subscriber's text, as `temp_tablespaces` is without a tablespace that is gone. A run gets every other from its role and its subscriber.
  - `test/login-settings.test.ts` puts every setting `pg_settings` lists at other values, for a database and for the server. One that takes text needs its values added to that test.

### Role changes

Undo a role change in the reverse order of making it: restore the user and security context set for a rerun before setting the session user back.

- **Taught by:** the worker set the session user back while `SECURITY_LOCAL_USERID_CHANGE` was still in force, and assertion builds ended the worker after every rerun (f15867f).
- **Check:**
  - Each `SetUserIdAndSecContext` is restored before any `SetSessionAuthorization`.
  - Run an assertion build.

### What a role's code leaves in a shared session

The sweeper is one session that every role of its database shares: a coalesced write runs its writer's triggers there, and expiry its table owner's. Run a role's code as that role's session too, at a settings nest level of its own that its end rolls back, and reset after it what no rollback undoes.

- **Taught by:**
  - The sweeper ended each role's nest level with `AtEOXact_GUC(true, …)`, which merges its settings into the session. A trigger's `SET timezone`, `set_config(…, false)` or `SET default_transaction_read_only` reached the next role's writes, and the last dropped every later write in the database. A session advisory lock and a `setseed` stayed as well. `session_user` and `is_superuser` read the bootstrap superuser, so a policy on `session_user` passed a coalesced write that it refused as a direct one.
  - A trigger's `SET CONSTRAINTS ALL DEFERRED` lasted for the rest of the transaction. Postgres refuses a deferred trigger in a security-restricted operation, so the next role's write to a table with a deferrable foreign key was dropped.
- **Check:**
  - A role's code in the sweeper runs between `kyber_role_scope_begin` and `kyber_role_scope_end`, and an error path calls `kyber_role_leftovers` after its rollback.
  - `AtEOXact_GUC(true, …)` never ends a role's nest level.
  - Constraints are immediate again before each statement that runs a role's code (`kyber_box_next`), and no transaction holds the work of two owners of tables.
  - Any new place where a role's code runs in a session shared with other roles undoes settings with `AtEOXact_GUC(false, …)` or a rollback, and resets session advisory locks and the seed.

### A process that runs every role's code must outlive it, and end when asked

A cancel is an error, and PL/pgSQL catches it (`exception when query_canceled`). `exit_on_error` and `transaction_timeout` are settings any role may make, and each ends the session. So code in a shared process can refuse to end, or end the process for every other role.

- **Taught by:**
  - The sweeper's SIGTERM handler sent itself a cancel, to finish its coalesced writes first. A trigger that caught it in a loop kept the sweeper for good: `pg_terminate_backend` and `DROP DATABASE … WITH (FORCE)` failed, a fast shutdown timed out, and the next sweeper met the same row after a restart.
  - A trigger that set `exit_on_error` and raised ended the sweeper, with no note for the next one. Expiry stopped for every role of the database, and one such coalesced write ended a new sweeper every 5 ms.
  - The timer behind the cancel ran from a fixed time, and took a stalled disk for code that ignored its cancel. Postgres takes no interrupt during a read or a write, or while it waits for a lightweight lock. With the file system frozen for 4 s, the sweeper ended, dropped the coalesced write it was on, and left its owner's others waiting for a minute, then two.
- **Check:**
  - A process that runs roles' code fixes both settings for its life (`kyber_settings_may_end_session`), and a run in a client's session fixes them while it lasts. A setting a later Postgres adds that ends a session goes in that list.
  - The cancel that ends such code is sent again at each of its subtransactions' rollbacks (`resend_cancel`, `resend_limits_cancel`), as a handler looks for one before its first statement.
  - Behind the cancel is a timer that ends the process, for code that looks for no interrupt, or that catches each without a handler of PL/pgSQL's. Its handler asks `kyber_grace_over` first, which counts from the cancel's arrival and starts again while Postgres itself takes no interrupt.
  - What ends the process inside a role's code is counted against that role: the sweeper rests the table's owner (`rest_owner`), and the worker refuses the query (`note_session_ended`).
  - What such a process had taken out of shared memory goes back at its exit (`kyber_coalesce_abandon`).
  - A test of what comes after such an end turns the first two off, in a build with `-DKYBER_FAULTS` (`kyber.end_faults`).

### What one role may take of a shared process's time

Limit a role's work by whose it is, the owner of the table it is for, and not by statement, table or write: a role can have any number of those.

- **Taught by:**
  - Each table had a turn of 2 s in a sweep. One role's 40 tables, each with one row whose trigger slept 0.9 s, held every other role's expired rows and coalesced writes back for 35 s at each sweep.
  - Coalesced writes that failed with an error that passes went back to the head of the queue, and took all of the next turn. No other role's write landed while they failed, and `DROP DATABASE … WITH (FORCE)` gave up waiting for the sweeper.
- **Check:**
  - Work a role causes in the sweeper runs in a turn of the owner's (`kyber_turn_begin`), through `kyber_box_run`. One that uses its share up goes after every other (`make_late`).
  - What is tried again waits longer each time, and is tried after what was never tried.
  - A wait for a lock in a shared process is bounded by what the rest of it can wait.

### Every database has its turn at a fixed number of places

Where work can outnumber the processes that do it, a place is lent, and given up while another waits. A process that keeps its place for as long as it has work leaves nothing to whoever came too late for one, for good. What a process knows and the next one needs then outlives it.

- **Taught by:**
  - A sweeper kept its place while its database had expirations. With 40 databases and 32 places, 8 were never swept: their rows stayed past their time, and their coalesced writes stayed in memory. Too low a `max_worker_processes` did the same below 32. The server logged that a database had no sweeper, and nothing else changed.
  - A database's queue of coalesced writes was one of `kyber.max_databases` places too, so a commit failed for want of one while as many other databases had writes waiting. The review of the turns found it before they shipped.
  - A commit asks for a sweeper only when its write is due first in its database's queue, so one request lost kept every later write waiting too. The review lost one two ways: to a launcher refused a worker just then, and to more databases asking at once than there was room to note.
  - The first turns handed on the last 16 lines logged and nothing of the rest, so 60 tables that refused were logged at every turn, 3 MB in 45 s.
  - The owners whose rows are slow take turns, and a turn has the time to find one owner's. The first turns handed on nothing of that, and the review saw one owner's go before every other's. Handing on whose was last was not enough: while the row found ran its two turns, the other owner's was found and forgotten, and up to six of one owner's went in a row. The row that waits is handed on too, and the late owner whose turn was last.
  - `PREPARE TRANSACTION` ends a transaction for its backend, which forgets what it noted for its commit. `COMMIT PREPARED` is another transaction, of any session, and asked for no sweeper, so a first expiry set up that way was never swept.
  - A sweeper took a commit's request as it woke, and swept only at its next interval. Asked for its place in between, it left without the sweep, and the request was gone: a database's first expiry was swept at its next coalesced write, or never.
  - A commit's callback runs before the commit tells other processes which catalog rows it changed. The launcher it woke read the old row from its cache, took a database that was a template no more for one still, and forgot it. Read by an index instead, the launcher ended at each start of the server: with no database, it has no index until the shared catalogs' relcache file is written.
  - The first turns handed on one time before which nothing was logged, in place of a time for each message. A refused row's line then hid that a coalesced write of another table was dropped. The coalesced writes' tests caught it before turns shipped.
- **Check:**
  - `kybersql/test/sweepers.test.ts` holds each database's lateness to a bound, with more of them than places, by either limit.
  - A process asked for its place finishes a whole round first, so a turn always gets something done, and starts from a table no rule picks, so the same ones are not cut each time.
  - For each static a sweeper keeps from one round to the next, say who has it after a turn: the next sweeper through `SweepNotes` or `LongDelete`, or nobody, as the next finds it again within its turn. Where the notes have room for some of it, say what the next does about the rest.
  - A request wakes the launcher and carries nothing it cannot read again: which databases have coalesced writes, and when they are due, is read from the queues at each look (`take_in`), and work that only a commit knows of is looked for in every database after an overflow (`rescan_at`).
  - What a transaction notes for its commit, `COMMIT PREPARED` looks up again (`database_expires`): after `AcceptInvalidationMessages`, by a snapshot and locks that wait for nothing, as the transaction is committed.
  - What takes a request does the work before it can end, or leaves the request where the next finds it: a sweeper clears `wanted` as a sweep begins, and nowhere else.
  - A place a commit claims is one of as many as there can be claimants (`find_queue`), not as there are processes.
  - What a process woken by a commit's callback reads of the catalogs, it reads by a scan and not from its cache (`database_takes_sweeper`), and by an index only once `criticalSharedRelcachesBuilt`.
  - What limits a log line names what the line is about (`kyber_sweeper_log_due`).
  - A process that ends for want of work decides so under the lock a commit asks under (`launcher_done`, `want_sweeper`), so that no request falls between the two.

### Every kind of waiting query leads a batch in its turn

A batch ends at its time, so only what it begins with is sure to run in it. So the kinds of waiting query take turns to begin one, and within a kind a query that has had its turn goes behind the others. An exception for one kind over another starves a third: the rule is one function (`turn_leads`), with no flag for a pair of them. A wait that lets one kind go ahead ends where that kind has no query: a new query once waited out its 50 ms behind an expensive one that had just run, and so waited for its next run too.

- **Taught by:** four rules that each said which of two kinds goes first. Together they left three ways to wait for good, all in 0.3.0:
  - A query whose run came to nothing, the catalog having changed under it, led the next batch ahead of every other. While `ALTER TABLE` came every 20 ms, a slow server put some query back in every batch, so a new live query never had its first run. The database's position waits for a first run, so no `sync` or `awaitTxId` there ended either. The crash hunt's slowest runners found it, as a wait of 30 s.
  - A query put back kept its place at the head of the queue. Where every waiting query was expensive, each batch then began with that one, and since an expensive query had led the last batch, none that had waited led the next. One function replaced over and over left every other expensive query without a run, at `kyber.rerun_max_share` 100. It passed for a slow machine until the test that met it was run hundreds of times over with the worker logging its batches.
  - Slow first runs and expensive queries led in turn, and no batch was left for a cheap query. A model of the old rules found this one, and a server showed it: with a new subscription every 170 ms, a cheap query's commit was not shown in 40 s.
- **Check:**
  - `make check-turns` holds `turn_leads`, as the worker compiles it, to every order of batches a few queries can make, and says within how many batches each has its turn. A change to which kind goes first goes in `turns.h`. A change to what counts as a turn, or to how `run_batch` lists the kinds, goes in the model (`test/turns.c`) too: counting a query that was only passed over broke the rule there first.
  - `kybersql/test/batch-catalog.test.ts` and `kybersql/test/limits.test.ts` hold the worker to it, each kind waiting behind the others.
  - A wait that times out on a slow machine is read as a query that never had its turn, until the log says it had one.

### A turn that is cut leaves the next one less to do

Work that does not fit its turn is thrown away when the turn is cut. Done the same way again, it never ends, however many turns it gets. Each statement in a turn either keeps what it did, or is tried smaller next time, and none needs more than a turn before its first row.

- **Taught by:**
  - A delete of all a table's expired rows was cut at its turn's end and tried again whole. Past about three million rows it never went.
  - What went on from there read 1,000 rows at a time in an order that made Postgres sort the whole backlog for each read. A million rows took a minute in place of a second.
  - The pass that goes around locked rows sorted the backlog too, was cut each time, and kept its place. One locked row held back a million others.
- **Check:**
  - After a cut, the next turn does less or goes on from where it was (`SWEPT_CUT` in `halve`, `delete_expired` and `pass_locked`).
  - A read of many rows is a cursor whose plan is kept to an index (`read_call`), so no sort, hash or scan of the whole table comes before its first row, whatever the table's statistics say.
  - The test has as many rows as take several turns, a locked one and a slow one among them.

### A function refused by name

A refusal by function OID covers every way a plan can call that function: a call, an operator, and a support function. Any role may create an operator on any function.

- **Taught by:** `unobserved_call`, `moving_call` and `session_refusal` read a plan's calls but not its operators, so an operator on `pg_sleep` slept in the worker, and one on `current_setting` read `application_name`.
- **Check:** a new refusal reads `c.funcs`, `c.opfuncs` and `c.support`, in `plan_refusal` and in `kyber_plan_refused_call`.

### What the worker keeps for its life

Hold a value the worker keeps for good to the same bound whatever supplies it: the subscriber's settings, a role's or database's settings (any role may `ALTER ROLE … SET` for itself), or a function's body.

- **Taught by:** `zone_refusal` held a subscriber's `TimeZone` to the zones Postgres knows by name, but a role's own `TimeZone` was applied before it at every run, even where the subscriber's replaced it. 600 POSIX zones grew the worker by 14 MB, until its budget recycled it and every live query in the database.
- **Check:** a new limit on a subscriber's value also covers `apply_role_settings`, and any other path that sets the same thing.

### Entering a run

A flag that says the session is inside a run is saved at each entry and restored at its exit, never cleared, and each of kyber's own SQL functions that a run could reach refuses inside one.

- **Taught by:** `kyber.watch_exec` set `session_rerun`, but `refuse_in_worker` read only whether the process was a worker, so `kyber.next` waited inside a run. A nested `kyber.watch_exec` cleared the flag for the rest of the outer run.
- **Check:**
  - A new SQL function of kyber's calls `kyber_refuse_in_worker()`, unless a run may call it.
  - `kyber_session_run_begin` and `kyber_session_run_end` nest.

### Rights checked before a commit

A privilege checked in a caller's transaction holds only until that transaction commits, and the worker takes the caller's request after it. Check again where the worker makes the subscription, with the catalog as the worker sees it then, by the one rule every later check uses.

- **Taught by:** `kyber.subscribe` checked its caller's membership in the role, and its `EXECUTE` by being called, in the caller's transaction. A revoke that committed before the caller's commit reached the worker as a role change while no query was there to flag, so the live query ran as the revoked role, and delivered its rows, until some later role change anywhere in the cluster.
- **Check:**
  - The worker holds every subscription to `subscription_refusal` as it takes the request (`read_requests`) and after every role or grant change it hears of (`recheck_subscribers`). A new way for a subscription to join a query goes through the first.
  - A check made in a caller's session is a courtesy to that caller, never the one that counts.

### A request the worker reads

A request the worker reads is in one of two places: the shared room clients' requests pass through, or, on a standby, the worker's own copy of one it holds until replay reaches its position (`hold_request`). Each is freed its own way.

- **Taught by:** the refusal `subscription_refusal` added freed its request as a shared one. A held copy has no shared room, so `dsa_free` of an invalid pointer crashed a standby's worker, and with it the standby, whenever a revoke or a dropped role reached a subscription that was waiting for replay.
- **Check:** `read_requests` is done with every request, taken or refused, through `done_request`, and refuses through `refuse_request`. `free_request` asserts its request is in the shared room.

### One way into a run

Every run of a live query, the worker's and one in an ordinary session, enters as the worker enters its own: as the query's role and its session too, with the settings a login of that role takes and then the subscriber's, under the run's limits. A run that sets only the current user reads the caller's session user and `is_superuser`, which a policy may ask.

- **Taught by:** `kyber.watch_exec` set the current user and the subscriber's settings alone. Under a superuser connection, `current_setting('is_superuser')` read `on`, so a policy that asked it showed a role every row; the role's `ALTER ROLE … SET` was never applied; and with no `kyber.rerun_timeout` one client's slow runs held every executor of kyber-proxy for 51 s.
- **Check:**
  - A run enters through `enter_role`, `apply_settings` and `run_timeout`, in the worker, or through `kyber_session_run_begin`, which uses them, in an ordinary session. Never `SetUserIdAndSecContext` alone.
  - A run in an ordinary session puts back what it armed: the statement's own timeout, `LockTimeout`, the session user.
  - `apply_settings` sets a subscriber's settings after the run has entered its role, so Postgres judges each as that role's `SET LOCAL` and refuses, with a reason, a limit the role may not lift and `role` or `session_authorization`. It skips only what would reach past the run (`setting_stays_the_sessions`). Dropping a setting silently instead loses a refusal a test expects, and a setting such as `kyber.qual_capture` that a role may make.

### The worker's replication slot

Some Postgres functions assert that the process holds no replication slot, or take one. User SQL must not reach them in the worker by any path: a plan's expressions, a PL/pgSQL expression, or an aggregate's support functions.

- **Taught by:**
  - `pg_replication_slot_advance` and the `pg_logical_slot_*` functions failed an assertion, and a role with REPLICATION could take the worker's slot (752ec01).
  - An aggregate's final function could still reach them (180ec70).
- **Check:** each new way for SQL to call a function in the worker goes through `kyber_plan_refused_call`'s walk, aggregates' support functions included.

### WAL reads

Read only WAL that is known to be flushed, or flush it first. The page reader `read_local_xlog_page` sleeps until someone else flushes the rest of a record.

- **Taught by:**
  - Decoding entered a record whose open transaction belonged to the very client waiting on the worker, and slept for up to 15 s (7be9d0b).
  - A page read from the WAL buffers (`WALReadFromBuffers`) in a new segment moved the reader's segment number but left the last segment's file open, so the next page read from a file came from the wrong segment, and decoding failed with "unexpected pageaddr" at every segment switch. A test that switches segments caught it before it shipped.
- **Check:**
  - Each new read up to a position says who flushed the WAL up to it.
  - A page handed to the reader from anywhere but `WALRead` leaves its open file matching the segment that page is in.

### Executor rewinds

A rescan through `ExecReScan` works out again only what depends on a changed parameter. An InitPlan with no parameter of its own, a function in `FROM` and a `WITH` query all keep their last values. So does state an expression holds outside any plan node: a hashed sub-select's table belongs to its expression, and expressions that are copies of one sub-select share the plan whose changed parameter says to build it again. The worker's mark is a parameter in no plan's `allParam`, so a node's rescan cannot put it back on a plan a first copy has cleared, as it would a parameter that really changed.

- **Taught by:**
  - A family's runs returned the previous query's rows (9f9ff59).
  - Under a policy's `team in (select …)` on a partitioned table, each partition's scan held a copy of the sub-select. The first copy asked rebuilt its table and cleared the shared plan's mark, and the other partitions filtered the next identity's rows by the last one's teams. Postgres's own fix for copies (5b730e81fb, in the minor releases of November 2026) gives each copy a flag, set as its node is rescanned while the plan under it is still marked: a node rescanned after the first copy rebuilt finds no mark, so the flag does not help a rescan the worker forces.
  - The executor makes copies of its own, which no walk of the plan finds: an Agg compiles its aggregates' arguments and FILTERs once for each phase of its grouping sets, and again when its hash table spills. On a Postgres without 5b730e81fb, a hashed sub-select in an aggregate's FILTER kept one identity's table for the next query in the family, and an identity's live result counted rows by another identity's private rows.
- **Check:**
  - Code that runs one executor state again for another query marks every InitPlan as stale, and leaves out plans with a function in `FROM`, a `WITH` query or a Gather, which hands its workers the parameters once, as they start (`kyber_plan_probes_alone`).
  - A plan in which two expressions hash one sub-select runs for one query alone (`kyber_plan_shares_a_run`), and a verdict is asked of the plan the executor runs, never of another plan of the same statement (the batch probe's). An executor state is asked too, before it runs for a query that is not the one it last ran for (`executor_hashes_twice`): every `SubPlanState` is on its parent's `subPlan` list, so two over one hashed plan are found wherever the copies came from. New executor state kept by an expression, not by a plan node, needs the same question: what tells each copy to start over.

### What another extension's hooks are handed

Every executor kyber starts goes through the hooks of whatever else the server preloads. What it is started with is valid to read and to copy as it stands then, not as it will stand by its first run.

- **Taught by:** a probe starts one executor for every key of a batch, and started it with key parameters marked not null over no value, to be bound later. pgaudit's hook copies a statement's parameters. A text or uuid key was read at address 0, which ended the worker and restarted the server on about every commit while the query was live. Supabase's image preloads pgaudit.
- **Check:**
  - A parameter with no value yet is null.
  - A build with `-DKYBER_FAULTS` or assertions copies the parameters at each start (`kyber_ExecutorStart`), so every test that starts an executor covers it.

### Queries that share an executor state

Queries of one kept plan run one after another on one executor state, in one subtransaction or settings nest level, and differ only in what the plan's key leaves out: their parameters and the values of their placeholder settings. Before each query's turn, set everything that query differs in from the query's own fields, never from places or counts worked out on another query.

- **Taught by:** the family's placeholder settings were set at the places they held in the first query's settings, read in each other query's. The key leaves `kyber.throttle` out, so two queries of one plan can hold their settings in different orders: one identity ran with another's `app.user` and was delivered that identity's rows, and a place past the end of a shorter array crashed the worker, which any role that can subscribe could do on purpose.
- **Check:**
  - Code that moves an executor state from one query to the next reads each query's settings and parameters from that query (`apply_identity`), and treats any difference from the first query beyond what the key leaves out as an error, after which the query runs alone.
  - A setting a key leaves out (`statement_key`) is one that cannot change the plan or what a run returns, or is set again for every query.

### SQL signatures and the library

A C function may read only the arguments its SQL declaration passes. So the install script of a released version, one published as a GitHub Release or on PGXN, is never edited in place: a changed signature is a new version with an upgrade script. A version nobody has installed has no declaration to keep, and its script changes in place.

- **Taught by:** the 0.1.0 script was changed in place, so the new library read `fcinfo` arguments past those an existing install passed. A review caught it before any release.
- **Check:**
  - A diff to `sql/kyber--*.sql` that changes a signature of a released version adds a version.
  - `PG_NARGS()` guards any optional trailing argument.
  - An update script drops no function a released version declared, for a drop takes its grants, and so undoes a lock-down, and fails where a view calls it. `CREATE OR REPLACE` adds no argument, so a new one is a function of its own beside the old, which asks for `EXECUTE` on the old (`kyber_declare_expiry`): a new function starts with `EXECUTE` for every role. `lockdown.test.ts` updates from every release's script and compares each function's grants.
  - A function that returns a row builds it from the declared row type (`get_call_result_type`), so a library newer than a database's declaration returns the columns that declaration names.

### The server patch's functions and the library

The extension calls the patched server's functions by name, and the linker checks nothing but the name. So a function `patches/postgres-18-kyber-core.patch` exports never changes its arguments, or what they mean, under the name a released patch gave it: the changed one takes a new name.

- **Taught by:** `KyberWatchBeginRecord` gained an argument in the middle. A library built for the older patch still loaded on the new server, where it passed a database as the query's number and left the database to chance, so its live queries' WatchLocks stood for nothing. It is `KyberWatchBeginQuery` now, and the older library fails to load.
- **Check:**
  - Compare the patch's `extern` lines with the last release's: `git show v<version>:patches/postgres-18-kyber-core.patch`. A changed one has a new name, or at least one function every older library calls does.
  - A library built for this patch asks at compile time for what only this patch has (`core.h`), and runs on logical decoding without it.
