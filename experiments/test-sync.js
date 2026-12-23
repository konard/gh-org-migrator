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

test(
  "CLI, dry run and consecutive polling passes over renamed repositories",
  { timeout: 15000 },
  async (t) => {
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
  },
);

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
  const same = { provider: "github", owner: "dev", repo: "one", kind: "user" };
  await assert.rejects(
    sync({
      source: same,
      target: { ...same, git: "git@github.com:dev/one.git" },
    }),
    /overlaps/,
  );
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
  let created = false,
    indexed = false;
  const transport = async (url, { method, body }) => {
    const route = url.pathname.replace("/api/v1", "");
    if (method === "POST") {
      writes.push(route);
      if (route === "/orgs/dev/repos") {
        created = true;
        return Response.json({ name: "two", private: true, empty: true });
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
    if (route === "/user") return Response.json({ id: 5 });
    if (route === "/repos/dev/one")
      return Response.json({ name: "one", private: true });
    if (route === "/repos/dev/two") {
      if (!created) return new Response(null, { status: 404 });
      indexed = true;
      return Response.json({ name: "two", private: true, empty: false });
    }
    if (route === "/repos/dev/two/pulls" && !indexed)
      return new Response(null, { status: 404 });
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

test("restore a private issue and reply from a Git-only backup without copying its archive branch", async (t) => {
  const { config, root, git } = setup(t);
  const snapshot = join(root, "issues.json");
  writeFileSync(
    snapshot,
    JSON.stringify({
      sourceId: "original",
      repo: { private: false, default_branch: "main" },
      records: [
        {
          type: "issue",
          number: 3,
          state: "open",
          title: "A",
          body: "B",
          raw: { confidential: true },
          comments: [{ number: 42, body: "reply" }],
        },
      ],
    }),
  );
  config.source.snapshot = snapshot;
  config.archiveBranch = "backup";
  await sync(config, { log: () => {} });
  git("init", "-q", "--bare", "-b", "main", "three");
  const restore = {
    directory: config.directory,
    source: { ...config.target, archiveBranch: "backup" },
    target: { ...config.target, provider: "github", repo: "three" },
    exact: true,
  };
  const writes = [];
  let privateRepo = false;
  const transport = async (url, { method, body }) => {
    if (method === "GET")
      return Response.json(
        url.pathname.endsWith("/three")
          ? { private: privateRepo, default_branch: "old" }
          : [],
      );
    const data = JSON.parse(body);
    writes.push([method, url.pathname, data]);
    return Response.json({ ...data, state: "open", id: 9, number: 8 });
  };
  await assert.rejects(sync(restore, { transport }), /private to public/);
  assert.equal(writes.length, 0);
  privateRepo = true;
  await sync(restore, { transport, log: () => {} });
  assert.deepEqual(
    writes.map(([method, path]) => [method, path]),
    [
      ["PATCH", "/repos/dev/three"],
      ["POST", "/repos/dev/three/issues"],
      ["POST", "/repos/dev/three/issues/8/comments"],
    ],
  );
  assert.equal(writes[0][2].default_branch, "main");
  assert.match(writes[2][2].body, /^reply/);
  assert.equal(git("-C", "three", "show-ref"), git("-C", "one", "show-ref"));
});

test("SourceCraft private issues and unpublished comments cannot be restored publicly", async (t) => {
  const { config, root, git } = setup(t);
  config.source.snapshot = join(root, "backup.json");
  config.target.provider = "github";
  const transport = async (url, { method }) => {
    assert.equal(method, "GET");
    return Response.json({ private: false });
  };
  for (const record of [
    { raw: { visibility: "private" } },
    { comments: [{ raw: { is_published: false } }] },
  ]) {
    writeFileSync(
      config.source.snapshot,
      JSON.stringify({
        sourceId: "sourcecraft",
        repo: { visibility: "public" },
        records: [record],
      }),
    );
    await assert.rejects(sync(config, { transport }), /private to public/);
    assert.equal(git("-C", "two", "for-each-ref"), "");
  }
});

test("restore the snapshot ref set without unrelated backup branches, even in exact mode", async (t) => {
  const { config, root, git } = setup(t);
  config.archiveBranch = "metadata";
  const quiet = { log: () => {} };
  await sync(config, quiet);
  git("-C", "two", "branch", "backup-only");
  git("init", "--bare", "-q", "-b", "main", "three");
  const restore = {
    directory: join(root, "restore"),
    source: { ...config.target, archiveBranch: "metadata" },
    target: { ...config.target, repo: "three" },
    exact: true,
  };
  await sync(restore, quiet);
  assert.equal(git("-C", "three", "show-ref"), git("-C", "one", "show-ref"));
  git(
    "-C",
    "two",
    "update-ref",
    "refs/heads/main",
    git("-C", "two", "rev-parse", "metadata"),
  );
  await assert.rejects(sync(restore, quiet), /snapshot.*refs\/heads\/main/i);
  assert.equal(git("-C", "three", "show-ref"), git("-C", "one", "show-ref"));
});

test("resuming with a fresh cache appends to the same archive and rejects a different source", async (t) => {
  const { config, root, git } = setup(t);
  const quiet = { log: () => {} };
  config.archiveBranch = "metadata";
  await sync(config, quiet);
  const original = git("-C", "two", "rev-parse", "metadata");
  git("-C", "one", "branch", "new");
  config.directory = join(root, "fresh");
  await sync(config, quiet);
  assert.equal(git("-C", "two", "rev-parse", "metadata^"), original);
  const latest = git("-C", "two", "rev-parse", "metadata");
  // Return to the older cache after the other worker has published.
  config.directory = join(root, "cache");
  await sync(config, quiet);
  assert.equal(git("-C", "two", "rev-parse", "metadata"), latest);
  config.source.identity = "something else";
  config.directory = join(root, "foreign");
  await assert.rejects(sync(config, quiet), /archive.*source/i);
  assert.equal(git("-C", "two", "rev-parse", "metadata"), latest);
});
