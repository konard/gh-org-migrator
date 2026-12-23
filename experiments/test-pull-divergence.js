import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { runPushCodeCLI } from "./git-push-test-helper.js";

const name = "example";

for (const [platform, script] of [
  ["github", "push-code-commits.js"],
  ["gitflic", "push-code-commits-to-gitflic.js"],
]) {
  function migrate(strategy, { dirty = false, failStash = false } = {}) {
    return runPushCodeCLI({
      script,
      repositories: [{ name }],
      imports: ["push-prompt-fixture.js"],
      setup(context) {
        const { git, dataDir, env } = context;
        delete env.SOURCE_PULL_STRATEGY;
        if (strategy) env.SOURCE_PULL_STRATEGY = strategy;
        if (strategy === "retry") {
          env.PUSH_TEST_PROMPTS = path.join(context.directory, "prompts");
          env.PUSH_TEST_ANSWERS = "[false]";
        }
        if (failStash) {
          env.REAL_GIT_PATH = env.PATH;
          env.PATH = context.directory + path.delimiter + env.PATH;
          fs.writeFileSync(
            path.join(context.directory, "git"),
            `#!/bin/sh
export PATH="$REAL_GIT_PATH"
if [ "$1" = stash ]; then
  echo "cannot save stash" >&2
  exit 1
fi
exec git "$@"
`,
            { mode: 0o755 },
          );
        }
        const clone = path.join(dataDir, name);
        git(["commit", "-qm", "base", "--allow-empty"], clone);
        git(["branch", "topic/next"], clone);
        git(["commit", "-qm", "source", "--allow-empty"], clone);
        git(["push", "-q", "--all", "origin"], clone);
        git(["reset", "--hard", "HEAD~"], clone);
        git(["commit", "-qm", "local", "--allow-empty"], clone);
        context.localTip = git(["rev-parse", "HEAD"], clone).trim();
        if (dirty) {
          fs.writeFileSync(path.join(clone, "tracked"), "staged");
          git(["add", "tracked"], clone);
          fs.writeFileSync(path.join(clone, "tracked"), "unstaged");
          fs.writeFileSync(path.join(clone, "new"), "untracked");
        }
      },
      inspect({ git, dataDir, targets, source, localTip, env }) {
        const clone = path.join(dataDir, name);
        const target = targets[platform](name);
        const refs = (prefix) =>
          git(["for-each-ref", "--format=%(objectname)", prefix], clone).trim();
        const stash = refs("refs/stash");
        return {
          prompted:
            env.PUSH_TEST_PROMPTS && fs.existsSync(env.PUSH_TEST_PROMPTS),
          localTip,
          sourceTip: git(["rev-parse", "main"], source(name)).trim(),
          history: git(["rev-list", "--all"], target).trim().split("\n"),
          main: refs("refs/heads/main"),
          backup: refs("refs/gh-org-migrator/backups"),
          statusText: git(["status", "--porcelain"], clone),
          saved:
            stash &&
            ["^2:tracked", ":tracked", "^3:new"].map((file) =>
              git(["show", stash + file], clone),
            ),
        };
      },
    });
  }

  test(`${platform} automatically merges divergent source commits`, () => {
    const result = migrate();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.history.includes(result.localTip));
    assert.ok(result.history.includes(result.sourceTip));
    assert.equal(result.backup, "");
  });

  test(`${platform} backs up commits and stashes work before resetting a divergent branch`, () => {
    const result = migrate("stash-reset", { dirty: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.backup, result.localTip);
    assert.deepEqual(result.saved, ["staged", "unstaged", "untracked"]);
    assert.equal(result.statusText, "");
    assert.equal(result.main, result.sourceTip);
    assert.ok(result.history.includes(result.sourceTip));
    assert.ok(!result.history.includes(result.localTip));
    assert.deepEqual(result[platform + "Refs"][name], [
      "refs/heads/main",
      "refs/heads/topic/next",
    ]);
  });

  test(`${platform} stops on divergence when recovery is disabled`, () => {
    const result = migrate("stop", { dirty: true });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Not possible to fast-forward/i);
    assert.doesNotMatch(result.stderr, /Unexpected prompt/);
    assert.equal(result.main, result.localTip);
    assert.match(result.statusText, /AM tracked/);
    assert.equal(result.saved, "");
    assert.deepEqual(result[platform + "Refs"][name], []);
  });

  test(`${platform} never resets or pushes after a failed stash`, () => {
    const result = migrate("stash-reset", { dirty: true, failStash: true });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cannot save stash/);
    assert.equal(result.main, result.localTip);
    assert.match(result.statusText, /AM tracked/);
    assert.deepEqual(result[platform + "Refs"][name], []);
  });

  test(`${platform} can prompt for a manual retry on divergence`, () => {
    const result = migrate("retry");
    assert.equal(result.status, 1);
    assert.ok(result.prompted);
    assert.equal(result.main, result.localTip);
    assert.deepEqual(result[platform + "Refs"][name], []);
  });

  test(`${platform} rejects unknown recovery strategies`, () => {
    const result = migrate("reset");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SOURCE_PULL_STRATEGY/);
    assert.equal(result.main, result.localTip);
    assert.deepEqual(result[platform + "Refs"][name], []);
  });
}
