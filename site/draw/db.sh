#!/usr/bin/env bash
# The drawing demo's database: DATABASE_URL, from the shell or .env.local, such as a Kyberbase box's, else a local
# Postgres 18 with logical decoding on and kyber preloaded, on port 57431.
#   ./db.sh setup    creates kyber and the events table in DATABASE_URL's database
#   ./db.sh reset    empties the events table, for another take (ids keep counting, as the canvas server expects)
#   ./db.sh build    builds kybersql and the extension from this checkout, for the local Postgres
#   ./db.sh start    starts the local Postgres (made the first time) and creates the events table
#   ./db.sh stop     stops the local Postgres and deletes it
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)" REPO="$(cd "$(dirname "$0")/../.." && pwd)"
PG_CONFIG="${PG_CONFIG:-/opt/homebrew/opt/postgresql@18/bin/pg_config}"
BIN="$("$PG_CONFIG" --bindir)" PORT=57431 DIR="$HERE/.pg"
# The extension installs into .kyber/ (make install DESTDIR=…), and the server loads it from there, so the Postgres
# install stays untouched. Its control file there says module_pathname = 'kyber', not '$libdir/kyber', so every function
# loads this build too, and never an older kyber already in $libdir.
EXT="$HERE/.kyber" LIB="$HERE/.kyber$("$PG_CONFIG" --pkglibdir)" SHARE="$HERE/.kyber$("$PG_CONFIG" --sharedir)"
SQL="create extension if not exists kyber;
create table if not exists events (id bigint generated always as identity primary key, type text not null, data jsonb not null, client text, at timestamptz not null default clock_timestamp());
alter table events add column if not exists client text;
"
URL="${DATABASE_URL:-$(sed -n "s/^DATABASE_URL=['\"]*\([^'\"]*\)['\"]*\$/\1/p" "$HERE/.env.local" 2>/dev/null || true)}"
psql() { "$BIN/psql" -q -v ON_ERROR_STOP=1 "${URL:-postgres://postgres@127.0.0.1:$PORT/postgres}" "$@"; }
case "${1:-}" in
  build)
    (cd "$REPO/kybersql" && node scripts/build.mjs)
    rm -rf "$EXT"
    make -s -C "$REPO/extension" PG_CONFIG="$PG_CONFIG" > /dev/null
    make -s -C "$REPO/extension" install PG_CONFIG="$PG_CONFIG" DESTDIR="$EXT" > /dev/null
    sed -i '' "s|^module_pathname = .*|module_pathname = 'kyber'|" "$SHARE/extension/kyber.control"
    echo "Built kybersql and kyber from $(git -C "$REPO" rev-parse --short HEAD). Restart the database to load it: ./db.sh stop && ./db.sh start" ;;
  start)
    [ -f "$LIB/kyber.dylib" ] || [ -f "$LIB/kyber.so" ] || { echo "Run ./db.sh build first." >&2; exit 1; }
    if [ ! -d "$DIR" ]; then
      LANG=en_US.UTF-8 "$BIN/initdb" -D "$DIR" -U postgres --auth=trust -E UTF8 --locale=C > /dev/null
      printf "wal_level = logical\nshared_preload_libraries = 'kyber'\nlisten_addresses = '127.0.0.1'\ndynamic_library_path = '$LIB:\$libdir'\nextension_control_path = '$SHARE:\$system'\n" >> "$DIR/postgresql.conf"
    fi
    LANG=en_US.UTF-8 "$BIN/pg_ctl" -D "$DIR" -o "-p $PORT -k /tmp" -l "$DIR.log" -w start > /dev/null
    URL= psql -c "$SQL"; echo "Postgres is up on port $PORT." ;;
  setup) psql -c "$SQL"; echo "Ready." ;;
  reset) psql -c "delete from events;"; echo "Reset." ;;
  stop) "$BIN/pg_ctl" -D "$DIR" -m fast stop > /dev/null 2>&1 || true; rm -rf "$DIR" "$DIR.log"; echo "Stopped and deleted." ;;
  *) echo "usage: ./db.sh setup | reset | build | start | stop" >&2; exit 2 ;;
esac
