/*
 * core.h: whether this build has a patched Postgres's commit ring to use (HAVE_KYBER_CORE), and its headers. Only the
 * patch this release carries counts, whose WatchLocks belong to instances (KyberWatchJoin) and whose ring keeps each
 * session's want apart (KyberRingSessionWant): a server built from an older patch runs live queries by logical
 * decoding, as a stock one does.
 */
#ifndef KYBER_CORE_H
#define KYBER_CORE_H

#if defined(__has_include)
#if __has_include("access/kyber_ring.h") && __has_include("storage/kyber_watch.h")
#include "access/kyber_ring.h"
#include "storage/kyber_watch.h"
#endif
#endif

#if defined(KYBER_WATCH_REGISTRANTS) && defined(KYBER_RING_SESSIONS)
#define HAVE_KYBER_CORE 1
/* Whether a delta plan's descriptor of a table describes a row of the ring, by the file it was written to (delta.c). */
struct DeltaPlan;
extern bool kyber_delta_fits(struct DeltaPlan *plan, int sec_idx, Oid relid, Oid file);
#else
#define HAVE_KYBER_CORE 0
#endif

#endif							/* KYBER_CORE_H */
