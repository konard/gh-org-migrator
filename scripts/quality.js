import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { changes } from "./release.js";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const files = git("ls-files", "-z").split("\0").filter(Boolean);
const read = (file) => readFileSync(file, "utf8");
const check = (value, message) => {
  if (!value) throw Error(message);
};
changes();
for (const file of files) {
  if (!/\.(?:js|md|ya?ml)$/.test(file)) continue;
  const text = read(file);
  check(
    text.trimEnd().split("\n").length <= (file.endsWith(".md") ? 2500 : 1000),
    "Oversize " + file,
  );
  if (file.endsWith(".md")) {
    for (const [, target] of text.matchAll(/\]\(([^ )]+)\)/g)) {
      if (/^https?:/.test(target)) new URL(target);
      else
        check(
          existsSync(resolve(dirname(file), target.split("#")[0])),
          `Broken link ${target} in ${file}`,
        );
    }
  }
  if (file.startsWith(".github/workflows/")) {
    const workflow = parse(text);
    for (const [name, job] of Object.entries(workflow.jobs)) {
      check(
        job["timeout-minutes"] > 0 && job["timeout-minutes"] <= 30,
        "Missing or excessive timeout for " + name,
      );
      check(job["runs-on"] === "ubuntu-24.04", "Pin the runner for " + name);
    }
    for (const input of Object.values(
      workflow.on.workflow_dispatch?.inputs ?? {},
    ))
      check(
        !input.required || Object.hasOwn(input, "default"),
        "Missing dispatch default",
      );
  }
}
for (const section of [
  "Installation",
  "Synchronization",
  "Tests",
  "Publishing",
])
  check(read("README.md").includes("## " + section), "Missing " + section);
if (process.env.GITHUB_EVENT_NAME === "pull_request") {
  const base = process.env.COMPARE_BASE;
  check(
    JSON.parse(git("show", base + ":package.json")).version ===
      JSON.parse(read("package.json")).version,
    "Use a changeset instead of editing version",
  );
  const paths = git("diff", "--name-only", base, "HEAD").split("\n");
  if (
    paths.some((p) =>
      /^(?:src\/|scripts\/|\.github\/workflows\/|[^/]+\.js$|package(-lock)?\.json$|yarn.lock$)/.test(
        p,
      ),
    )
  ) {
    const added = git(
      "diff",
      "--diff-filter=A",
      "--name-only",
      base,
      "HEAD",
    ).split("\n");
    check(
      changes().some((change) => added.includes(change.file)),
      "Add a new .changeset/*.md file",
    );
  }
}
