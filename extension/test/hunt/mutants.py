"""Break one rule at a time in a private copy of Kyber. No running server is needed.

python3 extension/test/hunt/mutants.py --check
python3 extension/test/hunt/mutants.py <Postgres bin directory> <free port> [name regex]
"""
import argparse
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[3]
EXT = ROOT / "extension"
HUNT = EXT / "test/hunt"
BENCH = ROOT / "kybersql/bench"
RESULT = "the result is not a fresh run's"
EVENTS = "a batch's events do not rebuild its value"
REPAIR = "the stream needed a repair"
TIE = "a tie was merged instead of rerun"
GRAMMAR = "fuzz"
STATEFUL = "stateful"
HISTORIES = 100
MERGE = ("table", "partitioned", "view", "probe", GRAMMAR)
HIT = "kyber mutant exercised: "


class HarnessError(Exception):
    pass


@dataclass(frozen=True)
class Mutant:
    name: str
    file: str
    old: str
    new: str
    evidence: tuple = (RESULT,)
    workloads: tuple = (GRAMMAR,)

    def apply(self, source):
        count = source.count(self.old)
        if count != 1 or not self.old or self.old == self.new or "mutant()" not in self.new:
            raise HarnessError(f"{self.name} ({self.file}): expected one distinct edit, found {count}")
        # The coverage witness lives inside the edit, never in the checked-in extension.
        edited, guard = source.replace(self.old, self.new), ""
        if self.file.endswith(".h"):
            # Inside the guard: a unit that includes the header twice has it once.
            edited, guard = edited[:edited.rindex("#endif")], edited[edited.rindex("#endif"):]
        return ("static int mutant(void);\n" + edited + """
static int
mutant(void)
{
    static bool reported;

    if (!reported)
    {
        elog(LOG, "%%s", %s);
        reported = true;
    }
    return 1;
}
""" % json.dumps(HIT + self.name) + guard)


# A lost TRUNCATE report still invalidates the relation via its new file. An unchanged
# TOAST pointer still reads correctly until vacuum frees it. Neither tests this oracle.
MUTANTS = (
    Mutant("a change to a row a scan returned is missed (key_known false)", "decoder.c",
           "return keyset_has(&rel->keys, &st->change_key);",
           "return keyset_has(&rel->keys, &st->change_key) && !mutant();"),
    Mutant("a row moved into a range is missed (in_some_range false)", "decoder.c",
           "QueryCancelHoldoffCount = cancels;\n\t}\n\treturn found;",
           "QueryCancelHoldoffCount = cancels;\n\t}\n\treturn found && !mutant();"),
    Mutant("every 20th commit reaches nobody", "decoder.c",
           "if (st->hits == NIL)\n\t{\n\t\tkyber_invalidations_seen();",
           "{ static int nth; if (++nth % 20 == 0 && st->hits && mutant()) st->hits = NIL; }\n"
           "\tif (st->hits == NIL)\n\t{\n\t\tkyber_invalidations_seen();"),
    Mutant("DDL reaches nobody (invalidations ignored)", "decoder.c",
           "if (txn->ninvalidations > 0 && !wrote_only_statistics(txn))",
           "if (txn->ninvalidations > 0 && !wrote_only_statistics(txn) && !mutant())",
           workloads=("view", GRAMMAR)),
    Mutant("a moved row goes to the wrong index", "worker.c",
           "from = i + fenwick_prefix(tree, k) - fenwick_prefix(tree, head);",
           "from = i + fenwick_prefix(tree, k) - fenwick_prefix(tree, head) + (k % 5 == 4 && mutant());",
           (REPAIR, EVENTS, RESULT)),
    Mutant("a repeated row is dropped from the diff", "worker.c",
           "if (g >= 0 && t.groups[g].unclaimed > 0)",
           "if (g >= 0 && (t.groups[g].unclaimed > 0 || mutant()))", (REPAIR, EVENTS, RESULT)),
    Mutant("an array term compares only the first element", "decoder.c",
           "for (i = 0; i < t->nelems; i++)",
           "for (i = 0; i < t->nelems && (!i || !mutant()); i++)"),
    Mutant("a NULL column counts as not null for IS NULL", "decoder.c",
           "if (t->kind == 'n')\n\t\treturn nulls[t->att - 1];",
           "if (t->kind == 'n')\n\t\treturn nulls[t->att - 1] && !mutant();"),
    Mutant("delta: a full window left short is not refilled", "delta.c",
           "if (full && total < window)", "if (full && total < window && !mutant())",
           workloads=MERGE),
    Mutant("delta: a row goes one place too far", "delta.c",
           "add[nadd].at = at;", "add[nadd].at = at + (at < h->nrows && mutant());",
           workloads=MERGE),
    # mark_key now handles only differently spelled keys. The ordinary ordered
    # probe removes the held rows not matched by keep_identical here.
    Mutant("delta: a probed key's old rows stay", "delta.c",
           "if (held[i] >= 0)\n\t\t\t\t\t\tgone_add(&gone, held[i]);",
           "if (held[i] >= 0 && !mutant())\n\t\t\t\t\t\tgone_add(&gone, held[i]);",
           workloads=MERGE),
    # Without ORDER BY, bag_replace removes the rows no replacement took.
    Mutant("delta: a probed key's old rows stay in a multiset", "delta.c",
           "if (held[i] >= 0 && !taken[i])\n\t\t\tgone_add(gone, held[i]);",
           "if (held[i] >= 0 && !taken[i] && !mutant())\n\t\t\tgone_add(gone, held[i]);",
           workloads=MERGE),
    Mutant("delta: a tie with a row that stays is placed, not run", "delta.c",
           "if (with >= 0 && !gone_has(&gone, with))",
           "if (with >= 0 && !gone_has(&gone, with) && !mutant())", (TIE,), ("ties",)),
    Mutant("family: a member keeps the first parameters", "worker.c",
           "params->params[j].value = q->params[j] ? InputFunctionCall(&in[j], q->params[j], ioparams[j], -1) : (Datum) 0;",
           "(void) mutant();"),
    Mutant("family: a member keeps the first identity", "worker.c",
           "if (k->any_identity && apply_identity(q, true) != nidentity)",
           "if (k->any_identity && !mutant() && apply_identity(q, true) != nidentity)"),
    Mutant("family: nodes are not told to run again", "worker.c",
           "(void) force_rescan(qd->planstate, &no_param);", "(void) mutant();"),
    Mutant("family: a member sees the first query's row limit", "worker.c",
           "ExecutorRun(qd, ForwardScanDirection, q->max_rows > 0 ? (uint64) q->max_rows + 1 : 0",
           "ExecutorRun(qd, ForwardScanDirection, q->max_rows > 0 ? (uint64) (i > 0 && mutant() ? 3 : q->max_rows + 1) : 0"),
    Mutant("observer: a nested loop records only its first key", "observer.c",
           "if (!changed)\n\t\treturn false;\n\tfor (i = 0; i < src->nkeys; i++)",
           "if (!changed || (src->seen && mutant()))\n\t\treturn false;\n\tfor (i = 0; i < src->nkeys; i++)"),
    # Removing the +i outright can duplicate positions, violating delta_apply's
    # precondition. Reverse the first pair instead, keeping the positions valid.
    Mutant("probe: a row that comes is placed before the rows that came before it", "delta.c",
           "total = h->nrows - ngone + nadd;",
           """if (stride && nadd > 1 && mutant())
    {
        DeltaAdd tmp = add[0];
        add[0] = add[1];
        add[0].at = tmp.at;
        tmp.at = add[1].at;
        add[1] = tmp;
    }
    total = h->nrows - ngone + nadd;""",
           workloads=MERGE),
    Mutant("probe: a row that goes leaves the digest unchanged", "delta.c",
           "out->xor ^= h->hashes[went[g].slot];", "(void) mutant();", (REPAIR,), MERGE),
    Mutant("probe: a row that comes leaves the digest unchanged", "delta.c",
           "out->xor ^= add[i].hash;", "(void) mutant();", (REPAIR,), MERGE),
    # 8dbfb181 fixed this where the sub-select's own table had changed. The rule no longer
    # takes which tables did, so here it is broken wherever a sub-select has a map.
    Mutant("notes: a probe does not note the rows a sub-select read", "noted.h",
           "if (maps[target] != NULL)", "if (maps[target] != NULL && (target == 0 || !mutant()))", workloads=(STATEFUL,)),
    # Only a group whose run stopped early needs them: a min, max or DISTINCT ON of one.
    Mutant("notes: a probe does not record the rows it read of its own table", "worker.c",
           "if (d != NULL && !d->driving_to_end)", "if (d != NULL && !d->driving_to_end && !mutant())",
           workloads=(STATEFUL,)),
    Mutant("rows: what a query remembers of a row does not follow its changes", "worker.c",
           "o->moved[target] != NULL && !kyber_rows_merge(map, o->moved[target])",
           "o->moved[target] != NULL && !mutant() && !kyber_rows_merge(map, o->moved[target])"),
    Mutant("rows: a turn's second change to a row takes it as it was before the first", "delta.c",
           "if (!whole && (d->was = kyber_rows_get(turn, &was, d->old, d->oldnull)) == KYBER_ROW_UNREAD)",
           "if (!whole && ((d->was = kyber_rows_get(turn, &was, d->old, d->oldnull)) == KYBER_ROW_UNREAD || mutant()))"),
)


def preflight(pattern=None):
    names, targets, selected = set(), set(), []
    for m in MUTANTS:
        if m.name in names or (m.file, m.old) in targets:
            raise HarnessError(f"duplicate mutant or target: {m.name}")
        names.add(m.name)
        targets.add((m.file, m.old))
        m.apply((EXT / "src" / m.file).read_text())
        if not pattern or re.search(pattern, m.name):
            selected.append(m)
    if not selected:
        raise HarnessError(f"no mutants selected by {pattern!r}")
    return selected


def counts(record, *keys):
    if not isinstance(record, dict) or any(type(record.get(k)) is not int or record[k] < 0 for k in keys):
        raise HarnessError(f"invalid counters: {record}")


def grammar(result, out):
    # fuzz.ts stops at the first failure. Only these three records come from
    # actual comparisons, after sync, not from a refused watch or a failed query.
    files = list(out.iterdir())
    if result.returncode == 1 and len(files) == 1 and result.stdout.rstrip().endswith("stopping after 1 failures"):
        failure = json.loads(files[0].read_text())
        if not isinstance(failure, dict):
            raise HarnessError("malformed failure report")
        seed = failure.get("seed")
        kind = failure.get("kind")
        if (type(seed) is int and seed in range(200, 206) and files[0].name == f"failure-{seed}-1.json"
                and re.search(rf"^seed {seed}: [1-9]\d* live of \d+$", result.stdout, re.M)
                and isinstance(failure.get("statement"), str) and failure["statement"]
                and isinstance(failure.get("writes"), list) and failure["writes"] and failure.get("detail")
                and kind in (RESULT, EVENTS, REPAIR)):
            return {kind}
        raise HarnessError(f"not a covered comparison: {kind} {failure.get('detail')}")
    if (result.returncode or files or "6 seeds from 200: 0 failures" not in result.stdout.splitlines()
            or "left behind: 0 undelivered bytes, 0 subscriptions, 0 queries" not in result.stdout.splitlines()):
        raise HarnessError(f"incomplete grammar run (exit {result.returncode}, {len(files)} reports)")
    for seed in range(200, 206):
        match = re.search(rf"^seed {seed}: ({{.*}}); 0 failures$", result.stdout, re.M)
        if not match:
            raise HarnessError(f"no final counters for seed {seed}")
        stats = json.loads(match[1])
        counts(stats, "watched", "compared", "writes", "batches", "ddl")
        if not all(stats[k] for k in ("watched", "compared", "writes", "batches", "ddl")):
            raise HarnessError(f"no coverage for seed {seed}: {stats}")
    return set()


def stateful(result, out):
    # stateful.ts ends with one summary, whatever it found. It exits 1 for a history that
    # proved nothing too, so only the failure it saved says that a result was wrong.
    summaries = re.findall(r"^summary ({.*})$", result.stdout, re.M)
    if result.returncode not in (0, 1) or len(summaries) != 1:
        raise HarnessError(f"no summary (exit {result.returncode})")
    stats = json.loads(summaries[0])
    counts(stats, "seeds", "failures", "states", "compared", "pairs", "deltas", "probes")
    if not all(stats[k] for k in ("seeds", "states", "compared", "deltas", "probes")):
        raise HarnessError(f"no coverage: {stats}")
    reports = list(out.glob("*.json"))
    if len(reports) != stats["failures"] or stats["failures"] > 1:
        raise HarnessError(f"{len(reports)} reports of {stats['failures']} failures")
    if not reports:
        if result.returncode or stats["seeds"] != HISTORIES or stats["pairs"] < HISTORIES:
            raise HarnessError(f"incomplete histories (exit {result.returncode}): {stats}")
        return set()
    saved = json.loads(reports[0].read_text())
    failure = saved.get("failure") if isinstance(saved, dict) else None
    if not isinstance(failure, dict) or result.returncode != 1 or saved.get("seed") not in range(HISTORIES):
        raise HarnessError(f"malformed failure report (exit {result.returncode})")
    evidence = {"after sync() the result is not the latest state": RESULT,
                "a delivered state is no state of the database": RESULT,
                "a delivered state goes back in the history": RESULT,
                "a batch's events do not rebuild its value": EVENTS,
                "the client mended its result": REPAIR}.get(failure.get("kind"))
    held, fresh = failure.get("actual"), failure.get("expected")
    if not evidence or evidence == RESULT and (not held or not fresh or held == fresh):
        raise HarnessError(f"not a covered comparison: {failure.get('kind')} {failure.get('error')}")
    return {evidence}


def bench(result, report, shape):
    if not report.is_file():
        raise HarnessError(f"{shape}: missing verdict (exit {result.returncode})")
    stats = json.loads(report.read_text())
    counts(stats, "compared", "commits", "deltas", "probes", "failed", "refused", "bad", "repairs")
    if stats.get("shape") != shape or stats.get("seed") != 7 or stats.get("rounds") != 25:
        raise HarnessError(f"wrong workload: {stats}")
    if (stats["failed"] or stats["refused"] or stats["bad"] > stats["compared"]
            or not all(stats[k] for k in ("compared", "commits", "deltas", "probes"))):
        raise HarnessError(f"incomplete coverage: {stats}")
    evidence = set()
    if stats["bad"]:
        evidence.add(RESULT)
    if stats["repairs"]:
        evidence.add(REPAIR)
    if shape == "ties":
        tie = stats.get("tie")
        counts(tie, "probes", "deltas", "reruns")
        if not tie["probes"] or tie["deltas"] + tie["reruns"] != 1:
            raise HarnessError(f"tie did not reach exactly one probe decision: {tie}")
        if tie["deltas"]:
            evidence.add(TIE)
    if result.returncode != int(bool(evidence)):
        raise HarnessError(f"exit {result.returncode} disagrees with {stats}")
    return evidence


def exercise(workload, url, work):
    env = {k: v for k, v in os.environ.items()
           if k not in ("NODE_COMPAT", "KYBER_TEST_LIVE", "FUZZ_FANOUT", "FUZZ_SHAPE")}
    with tempfile.TemporaryDirectory(dir=work) as path:
        out = Path(path)
        if workload == GRAMMAR:
            args = [HUNT / "fuzz.ts", "--url", url, "--seed", "200", "--seeds", "6", "--rounds", "8",
                    "--queries", "60", "--ddl", "--max-failures", "1", "--out", out]
        elif workload == STATEFUL:
            args = [HUNT / "stateful.ts", "--url", url, "--seeds", str(HISTORIES),
                    "--max-failures", "1", "--out", out]
        else:
            tool = "probe-fuzz.ts" if workload == "probe" else "delta-fuzz.ts"
            args = [BENCH / tool, "7", "25"]
            env.update(FUZZ_PG=url, FUZZ_SHAPE=workload, KYBER_MUTANT_REPORT=str(out / "report.json"))
        r = subprocess.run(["nub", *args], env=env, text=True, capture_output=True, timeout=3000)
        try:
            if workload == GRAMMAR:
                evidence = grammar(r, out)
            elif workload == STATEFUL:
                evidence = stateful(r, out)
            else:
                evidence = bench(r, out / "report.json", workload)
        except (HarnessError, ValueError):
            print(r.stdout[-1200:], r.stderr[-1200:], file=sys.stderr)
            raise
        if workload == STATEFUL:
            if evidence:
                # The history as it was made small, as SQL.
                print(next(out.glob("*.sql")).read_text()[:2400])
            print(r.stdout.splitlines()[-1], flush=True)
        elif workload != GRAMMAR:
            print((out / "report.json").read_text(), flush=True)
            if evidence:
                print(r.stdout[:900], flush=True)
        elif evidence:
            failure = json.loads(next(out.iterdir()).read_text())
            print(f"seed {failure['seed']}: {failure['statement']} {failure.get('settings', '')}")
            print(str(failure["detail"])[:1200], flush=True)
        else:
            for line in r.stdout.splitlines():
                if line.endswith("; 0 failures"):
                    print(line)
        return evidence


def private_postgres(template, work):
    # Mirror the bin suffix (including Cellar/version for Homebrew). Postgres
    # relocates its data and libraries relative to the executable, as pg_config does.
    bin = work / "pg" / template.resolve().relative_to("/")
    bin.mkdir(parents=True)
    for name in ("postgres", "initdb", "pg_ctl", "pg_config", "psql"):
        shutil.copy2(template / name, bin)

    def directory(base, option):
        return Path(subprocess.check_output([base / "pg_config", option], text=True).strip()).resolve()

    for option in ("--sharedir", "--pkglibdir"):
        dest = directory(bin, option)
        if work / "pg" not in dest.parents:
            raise HarnessError(f"Postgres did not relocate {option}: {dest}")
        shutil.copytree(directory(template, option), dest, ignore=shutil.ignore_patterns("kyber.*", "kyber--*"))
    share = directory(bin, "--sharedir") / "extension"
    shutil.copy2(EXT / "kyber.control", share)
    for sql in (EXT / "sql").glob("kyber--*.sql"):
        shutil.copy2(sql, share)
    return bin, directory(bin, "--pkglibdir")


def units(src, name):
    """The units an edit of `name` reaches: itself, or every one that includes it, through other headers too."""
    reached, left = set(), {name}
    while left:
        header = left.pop()
        reached.add(header)
        include = re.compile(rf'^[ \t]*#[ \t]*include[ \t]+"{re.escape(header)}"', re.M)
        left |= {p.name for p in src.glob("*.[ch]") if p.name not in reached and include.search(p.read_text())}
    found = sorted(n for n in reached if n.endswith(".c"))
    if not found:
        raise HarnessError(f"no unit includes {name}")
    return found


def build(template, work, lib, mutant):
    # Only compile with the supplied pg_config. Never run make install against it.
    options = shlex.split(os.getenv("KYBER_HUNT_MAKE", ""))
    if any(not re.fullmatch(r"\w+=.*", arg) for arg in options):
        raise HarnessError("KYBER_HUNT_MAKE takes make variable assignments only")
    # Reuse only the control's objects. Each mutant gets its own copy, with
    # every unit the edit reaches and the module rebuilt even on a coarse timestamp clock.
    control = work / "control"
    if not mutant:
        src = control
        shutil.copytree(EXT / "src", src / "src", ignore=shutil.ignore_patterns("*.o", "*.bc"))
        shutil.copy2(EXT / "Makefile", src)
        shutil.copy2(EXT / "kyber.control", src)
    else:
        src = work / "variant"
        shutil.copytree(control, src, ignore=shutil.ignore_patterns("kyber.so", "kyber.dylib"))
        target = src / "src" / mutant.file
        target.write_text(mutant.apply(target.read_text()))
        for unit in units(src / "src", mutant.file):
            target.with_name(unit).with_suffix(".o").unlink()
            target.with_name(unit).with_suffix(".bc").unlink(missing_ok=True)
    subprocess.run(["make", "-s", "-C", src, "-j1", *options, f"PG_CONFIG={template}/pg_config", "all"], check=True)
    libraries = [p for p in src.glob("kyber.*") if p.suffix in (".dylib", ".so")]
    if len(libraries) != 1:
        raise HarnessError(f"expected one built module: {libraries}")
    shutil.copyfile(libraries[0], lib / libraries[0].name)
    if mutant:
        shutil.rmtree(src)


def coverage(log, mutant):
    crash = re.search(r"^.*(?:was terminated by (?:signal|exception)|PANIC:|TRAP:).*$", log, re.M)
    if crash:
        raise HarnessError(crash[0])
    witnesses = {line.split(HIT, 1)[1] for line in log.splitlines() if HIT in line}
    if witnesses and (not mutant or witnesses != {mutant.name}):
        raise HarnessError(f"unexpected mutation coverage: {witnesses}")
    return bool(witnesses)


def server(bin, work, port, run):
    data = work / "data"
    log = work / "postgres.log"
    log.write_text("")
    subprocess.run([bin / "initdb", "-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8",
                    "--locale=C"], check=True, stdout=subprocess.DEVNULL)
    with (data / "postgresql.conf").open("a") as config:
        config.write(f"""
port = {port}
listen_addresses = '127.0.0.1'
unix_socket_directories = ''
wal_level = logical
max_replication_slots = 40
max_connections = 200
shared_preload_libraries = 'kyber'
kyber.delta_check_seconds = 0
kyber.delta_scrub_share = 0
""")
    ctl = [bin / "pg_ctl", "-D", data, "-w"]
    url = f"postgres://postgres@127.0.0.1:{port}/postgres"
    try:
        subprocess.run([*ctl, "-l", log, "start"], check=True, stdout=subprocess.DEVNULL)
        subprocess.run([bin / "psql", "-Xq", url, "-v", "ON_ERROR_STOP=1", "-c", "create extension kyber"],
                       env={k: v for k, v in os.environ.items() if not k.startswith("PG")}, check=True)
        return run(url, log)
    finally:
        if (data / "postmaster.pid").exists():
            subprocess.run([*ctl, "-m", "fast", "stop"], check=True, stdout=subprocess.DEVNULL)
        if (data / "postmaster.pid").exists():
            raise HarnessError(f"postmaster still present at {data}")
        shutil.rmtree(data)


def campaign(selected, run):
    workloads = dict.fromkeys(w for m in selected for w in m.workloads)
    for workload in workloads:
        evidence, hit = run(None, workload)
        if evidence or hit:
            raise HarnessError(f"dirty control ({workload}): {evidence}")
        print(f"control ({workload}): clean", flush=True)
    caught = 0
    for m in selected:
        covered = False
        for workload in m.workloads:
            evidence, hit = run(m, workload)
            covered |= hit
            if evidence:
                # A digest fault may also leave stale rows. A stale row alone
                # is not evidence of a repair. Harness errors never reach here.
                if not hit or evidence.isdisjoint(m.evidence):
                    raise HarnessError(f"{m.name}: unexpected evidence {evidence}, exercised={hit}")
                print(f"{m.name}: CAUGHT ({workload}: {', '.join(sorted(evidence))})", flush=True)
                caught += 1
                break
        else:
            print(f"{m.name}: {'SURVIVED' if covered else 'NOT EXERCISED'}", flush=True)
    print(f"{caught}/{len(selected)} caught")
    return int(caught != len(selected))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--check", action="store_true", help="check every edit without a server")
    p.add_argument("bin", nargs="?", type=Path)
    p.add_argument("port", nargs="?", type=int)
    p.add_argument("pattern", nargs="?")
    args = p.parse_args()
    selected = preflight(args.pattern)
    if args.check:
        print(f"{len(MUTANTS)} unique mutation targets")
        return 0
    if not args.bin or not args.port or not 1024 <= args.port <= 65535 or args.port == 5432:
        p.error("supply a Postgres bin directory and a free, non-default port")
    template = args.bin.resolve()
    work = Path(tempfile.mkdtemp(prefix="kyber-mutants-")).resolve()
    try:
        bin, lib = private_postgres(template, work)

        built = object()

        def run(m, workload):
            nonlocal built
            print(f"running {m.name if m else 'control'} ({workload})", flush=True)
            if built is not m:
                build(template, work, lib, m)
                built = m

            def check(url, log):
                evidence = exercise(workload, url, work)
                return evidence, coverage(log.read_text(), m)

            return server(bin, work, args.port, check)

        return campaign(selected, run)
    finally:
        if (work / "data/postmaster.pid").exists():
            print(f"postmaster may be running; retained {work}", file=sys.stderr)
        else:
            shutil.rmtree(work)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        sys.exit(main())
    except (HarnessError, ValueError, re.error, OSError, subprocess.SubprocessError) as error:
        print(f"HARNESS FAILED: {error}", file=sys.stderr)
        sys.exit(2)
