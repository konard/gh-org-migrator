import test from "node:test";
import assert from "node:assert/strict";
import { bump, changes, preflight } from "../scripts/release.js";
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

test("preflight reports manual bootstrap steps before requesting any OIDC credentials", async () => {
  await assert.rejects(
    preflight(
      { GITHUB_REPOSITORY: "konard/gh-org-migrator" },
      async () => new Response(null, { status: 404 }),
    ),
    /transfer[\s\S]*manually[\s\S]*id-token/,
  );
});

test("trusted publisher checks npm exchange without publishing or storing credentials", async () => {
  const env = {
    GITHUB_REPOSITORY: "link-foundation/git-hosting-sync",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner",
  };
  const calls = [];
  await preflight(env, async (url, options) => {
    calls.push({ url: new URL(url), ...options });
    return Response.json(
      [
        { name: "git-hosting-sync" },
        { value: "proof" },
        { token: "temporary" },
      ][calls.length - 1],
    );
  });
  assert.equal(calls.length, 3);
  assert.equal(
    calls[1].url.searchParams.get("audience"),
    "npm:registry.npmjs.org",
  );
  assert.equal(calls[1].headers.Authorization, "Bearer runner");
  assert.equal(calls[2].headers.Authorization, "Bearer proof");
  assert.equal(calls[2].method, "POST");
  assert.equal(
    calls[2].url.href,
    "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/git-hosting-sync",
  );
});
