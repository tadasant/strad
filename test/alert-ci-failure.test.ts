import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * `.github/workflows/alert-ci-failure.yml` pages #alerts for every failed run
 * on main. A Dependabot update job is reported by GitHub as one of those runs
 * (`event: dynamic`, `path: dynamic/dependabot/dependabot-updates`, named
 * "<ecosystem> in <dir> for <dep> - Update #<n>"), and a failed SECURITY
 * update is an advisory nothing patched. So it is relabelled, never silenced:
 * these tests run the workflow's own script, with no Slack credentials (it
 * then prints the payload and exits 0), and read the message it would post.
 */

type Step = { run?: string };
type Workflow = {
  jobs: { alert: { if: string; steps: Step[] } };
};

const workflow = parse(
  readFileSync(".github/workflows/alert-ci-failure.yml", "utf8"),
) as Workflow;
const script = workflow.jobs.alert.steps.find((s) => s.run)?.run ?? "";

function payloadText(workflowPath: string): string {
  const out = execFileSync("bash", ["-c", script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SLACK_BOT_TOKEN: "",
      SLACK_ALERTS_CHANNEL_ID: "",
      REPO: "tadasant/strad",
      SMOKE_TEST: "false",
      WORKFLOW_NAME:
        "npm_and_yarn in /servers/x-twitter/local, /servers/x-twitter/shared for ws - Update #1783504655",
      COMMIT_MESSAGE: "auth: a < b\n\nbody",
      COMMIT_AUTHOR: "Zimmer Agent",
      FAILED_RUN_ID: "49015438203",
      WORKFLOW_PATH: workflowPath,
    },
  });
  const json = out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1);
  return (JSON.parse(json) as { text: string }).text;
}

describe("alert-ci-failure.yml", () => {
  it("does not gate on the run's path or event kind, so a Dependabot run still pages", () => {
    const gate = workflow.jobs.alert.if;
    expect(gate).not.toMatch(/workflow_run\.path/);
    expect(gate).not.toMatch(/dynamic|dependabot/i);
    expect(gate).toMatch(/"failure"/);
    expect(gate).toMatch(/head_branch == 'main'/);
  });

  it("labels a failed Dependabot update and links the open alerts", () => {
    const text = payloadText("dynamic/dependabot/dependabot-updates");
    expect(text).toContain("Dependabot could not complete an update on `main`");
    expect(text).toContain("a known vulnerability is still unpatched");
    expect(text).toContain(
      "https://github.com/tadasant/strad/security/dependabot",
    );
    expect(text).toContain("actions/runs/49015438203|View the failed run");
    expect(text).not.toContain("*Commit:*");
    expect(text).not.toContain("CI failure");
  });

  it("keeps the CI failure page for every other workflow", () => {
    const text = payloadText(".github/workflows/ci.yml");
    expect(text).toContain("CI failure on `main`");
    expect(text).toContain("*Commit:* auth: a &lt; b — _Zimmer Agent_");
    expect(text).not.toContain("Dependabot");
  });
});
