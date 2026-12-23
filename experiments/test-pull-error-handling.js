import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { runPushCodeCLI } from "./git-push-test-helper.js";

const name = "chatgpt-azure";
const feature = "documentation/upgrade_readme";

function runMigration(script, answers) {
  return runPushCodeCLI({
    script,
    repositories: [{ name }],
    imports: ["push-prompt-fixture.js"],
    setup({ directory, dataDir, git, env }) {
      const clone = path.join(dataDir, name);
      git(["commit", "-qm", "Initial", "--allow-empty"], clone);
      git(["branch", feature], clone);
      git(["tag", "v1"], clone);
      git(["push", "-q", "--all", "origin"], clone);
      git(["push", "-q", "--tags", "origin"], clone);
      // Leave local main behind so retrying must actually import a new commit.
      git(["commit", "-qm", "New source tip", "--allow-empty"], clone);
      git(["push", "-q", "origin", "main"], clone);
      git(["reset", "--hard", "HEAD~"], clone);

      // A connection failure must never trigger even explicitly enabled resets.
      env.SOURCE_PULL_STRATEGY = "stash-reset";
      env.PUSH_TEST_PROMPTS = path.join(directory, "prompts");
      env.PUSH_TEST_ANSWERS = JSON.stringify(answers);
      env.REAL_GIT_PATH = env.PATH;
      env.PATH = directory + path.delimiter + env.PATH;
      // Let fetch and the first branch succeed, then fail two pulls on main.
      fs.writeFileSync(
        path.join(directory, "git"),
        `#!/bin/sh
export PATH="$REAL_GIT_PATH"
if [ "$1" = pull ] && [ "$(git branch --show-current)" = main ]; then
  echo pull >> "$PUSH_TEST_PROMPTS.attempts"
  if [ "$(wc -l < "$PUSH_TEST_PROMPTS.attempts")" -le 2 ]; then
    echo "fatal: unable to access 'https://github.com/deep-foundation/chatgpt-azure.git/': Failed to connect to github.com port 443 after 10 ms: Couldn't connect to server" >&2
    exit 128
  fi
fi
exec git "$@"
`,
        { mode: 0o755 },
      );
    },
    inspect({ env, git, source, targets }) {
      const log = env.PUSH_TEST_PROMPTS;
      const tip = (repo) => git(["rev-parse", "main"], repo);
      const target = script.includes("gitflic")
        ? targets.gitflic(name)
        : targets.github(name);
      return {
        prompts: fs.existsSync(log)
          ? fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse)
          : [],
        attempts: fs.existsSync(log + ".attempts")
          ? fs
              .readFileSync(log + ".attempts", "utf8")
              .trim()
              .split("\n").length
          : 0,
        sourceTip: tip(source(name)),
        targetTip: git(["branch", "--list", "main"], target)
          ? tip(target)
          : null,
      };
    },
  });
}

for (const [platform, script] of [
  ["github", "push-code-commits.js"],
  ["gitflic", "push-code-commits-to-gitflic.js"],
]) {
  test(`${platform} stops before pushing any branch or tag when a pull retry is declined`, () => {
    const result = runMigration(script, [false]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stdout,
      /Pulled latest changes for branch: documentation\/upgrade_readme/,
    );
    assert.match(
      result.stderr,
      /Error pulling latest changes for branch: main: .*Couldn't connect to server/,
    );
    assert.equal(result.attempts, 1);
    assert.equal(result.prompts.length, 1);
    assert.equal(result.prompts[0].question.default, false);
    assert.match(result.prompts[0].question.message, /main/);
    assert.deepEqual(result[platform + "Refs"][name], []);
    assert.doesNotMatch(
      result.stdout,
      /pushed successfully|Data uploading completed/,
    );
  });

  test(`${platform} retries the failed pull until the latest source tip can be pushed`, () => {
    const result = runMigration(script, [true, true]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.attempts, 3);
    assert.equal(result.prompts.length, 2);
    assert.equal(result.targetTip, result.sourceTip);
    assert.deepEqual(result[platform + "Refs"][name], [
      `refs/heads/${feature}`,
      "refs/heads/main",
      "refs/tags/v1",
    ]);
    assert.match(result.stdout, /Data uploading completed/);
  });
}
