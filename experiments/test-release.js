import test from "node:test";
import assert from "node:assert/strict";
import { bump, changes } from "../scripts/release.js";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

test("release takes the largest bump, or recovers without a bump", () => {
  assert.equal(bump("0.0.1", []), "0.0.1");
  assert.equal(
    bump("0.0.1", [{ level: "patch" }, { level: "minor" }]),
    "0.1.0",
  );
  assert.equal(
    bump("1.2.3", [{ level: "major" }, { level: "minor" }]),
    "2.0.0",
  );
  assert.doesNotThrow(changes);
});

test("only trusted release jobs can request OIDC and manual runs default to checks", () => {
  const workflow = parse(readFileSync(".github/workflows/test.yml", "utf8"));
  assert.equal(workflow.on.workflow_dispatch.inputs.publish.default, false);
  assert.deepEqual(workflow.on.pull_request.types, [
    "synchronize",
    "ready_for_review",
  ]);
  const { jobs } = workflow;
  for (const [name, job] of Object.entries(jobs)) {
    if (job.permissions?.["id-token"] === "write") {
      assert.ok(["preflight", "release"].includes(name));
      assert.match(job.if, /refs\/heads\/main/);
    }
  }
  assert.equal(jobs.release.concurrency["cancel-in-progress"], false);
  assert.ok(jobs.release.needs.includes("preflight"));
  assert.ok(jobs.release.needs.includes("full"));
});
