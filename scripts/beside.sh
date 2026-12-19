#!/usr/bin/env bash
# Sets a cluster that scripts/cluster.sh made to run kyber beside other extensions with executor hooks, as hosted Postgres runs it: pgaudit, pg_stat_statements and auto_explain, each doing all its work for every statement and logging none of it (debug5). The server takes them at its next restart.
#
#   scripts/beside.sh <postgres bin dir> <port>
#   scripts/beside.sh check <postgres bin dir> <port>   # once restarted: that each of them saw a statement
#
# An extension's hook reads what kyber hands the executor, and kyber's statements are not a client's: pgaudit copies the parameters as an executor starts, and a parameter marked not null over no value crashed the worker there.
# pgaudit has to be installed for that Postgres (PGDG's postgresql-<major>-pgaudit). For a Postgres 18 without it, one built for the tests, it is built from its release.
set -euo pipefail
if [ "${1:-}" = check ]; then
  out="$("${2:?the bin directory of a Postgres install}/psql" -h /tmp -p "${3:?the port of that cluster}" -U postgres -d postgres -X -v ON_ERROR_STOP=1 -c "create extension if not exists pg_stat_statements" -c "set pgaudit.log_client = on" -c "set client_min_messages = debug5" -c "select count(*) as beside_check from pg_class" -c "reset client_min_messages" -c "select 'counted' from pg_stat_statements where query like '%beside_check%' limit 1" 2>&1)"
  for sign in "AUDIT: SESSION" "Query Text: select count" counted; do grep -q "$sign" <<< "$out" || { echo "nothing says \"$sign\": one of the extensions beside kyber does no work"; exit 1; }; done
  exit 0
fi
BIN="${1:?the bin directory of a Postgres install}"
PORT="${2:?the port of a cluster cluster.sh made}"
if [ ! -f "$("$BIN/pg_config" --pkglibdir)/pgaudit.so" ]; then
  major="$("$BIN/pg_config" --version | grep -oE '[0-9]+' | head -1)"
  [ "$major" = 18 ] || { echo "pgaudit is not installed for this Postgres $major" >&2; exit 1; }
  tmp="$(mktemp -d)"
  for try in 1 2 3; do
    src="$tmp/$try"
    git -c advice.detachedHead=false clone -q --depth 1 --branch 18.1 https://github.com/pgaudit/pgaudit.git "$src" >&2 && break
    sleep 15
  done
  [ "$(git -C "$src" rev-parse HEAD)" = 91b7db030d44c1b5585f851de1923eeec1b2d625 ] || { echo "pgaudit 18.1 is not the commit it was" >&2; exit 1; }
  make -s -C "$src" install USE_PGXS=1 PG_CONFIG="$BIN/pg_config" with_llvm=no >&2
fi
cat >> "/tmp/kyber-cluster-$PORT/postgresql.conf" <<'EOF'
shared_preload_libraries = 'kyber,pgaudit,pg_stat_statements,auto_explain'
pgaudit.log = 'all'
pgaudit.log_parameter = on
pgaudit.log_relation = on
pgaudit.log_level = debug5
pg_stat_statements.track = all
auto_explain.log_min_duration = 0
auto_explain.log_nested_statements = on
auto_explain.log_level = debug5
EOF
