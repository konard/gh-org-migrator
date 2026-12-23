import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { sync, watch } from "../index.js";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "cache");
  const source = {
    provider: "git",
    kind: "user",
    owner: "dev",
    repo: "one",
    git: join(root, "{repo}"),
  };
  const target = { ...source, repo: "two" };
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "one");
  git(
    "-C",
    "one",
    "-c",
    "user.name=A",
    "-c",
    "user.email=a@example.org",
    "commit",
    "-qm",
    "first",
    "--allow-empty",
  );
  git("init", "-q", "--bare", "-b", "main", "two");
  return { root, git, config: { source, target, directory } };
}

test("CLI, dry run and consecutive polling passes over renamed repositories", async (t) => {
  const { root, git, config } = setup(t);
  const path = join(root, "sync.json");
  writeFileSync(path, JSON.stringify(config));
  const run = (...args) =>
    execFileSync(process.execPath, ["cli.js", "--config", path, ...args], {
      encoding: "utf8",
    });
  assert.match(run("--dry-run"), /1 ref changes/);
  assert.equal(git("-C", "two", "for-each-ref"), "");
  assert.match(run(), /1 ref changes/);
  assert.equal(
    git("-C", "two", "rev-parse", "HEAD"),
    git("-C", "one", "rev-parse", "HEAD"),
  );
  const controller = new AbortController();
  const messages = [];
  await watch(config, {
    signal: controller.signal,
    interval: 1,
    log: (line) => {
      messages.push(line);
      if (messages.length === 2) controller.abort();
    },
  });
  assert.equal(messages.length, 2);
  assert.match(messages[1], /0 ref changes/);
});

test("reject alias collisions, source overlap and ambiguous destructive switches before any write", async () => {
  const source = {
    provider: "git",
    kind: "org",
    owner: "example",
    repositories: ["a.b", "a-b"],
    git: "/src/{repo}",
  };
  const target = { provider: "gitflic", kind: "org", owner: "new" };
  await assert.rejects(sync({ source, target }), /collision/);
  await assert.rejects(sync({ source, target: source }), /overlaps/);
  await assert.rejects(sync({ source, target, exact: "false" }), /boolean/);
});

test("real Git and mocked GitHub to Forgejo sync creates once, records a snapshot and survives replay", async (t) => {
  const { config, git } = setup(t);
  config.source.provider = "github";
  config.source.extras = [];
  config.target.provider = "forgejo";
  config.target.web = "https://forge.example.org";
  config.target.kind = "org";
  config.archiveBranch = "backup";
  const issues = [],
    writes = [];
  let created = false;
  const transport = async (url, { method, body }) => {
    const route = url.pathname.replace("/api/v1", "");
    if (method === "POST") {
      writes.push(route);
      if (route === "/orgs/dev/repos") {
        created = true;
        return Response.json({ name: "two", private: true });
      }
      if (route.endsWith("/issues")) {
        const row = {
          ...JSON.parse(body),
          number: 1,
          state: "open",
          user: { id: 5 },
        };
        issues.push(row);
        return Response.json(row);
      }
    }
    if (route === "/repos/dev/one")
      return Response.json({ name: "one", private: true });
    if (route === "/repos/dev/two")
      return created
        ? Response.json({ name: "two", private: true })
        : new Response(null, { status: 404 });
    if (route === "/repos/dev/one/issues")
      return Response.json([
        { title: "new", number: 3, state: "open", body: "text" },
      ]);
    if (route === "/repos/dev/two/issues") return Response.json(issues);
    if (route.endsWith("/pulls") || route.endsWith("/comments"))
      return Response.json([]);
    throw Error("Unexpected route " + route);
  };
  await sync(config, { transport, log: () => {} });
  await sync(config, { transport, log: () => {} });
  assert.deepEqual(writes, ["/orgs/dev/repos", "/repos/dev/two/issues"]);
  const snapshot = JSON.parse(git("-C", "two", "show", "backup:snapshot.json"));
  assert.equal(snapshot.records[0].raw.number, 3);
  assert.equal(git("-C", "two", "rev-list", "--count", "backup"), "1");
});
