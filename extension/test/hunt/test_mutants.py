"""The mutation gate must fail closed without needing Postgres or a compiler."""
from contextlib import redirect_stdout
from dataclasses import replace
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import mutants as m


def result(code=0, stdout=""):
    return subprocess.CompletedProcess([], code, stdout, "")


class Targets(unittest.TestCase):
    def test_every_target_in_this_checkout(self):
        self.assertEqual(len(m.preflight()), 23)
        self.assertEqual(len(m.preflight("^(delta|probe):")), 8)

    def test_missing_duplicate_and_unchanged(self):
        mutant = m.MUTANTS[0]
        for source in ("", mutant.old * 2):
            with self.assertRaises(m.HarnessError):
                mutant.apply(source)
        with self.assertRaises(m.HarnessError):
            replace(mutant, new=mutant.old).apply(mutant.old)
        with patch.object(m, "MUTANTS", (mutant, mutant)), self.assertRaises(m.HarnessError):
            m.preflight()

    def test_filter_cannot_hide_stale_target_or_select_nothing(self):
        with self.assertRaises(m.HarnessError):
            m.preflight("does-not-exist")
        stale = replace(m.MUTANTS[0], old="no longer there")
        with patch.object(m, "MUTANTS", (m.MUTANTS[-1], stale)), self.assertRaises(m.HarnessError):
            m.preflight("^probe:")


class Evidence(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.out = Path(d.name)

    def test_bench_exit_even_when_some_queries_compared(self):
        # Ordinary streaming runs can answer entirely with full reruns.
        report = self.out / "verdict.json"
        for refused, bad, expected in ((0, 0, 0), (0, 1, 1), (1, 0, 2), (1, 1, 2)):
            stats = dict(shape="table", seed=7, rounds=25, compared=20, commits=3, deltas=0,
                         probes=0, failed=0, refused=refused, bad=bad, repairs=0)
            script = 'import { finish } from "./fuzz-verdict.ts"; finish(' + json.dumps(stats) + ');'
            run = subprocess.run(["node", "--input-type=module", "-e", script], cwd=m.BENCH,
                                 env={**os.environ, "KYBER_MUTANT_REPORT": str(report)},
                                 capture_output=True, text=True)
            self.assertEqual(run.returncode, expected, run.stderr)
            self.assertEqual(json.loads(report.read_text()), stats)

    def test_bench_errors_clean_up_without_publishing_a_verdict(self):
        script = """
          import { runFuzz } from "./fuzz-verdict.ts";
          await runFuzz(async (cleanup) => {
            cleanup.defer(() => console.log("database dropped"));
            cleanup.defer(() => {
              if (process.env.FAIL === "close") throw new Error("close failed");
            });
            const partial = { compared: 4, commits: 2, bad: 1 };
            if (process.env.FAIL === "sync") throw new Error("sync failed");
            return partial;
          });
        """
        for failure in ("sync", "close"):
            report = self.out / "verdict.json"
            run = subprocess.run(["node", "--input-type=module", "-e", script], cwd=m.BENCH,
                                 env={**os.environ, "KYBER_MUTANT_REPORT": str(report), "FAIL": failure},
                                 capture_output=True, text=True)
            self.assertEqual(run.returncode, 2, run.stderr)
            self.assertIn(failure + " failed", run.stderr)
            self.assertEqual(run.stdout.strip(), "database dropped")
            self.assertFalse(report.exists())

    def test_grammar_control_requires_every_seed_and_comparisons(self):
        def run(compared=1, end=206):
            counters = json.dumps(dict(watched=1, compared=compared, batches=1, writes=1, ddl=1))
            lines = [f"seed {i}: {counters}; 0 failures" for i in range(200, end)]
            return result(0, "\n".join(lines + ["6 seeds from 200: 0 failures",
                                                 "left behind: 0 undelivered bytes, 0 subscriptions, 0 queries"]))

        self.assertEqual(m.grammar(run(), self.out), set())
        for run_result in (run(0), run(end=205), result(), result(1),
                           result(0, run().stdout.replace("0 subscriptions", "1 subscriptions"))):
            with self.assertRaises(m.HarnessError):
                m.grammar(run_result, self.out)

    def test_grammar_failure_is_not_an_exit_code_or_just_a_file(self):
        path = self.out / "failure-200-1.json"
        stdout = "seed 200: 1 live of 1\nstopping after 1 failures\n"
        report = dict(kind=m.RESULT, seed=200, statement="select id from t",
                      writes=["delete from t"], detail="round 0: live [1] fresh []")
        path.write_text(json.dumps(report))
        self.assertEqual(m.grammar(result(1, stdout), self.out), {m.RESULT})
        for r in (result(1), result(0, stdout), result(-9, stdout), result(1, stdout.replace("1 live", "0 live"))):
            with self.assertRaises(m.HarnessError):
                m.grammar(r, self.out)
        for changes in (dict(kind="watch threw"), dict(kind="sync or fresh run failed"),
                        dict(kind="a write lost the server"), dict(seed=201), dict(writes=[])):
            path.write_text(json.dumps({**report, **changes}))
            with self.assertRaises(m.HarnessError):
                m.grammar(result(1, stdout), self.out)

    def test_bench_requires_coverage_and_matching_terminal_status(self):
        report = self.out / "report.json"
        with self.assertRaises(m.HarnessError):
            m.bench(result(1), report, "table")

        def run(code, **changes):
            stats = dict(shape="table", seed=7, rounds=25, compared=5, commits=3, deltas=2,
                         probes=2, refused=0, failed=0, bad=0, repairs=0)
            report.write_text(json.dumps({**stats, **changes}))
            return m.bench(result(code), report, "table")

        self.assertEqual(run(0), set())
        self.assertEqual(run(1, bad=1), {m.RESULT})
        self.assertEqual(run(1, repairs=1), {m.REPAIR})
        for changes in (dict(compared=0), dict(commits=0), dict(probes=0), dict(deltas=0), dict(bad=6),
                        dict(failed=1), dict(refused=1), dict(bad=True), dict(shape="view"),
                        dict(rounds=0), dict(seed=8), dict(repairs=-1)):
            with self.subTest(changes=changes), self.assertRaises(m.HarnessError):
                run(1, **{"bad": 1, **changes})
        for code, bad in ((1, 0), (0, 1), (-9, 1), (2, 1)):
            with self.assertRaises(m.HarnessError):
                run(code, bad=bad)

    def test_histories_need_their_pairs_and_a_result_held_to_postgres(self):
        saved = self.out / "stateful-0-exists.json"

        def run(code, failure=None, **changes):
            stats = dict(seeds=m.HISTORIES, failures=0, states=200, compared=200, pairs=m.HISTORIES,
                         deltas=150, probes=150)
            if failure:
                stats.update(failures=1, seeds=1, pairs=0)
                saved.write_text(json.dumps(dict(seed=0, failure=failure)))
            return m.stateful(result(code, "summary " + json.dumps({**stats, **changes}) + "\n"), self.out)

        self.assertEqual(run(0), set())
        for code, changes in ((1, {}), (0, dict(pairs=m.HISTORIES - 1)), (0, dict(seeds=1)), (0, dict(compared=0)),
                              (0, dict(probes=0)), (1, dict(failures=1))):
            with self.subTest(changes=changes), self.assertRaises(m.HarnessError):
                run(code, **changes)
        for r in (result(0), result(1), result(2, "summary {}\n")):
            with self.assertRaises(m.HarnessError):
                m.stateful(r, self.out)

        stale = dict(kind="after sync() the result is not the latest state", actual="[1]", expected="[]")
        self.assertEqual(run(1, stale), {m.RESULT})
        self.assertEqual(run(1, {**stale, "kind": "a delivered state goes back in the history"}), {m.RESULT})
        self.assertEqual(run(1, dict(kind=m.EVENTS)), {m.EVENTS})
        self.assertEqual(run(1, dict(kind="the client mended its result")), {m.REPAIR})
        for code, failure in ((0, stale), (1, {**stale, "actual": "[]"}), (1, dict(kind=stale["kind"])),
                              (1, dict(kind="a live query ended", error="canceled")), (1, dict(kind="a write failed"))):
            with self.subTest(failure=failure), self.assertRaises(m.HarnessError):
                run(code, failure)

    def test_tie_requires_an_observed_decision_for_one_query(self):
        report = self.out / "report.json"

        def run(code, tie):
            report.write_text(json.dumps(dict(shape="ties", seed=7, rounds=25, compared=8, commits=5, deltas=2,
                                              probes=2, refused=0, failed=0, bad=0, repairs=0, tie=tie)))
            return m.bench(result(code), report, "ties")

        self.assertEqual(run(0, dict(probes=1, deltas=0, reruns=1)), set())
        self.assertEqual(run(1, dict(probes=1, deltas=1, reruns=0)), {m.TIE})
        for tie in (None, dict(probes=0, deltas=1, reruns=0), dict(probes=1, deltas=1, reruns=1)):
            with self.assertRaises(m.HarnessError):
                run(1, tie)


class Campaign(unittest.TestCase):
    def setUp(self):
        self.mutants = m.preflight("goes leaves the digest")
        self.calls = []
        self.output = StringIO()

    def run_case(self, response):
        def run(mutant, workload):
            self.calls.append((mutant, workload))
            return response(mutant, workload)
        with redirect_stdout(self.output):
            return m.campaign(self.mutants, run)

    def test_filtered_run_controls_every_fallback_first(self):
        def run(mutant, workload):
            if mutant and workload == "probe":
                return {m.REPAIR}, True
            return set(), False
        self.assertEqual(self.run_case(run), 0)
        self.assertEqual(self.calls[:len(m.MERGE)], [(None, w) for w in m.MERGE])
        self.assertIn("CAUGHT", self.output.getvalue())

    def test_dirty_control_stops_before_mutant(self):
        with self.assertRaises(m.HarnessError):
            self.run_case(lambda *_: ({m.REPAIR}, True))
        self.assertEqual(self.calls, [(None, m.MERGE[0])])

    def test_survivor_and_uncovered_both_fail(self):
        for hit, message in ((True, "SURVIVED"), (False, "NOT EXERCISED")):
            self.assertEqual(self.run_case(lambda mutant, _: (set(), bool(mutant) and hit)), 1)
            self.assertIn(message, self.output.getvalue())

    def test_wrong_property_or_other_workloads_coverage_is_not_a_kill(self):
        for evidence, hit in (({m.RESULT}, True), ({m.REPAIR}, False)):
            with self.assertRaises(m.HarnessError):
                self.run_case(lambda mutant, w: (evidence, hit) if mutant and w == "probe"
                              else (set(), bool(mutant)))

    def test_digest_repair_still_counts_when_rows_also_differ(self):
        self.assertEqual(self.run_case(lambda mutant, _: ({m.REPAIR, m.RESULT}, True) if mutant
                                       else (set(), False)), 0)
        for kind in (m.RESULT, m.REPAIR):
            self.assertIn(kind, self.output.getvalue())

    def test_harness_error_is_not_a_survivor_or_a_reason_to_try_another_tool(self):
        def run(mutant, workload):
            if mutant:
                raise m.HarnessError("setup failed")
            return set(), False
        with self.assertRaises(m.HarnessError):
            self.run_case(run)
        self.assertEqual(len(self.calls), len(m.MERGE) + 1)
        self.assertNotIn("CAUGHT", self.output.getvalue())
        self.assertNotIn("SURVIVED", self.output.getvalue())


class Isolation(unittest.TestCase):
    def test_witness_must_be_the_right_fault_and_the_server_healthy(self):
        first, second = m.MUTANTS[:2]
        line = "LOG:  " + m.HIT + first.name
        self.assertTrue(m.coverage(line, first))
        self.assertFalse(m.coverage("", first))
        for other in (second, None):
            with self.assertRaises(m.HarnessError):
                m.coverage(line, other)
        for extra in (m.HIT + second.name, "PANIC: stopped", "worker was terminated by signal 9"):
            with self.assertRaises(m.HarnessError):
                m.coverage(line + "\n" + extra, first)

    def test_variants_do_not_inherit_another_units_objects(self):
        decoder, delta = m.preflight("key_known|one place too far")

        def make(args, **kwargs):
            # As on a coarse clock, any object present looks up to date.
            src = Path(args[args.index("-C") + 1])
            module = src / "kyber.so"
            self.assertFalse(module.exists())
            marked = []
            for name in (decoder.file, delta.file):
                unit = src / "src" / name
                obj = unit.with_suffix(".o")
                if not obj.exists():
                    obj.write_text(name if m.HIT in unit.read_text() else "")
                if obj.read_text():
                    marked.append(obj.read_text())
            module.write_text(",".join(marked))

        with tempfile.TemporaryDirectory() as folder, patch("subprocess.run", side_effect=make):
            work = Path(folder)
            lib = work / "lib"
            lib.mkdir()
            for case in (None, decoder, delta, decoder):
                m.build(work, work, lib, case)
                self.assertEqual((lib / "kyber.so").read_text(), case.file if case else "")
                self.assertEqual((work / "control/kyber.so").read_text(), "")

    def test_an_edited_header_rebuilds_every_unit_that_includes_it(self):
        with tempfile.TemporaryDirectory() as folder:
            src = Path(folder)
            for name, text in (("a.h", ""), ("b.h", '#include "a.h"\n'), ("one.c", '#include "a.h"\n'),
                               ("two.c", '# include "b.h"\n'), ("three.c", '/* a.h */\n#include "c/a.h"\n')):
                (src / name).write_text(text)
            self.assertEqual(m.units(src, "a.h"), ["one.c", "two.c"])
            self.assertEqual(m.units(src, "b.h"), ["two.c"])
            self.assertEqual(m.units(src, "three.c"), ["three.c"])
            (src / "alone.h").write_text("")
            with self.assertRaises(m.HarnessError):
                m.units(src, "alone.h")

        notes, = m.preflight("^notes: .* a sub-select read")
        removed = []

        def make(args, **kwargs):
            src = Path(args[args.index("-C") + 1])
            for unit in (src / "src").glob("*.c"):
                if not unit.with_suffix(".o").exists():
                    removed.append(unit.name)
                    unit.with_suffix(".o").touch()
            (src / "kyber.so").touch()

        with tempfile.TemporaryDirectory() as folder, patch("subprocess.run", side_effect=make):
            work = Path(folder)
            (work / "lib").mkdir()
            m.build(work, work, work / "lib", None)
            removed.clear()
            m.build(work, work, work / "lib", notes)
        self.assertEqual(removed, ["worker.c"])

    def test_unrelocated_install_is_refused_before_copying_libraries(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            with patch("shutil.copy2"), patch("shutil.copytree") as copy, \
                    patch("subprocess.check_output", return_value="/usr/share/postgresql\n"):
                with self.assertRaisesRegex(m.HarnessError, "did not relocate"):
                    m.private_postgres(root / "bin", root)
                copy.assert_not_called()

    def test_failed_start_setup_and_workload_stop_only_our_server(self):
        for failure in ("start", "psql", "workload", "stop"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as folder:
                work = Path(folder)
                data = work / "data"
                calls = []

                def command(args, **kwargs):
                    op = args[-1] if args[0].name == "pg_ctl" else args[0].name
                    calls.append(op)
                    if op == "initdb":
                        data.mkdir()
                    if op == "start":
                        (data / "postmaster.pid").touch()
                    if op in ("initdb", "start", "stop"):
                        self.assertEqual(args[args.index("-D") + 1], data)
                    if op == failure:
                        raise subprocess.CalledProcessError(1, args)
                    if op == "stop":
                        (data / "postmaster.pid").unlink()

                def workload(url, log):
                    if failure == "workload":
                        raise m.HarnessError("bad result")

                with patch("subprocess.run", side_effect=command):
                    with self.assertRaises((m.HarnessError, subprocess.CalledProcessError)):
                        m.server(work / "bin", work, 55400, workload)
                self.assertEqual(calls[-1], "stop")
                self.assertEqual(data.exists(), failure == "stop")


if __name__ == "__main__":
    unittest.main()
