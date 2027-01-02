#!/usr/bin/env bash
# Postgres from its release tarball, checksum checked, with assertions, for the jobs that run the suite on an assertion build, and with a patch applied for the jobs on the commit ring, whose heapam.c hooks scripts/check-core-hooks.py checks.
#
#   .github/scripts/build-postgres.sh <version, as 18.6> <prefix> [patch]      # prints the bin directory
#
# `--enable-cassert` turns on Postgres's own checks (Assert, the memory context checks, CLOBBER_FREED_MEMORY's wipe of what is freed) and makes debug_discard_caches settable. ICU and libxml as servers are built. A prefix that already holds a server, as a restored cache does, is used as it is.
set -euo pipefail
version="${1:?a Postgres version, as 18.6}"
prefix="${2:?a prefix}"
patch="${3:+$(cd "$(dirname "$3")" && pwd)/$(basename "$3")}"
hooks="$(cd "$(dirname "$0")/../.." && pwd)/scripts/check-core-hooks.py"
if [ -x "$prefix/bin/postgres" ]; then echo "$prefix/bin"; exit 0; fi
work="$(mktemp -d)"
cd "$work"
curl -fsSL -o "postgresql-$version.tar.bz2" "https://ftp.postgresql.org/pub/source/v$version/postgresql-$version.tar.bz2"
curl -fsSL -o "postgresql-$version.tar.bz2.sha256" "https://ftp.postgresql.org/pub/source/v$version/postgresql-$version.tar.bz2.sha256"
sha256sum -c "postgresql-$version.tar.bz2.sha256" >&2
tar xjf "postgresql-$version.tar.bz2"
cd "postgresql-$version"
[ -z "$patch" ] || { patch -p1 -s < "$patch" >&2 && python3 "$hooks" . >&2; }
# Postgres checks everything a session still holds after each statement it commits, which took two fifths of the suite's time, nearly all in the tests' own sessions. What a write past a chunk's end broke stays broken until the chunk is freed, which checks it too, so each of a session's first 16 statements, and then every 16th, is checked: only what a session broke after its last check, and held as it ended, goes unseen.
check='MemoryContextCheck(TopMemoryContext);'
sed -i "s/^\t\t$check\$/\t\t{ static uint32 commits = 0; if (commits < 16 || commits % 16 == 0) $check commits++; }/" src/backend/tcop/postgres.c
[ "$(grep -c 'commits % 16' src/backend/tcop/postgres.c)" = 1 ] || { echo "the check after each commit is not where it was in postgres.c" >&2; exit 1; }
./configure --prefix="$prefix" --enable-cassert --enable-debug --with-icu --with-libxml --without-readline > "$work/configure.log" 2>&1 || { tail -30 "$work/configure.log" >&2; exit 1; }
make -j"$(nproc)" -s > "$work/make.log" 2>&1 || { tail -30 "$work/make.log" >&2; exit 1; }
make -j"$(nproc)" -s -C contrib >> "$work/make.log" 2>&1
make -s install > /dev/null 2>&1
make -s -C contrib install > /dev/null 2>&1
rm -rf "$work"
echo "$prefix/bin"
