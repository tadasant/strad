#!/usr/bin/env python3
"""Decide whether a failed `xcodebuild test-without-building` may be run once more.

    python3 ios/tools/ui_test_bootstrap.py <xcodebuild-output-file>

Exit 0, after printing the reason, when the run is RETRYABLE: the test runner never got as far
as starting a test, and xcodebuild named one of the bootstrap failures in BOOTSTRAP_FAILURES.
Exit 1 for everything else, which `ios/bin/ui-test` reports as the failure it is.

The rule has two halves and both must hold:

* NO TEST RAN. If xcodebuild printed a single line of a suite or a case starting, passing,
  failing or being skipped (in the serial or the parallel-testing form), an `Executed N tests`
  tally with N > 0, or an assertion's `error: -[…]` line, the runner bootstrapped, and
  whatever failed after that is a verdict on the app or the tests: an assertion, a timeout in
  a test, an app crash in a test. None of those is ever retried, whatever else the output says.
* A NAMED BOOTSTRAP FAILURE. An unrecognised failure before any test started (a missing
  scheme, a build product that is not there, a signing error) is not retried either.

Run 47593782483 attempt 1 is the worked example: the simulator was booted and `bootstatus`
had returned, the runner printed "Running tests...", then stalled inside XCTest's own
bootstrap for four minutes until its stall handler killed it. A plain re-run passed with no
change. A runner that crashes at bootstrap EVERY time still fails, one attempt later.
"""

from __future__ import annotations

import re
import sys

# Matched anywhere in xcodebuild's output, which is safe only because of the no-test-started
# half of the rule. Each is XCTest or the simulator failing to bring the runner up, never a
# verdict on a test.
BOOTSTRAP_FAILURES = (
    # Run 47593782483: "Early unexpected exit, operation never finished bootstrapping - no
    # restart will be attempted. (Underlying Error: The test runner crashed while preparing to
    # run tests: StradUITests-Runner at -[XCTWaiter(StallHandling) handleStalledWait:])"
    "operation never finished bootstrapping",
    "The test runner crashed while preparing to run tests",
    "Test runner exited before starting test execution",
    "Failed to install or launch the test runner",
    "The test runner timed out while preparing to run tests",
    "The test runner hung before establishing connection",
)

# xcodebuild's own lines for a test that ran. Serial runs print `Test Case '-[C t]' started.`;
# parallel testing prints only `Test case 'C.t()' passed on 'Clone 1 of …'`, hence the case
# and the outcomes.
TEST_RAN = re.compile(
    r"^\s*Test (?:Suite|Case) '[^']+' (?:started|passed|failed|skipped)"
    r"|^\s*Executed [1-9][0-9]* tests?"
    r"|error: -\[",
    re.MULTILINE | re.IGNORECASE,
)


def retryable(output: str) -> str | None:
    """The bootstrap failure that makes this run retryable, or None if it must fail."""
    if TEST_RAN.search(output):
        return None
    for marker in BOOTSTRAP_FAILURES:
        if marker in output:
            return marker
    return None


def main() -> None:
    if len(sys.argv) != 2:
        print("usage: ui_test_bootstrap.py <xcodebuild-output-file>", file=sys.stderr)
        sys.exit(2)
    with open(sys.argv[1], encoding="utf-8", errors="replace") as f:
        reason = retryable(f.read())
    if reason is None:
        print("not a test-runner bootstrap failure: not retried")
        sys.exit(1)
    print(f"the test runner never started a test: {reason}")


if __name__ == "__main__":
    main()
