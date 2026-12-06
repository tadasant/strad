"""Tests for `ui_test_bootstrap.py`: what `ios/bin/ui-test` runs again, and what it never does.

    python3 -m unittest discover -s ios/tools

The outputs below are trimmed from real `xcodebuild test-without-building` runs of
`StradUITests` on the `xcode-27` runner. The command-line tests run the script itself, the
way `ios/bin/ui-test` does, and check its exit code. `UiTestScriptTest` runs `ios/bin/ui-test`
end to end against stand-in `xcodebuild`, `xcrun` and `plutil` on PATH, so the retry loop is
proved on Linux and in CI without a simulator: a failing test still fails it.
"""

from __future__ import annotations

import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ui_test_bootstrap as boot  # noqa: E402

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ui_test_bootstrap.py")

# Run 47593782483, attempt 1: the runner stalled in XCTest's bootstrap and was killed.
BOOTSTRAP_CRASH = """\
Writing result bundle at path:
\t/Users/runner/work/_temp/ui-test/StradUITests.xcresult
2026-12-06 01:44:42.158342+0000 StradUITests-Runner[15902:50167] [Default] Running tests...
2026-12-06 01:48:47.082 xcodebuild[14889:47170] [MT] IDETestOperationsObserverDebug: 287.051 elapsed -- Testing started completed.
Testing failed:
\tStradUITests-Runner (15902) encountered an error (Early unexpected exit, operation never finished bootstrapping - no restart will be attempted. (Underlying Error: The test runner crashed while preparing to run tests: StradUITests-Runner at -[XCTWaiter(StallHandling) handleStalledWait:]))
Test session results, code coverage, and logs:
\t/Users/runner/work/_temp/ui-test/StradUITests.xcresult
** TEST EXECUTE FAILED **
"""

# A real assertion failure: the shape of run 47163651554 (ZimmerButtonUITests, #575).
ASSERTION_FAILURE = """\
2026-12-03 10:01:02.000000+0000 StradUITests-Runner[1:2] [Default] Running tests...
Test Suite 'All tests' started at 2026-12-03 10:01:05.000.
Test Suite 'StradUITests.xctest' started at 2026-12-03 10:01:05.000.
Test Suite 'ZimmerButtonUITests' started at 2026-12-03 10:01:05.000.
Test Case '-[StradUITests.ZimmerButtonUITests testZimmerButtonOpensSheet]' started.
/Users/runner/work/strad/strad/ios/App/StradUITests/ZimmerButtonUITests.swift:42: error: -[StradUITests.ZimmerButtonUITests testZimmerButtonOpensSheet] : XCTAssertTrue failed
Test Case '-[StradUITests.ZimmerButtonUITests testZimmerButtonOpensSheet]' failed (12.345 seconds).
Test Suite 'All tests' failed at 2026-12-03 10:01:20.000.
\t Executed 10 tests, with 1 failure (0 unexpected) in 120.0 (120.1) seconds
Testing failed:
\tXCTAssertTrue failed
** TEST EXECUTE FAILED **
"""

# An app that crashes inside a test is a test failure, even if a bootstrap phrase appears too.
APP_CRASH_IN_A_TEST = """\
Test Suite 'All tests' started at 2026-12-06 02:00:10.188.
Test Case '-[StradUITests.HomeAndAppUITests testHome]' started.
Strad (123) encountered an error (Early unexpected exit, operation never finished bootstrapping - no restart will be attempted.)
** TEST EXECUTE FAILED **
"""

# Parallel testing prints no `started` lines, only outcomes per clone.
PARALLEL_FAILURE_THEN_RUNNER_CRASH = """\
Test case 'HomeAndAppUITests.testHome()' failed on 'Clone 1 of iPhone 18 Pro - StradUITests-Runner (123)' (12.000 seconds)
Testing failed:
\tStradUITests-Runner (124) encountered an error (Early unexpected exit, operation never finished bootstrapping - no restart will be attempted.)
** TEST EXECUTE FAILED **
"""

# A failure before any test that is not a bootstrap failure: a scheme that does not exist.
NOT_BOOTSTRAP = """\
xcodebuild: error: The project named "Strad" does not contain a scheme named "StradUITest".
** TEST EXECUTE FAILED **
"""


class RetryableTest(unittest.TestCase):
    def test_the_runner_crashing_at_bootstrap_is_retried(self) -> None:
        self.assertEqual(boot.retryable(BOOTSTRAP_CRASH), "operation never finished bootstrapping")

    def test_each_bootstrap_failure_alone_is_retried(self) -> None:
        for marker in boot.BOOTSTRAP_FAILURES:
            with self.subTest(marker=marker):
                self.assertEqual(boot.retryable(f"Testing failed:\n\t{marker}\n"), marker)

    def test_an_assertion_failure_is_never_retried(self) -> None:
        self.assertIsNone(boot.retryable(ASSERTION_FAILURE))

    def test_a_bootstrap_phrase_after_a_test_started_is_not_retried(self) -> None:
        self.assertIsNone(boot.retryable(APP_CRASH_IN_A_TEST))

    def test_a_parallel_testing_failure_is_not_retried(self) -> None:
        self.assertIsNone(boot.retryable(PARALLEL_FAILURE_THEN_RUNNER_CRASH))

    def test_a_tally_of_executed_tests_is_not_retried(self) -> None:
        output = (
            "\t Executed 3 tests, with 1 failure (0 unexpected) in 9.0 (9.1) seconds\n"
            "Test runner exited before starting test execution\n"
        )
        self.assertIsNone(boot.retryable(output))

    def test_an_unrecognised_failure_before_any_test_is_not_retried(self) -> None:
        self.assertIsNone(boot.retryable(NOT_BOOTSTRAP))

    def test_a_run_with_no_output_is_not_retried(self) -> None:
        self.assertIsNone(boot.retryable(""))


class CommandLineTest(unittest.TestCase):
    def _run(self, output: str) -> int:
        with tempfile.NamedTemporaryFile("w", suffix=".log", delete=False) as f:
            f.write(output)
        try:
            return subprocess.run(
                [sys.executable, SCRIPT, f.name], capture_output=True, text=True
            ).returncode
        finally:
            os.unlink(f.name)

    def test_a_bootstrap_crash_exits_zero(self) -> None:
        self.assertEqual(self._run(BOOTSTRAP_CRASH), 0)

    def test_an_assertion_failure_exits_one(self) -> None:
        self.assertEqual(self._run(ASSERTION_FAILURE), 1)

    def test_a_missing_argument_exits_two(self) -> None:
        result = subprocess.run([sys.executable, SCRIPT], capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)


UI_TEST = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bin", "ui-test")

# Stand-ins for the three Apple tools `ios/bin/ui-test` calls. Every call is appended to
# $STUB_CALLS. `xcodebuild test-without-building` replays the next of the comma-separated
# outputs in $STUB_RUNS, each a file in $STUB_DIR named `<name>.out` with its exit code in
# `<name>.code`.
XCODEBUILD = r"""#!/usr/bin/env bash
echo "xcodebuild $*" >> "$STUB_CALLS"
case "$1" in
  -version) echo "Xcode 27.1"; exit 0 ;;
esac
action="$1"; shift
configuration="" derived="" result=""
while [ $# -gt 0 ]; do
  case "$1" in
    -configuration) configuration="$2"; shift 2 ;;
    -derivedDataPath) derived="$2"; shift 2 ;;
    -resultBundlePath) result="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "$action" = build-for-testing ]; then
  app="$derived/Build/Products/$configuration-iphonesimulator/Strad.app"
  mkdir -p "$app"
  printf 'StradBuildEnvironment=staging\nStradDefaultBaseURL=https://ui-test.invalid\n' > "$app/Info.plist"
  exit 0
fi
n=$(( $(cat "$STUB_DIR/count" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$STUB_DIR/count"
run=$(printf '%s' "$STUB_RUNS" | cut -d, -f"$n")
[ -n "$run" ] || { echo "stub: no run $n" >&2; exit 99; }
[ -d "$result" ] && { echo "stub: result bundle exists: $result" >&2; exit 98; }
[ -f "$STUB_DIR/$run.nobundle" ] || mkdir -p "$result"
cat "$STUB_DIR/$run.out"
exit "$(cat "$STUB_DIR/$run.code")"
"""

XCRUN = r"""#!/usr/bin/env bash
echo "xcrun $*" >> "$STUB_CALLS"
if [ "$1" = --sdk ]; then echo 27.1; exit 0; fi
case "$2" in
  list) echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-27-0":[{"name":"iPhone 18 Pro","udid":"SIM-UDID","isAvailable":true}]}}' ;;
  launch) exit 1 ;;
esac
exit 0
"""

PLUTIL = r"""#!/usr/bin/env bash
sed -n "s/^$2=//p" "$6"
"""

PASS = "Test Suite 'All tests' started at 2026-12-06 02:00:10.188.\n** TEST EXECUTE SUCCEEDED **\n"


class UiTestScriptTest(unittest.TestCase):
    """`ios/bin/ui-test` itself, with the simulator and Xcode stood in for."""

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()
        self.bin = os.path.join(self.tmp, "bin")
        self.stubs = os.path.join(self.tmp, "stubs")
        os.makedirs(self.bin)
        os.makedirs(self.stubs)
        for name, body in (("xcodebuild", XCODEBUILD), ("xcrun", XCRUN), ("plutil", PLUTIL)):
            path = os.path.join(self.bin, name)
            with open(path, "w") as f:
                f.write(body)
            os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR)
        for name, output, code in (
            ("bootstrap", BOOTSTRAP_CRASH, 65),
            ("assertion", ASSERTION_FAILURE, 65),
            ("pass", PASS, 0),
        ):
            with open(os.path.join(self.stubs, name + ".out"), "w") as f:
                f.write(output)
            with open(os.path.join(self.stubs, name + ".code"), "w") as f:
                f.write(str(code))
        for name in ("bootstrap-nobundle",):
            shutil.copy(os.path.join(self.stubs, "bootstrap.out"), os.path.join(self.stubs, name + ".out"))
            shutil.copy(os.path.join(self.stubs, "bootstrap.code"), os.path.join(self.stubs, name + ".code"))
            open(os.path.join(self.stubs, name + ".nobundle"), "w").close()
        self.calls = os.path.join(self.tmp, "calls")
        self.artifacts = os.path.join(self.tmp, "artifacts")

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _ui_test(self, *runs: str, github: bool = False) -> subprocess.CompletedProcess[str]:
        env = {
            k: v for k, v in os.environ.items() if k not in ("GITHUB_ACTIONS", "STRAD_IOS_BASE_URL")
        }
        if github:
            env["GITHUB_ACTIONS"] = "true"
        env.update(
            PATH=self.bin + os.pathsep + env.get("PATH", ""),
            STUB_CALLS=self.calls,
            STUB_DIR=self.stubs,
            STUB_RUNS=",".join(runs),
        )
        return subprocess.run(
            [
                "bash",
                UI_TEST,
                "--configuration",
                "Staging",
                "--base-url",
                "https://ui-test.invalid",
                "--artifacts",
                self.artifacts,
            ],
            env=env,
            capture_output=True,
            text=True,
        )

    def _test_runs(self) -> int:
        with open(self.calls) as f:
            return sum(1 for line in f if line.startswith("xcodebuild test-without-building"))

    def test_a_passing_run_runs_once(self) -> None:
        result = self._ui_test("pass")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self._test_runs(), 1)

    def test_a_failing_test_fails_the_script_without_a_second_run(self) -> None:
        # The run a real failure is: had it been retried, the stand-in's second run would pass.
        result = self._ui_test("assertion", "pass")
        self.assertEqual(result.returncode, 1)
        self.assertIn("the UI tests failed (exit 65)", result.stderr)
        self.assertNotIn("RETRYING", result.stdout)
        self.assertEqual(self._test_runs(), 1)

    def test_a_bootstrap_crash_is_run_once_more_and_its_bundle_kept(self) -> None:
        result = self._ui_test("bootstrap", "pass")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("RETRYING: the test runner never started a test", result.stdout)
        self.assertEqual(self._test_runs(), 2)
        self.assertTrue(
            os.path.isdir(os.path.join(self.artifacts, "StradUITests.attempt1.xcresult"))
        )
        with open(self.calls) as f:
            calls = f.read()
        self.assertIn("xcrun simctl shutdown SIM-UDID", calls)

    def test_a_bootstrap_crash_with_no_result_bundle_is_still_retried(self) -> None:
        result = self._ui_test("bootstrap-nobundle", "pass")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self._test_runs(), 2)

    def test_a_bootstrap_crash_then_a_failing_test_fails(self) -> None:
        result = self._ui_test("bootstrap", "assertion")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self._test_runs(), 2)

    def test_a_bootstrap_crash_every_time_fails_after_two_runs(self) -> None:
        result = self._ui_test("bootstrap", "bootstrap", "pass")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self._test_runs(), 2)

    def test_the_retry_is_annotated_on_github_actions(self) -> None:
        result = self._ui_test("bootstrap", "pass", github=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("::warning title=UI test runner bootstrap::", result.stdout)


if __name__ == "__main__":
    unittest.main()
