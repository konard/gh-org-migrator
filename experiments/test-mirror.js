import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirror, readArchive } from "../src/git.js";

test("a real mirror preserves refs, history and destination-only work unless exact is requested", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mirror-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [source, target, dir] = ["a", "b", "cache"].map((n) => join(root, n));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=A", "-c", "user.email=a@example.org", ...args],
      { encoding: "utf8" },
    ).trim();
  const src = (...args) => git("-C", source, ...args);
  const dst = (...args) => git("-C", target, ...args);
  git("init", "-q", "-b", "main", source);
  git("init", "--bare", "-q", "-b", "main", target);
  const sync = (opts = {}) => mirror({ source, target, dir, ...opts });
  assert.deepEqual(sync().changes, []);
  src("commit", "-qm", "first", "--allow-empty");
  src("branch", "topic/x");
  src("tag", "-a", "one", "-m", "release");
  src("notes", "add", "-m", "note");
  assert.equal(sync({ dryRun: true }).changes.length, 4);
  assert.equal(dst("for-each-ref"), "");
  sync();
  assert.equal(src("show-ref"), dst("show-ref"));
  assert.deepEqual(sync().changes, []);
  dst("branch", "extra");
  src("branch", "-D", "topic/x");
  src("commit", "-qm", "second", "--allow-empty");
  sync();
  assert.match(dst("show-ref"), /extra/);
  const second = src("rev-parse", "HEAD");
  src("reset", "--hard", "HEAD~");
  assert.throws(() => sync(), /rejected/);
  sync({ exact: true });
  assert.equal(src("show-ref"), dst("show-ref"));
  assert.equal(
    git("-C", dir, "rev-parse", "refs/git-hosting-sync/history/" + second),
    second,
  );
  src("update-ref", "refs/pull/42/head", second);
  const archive = {
    reviewRefs: "pull",
    metadata: { issues: [{ title: "first" }] },
    archiveBranch: "backup",
  };
  sync(archive);
  assert.deepEqual(sync(archive).changes, []);
  assert.deepEqual(JSON.parse(dst("show", "backup:snapshot.json")).reviews, {
    42: second,
  });
  assert.doesNotMatch(dst("show-ref"), /refs\/pull/);
  archive.metadata.issues[0].title = "edited";
  sync(archive);
  assert.equal(
    JSON.parse(dst("show", "backup~:snapshot.json")).issues[0].title,
    "first",
  );
  assert.equal(
    JSON.parse(dst("show", "backup:snapshot.json")).issues[0].title,
    "edited",
  );
  assert.throws(() => sync({ ...archive, archiveBranch: "main" }), /collides/);
  assert.throws(() => sync({ target: source }), /identical/);
});

test(
  "LFS backups transfer the object behind the pointer",
  { skip: spawnSync("git", ["lfs", "version"]).status !== 0, timeout: 30000 },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "mirror-lfs-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const [source, target, dir] = ["source", "target", "cache"].map((n) =>
      join(root, n),
    );
    const git = (...args) =>
      execFileSync(
        "git",
        ["-c", "user.name=A", "-c", "user.email=a@example.org", ...args],
        { cwd: root, encoding: "utf8" },
      ).trim();
    const src = (...args) => git("-C", source, ...args);
    git("init", "-q", "-b", "main", source);
    git("init", "-q", "--bare", "-b", "main", target);
    src("lfs", "install", "--local");
    src("lfs", "track", "*.bin");
    writeFileSync(join(source, "tiny.bin"), "contents");
    src("add", ".");
    src("commit", "-qm", "add LFS");
    assert.match(src("show", "HEAD:tiny.bin"), /^version https:\/\/git-lfs/);
    mirror({ source, target, dir, lfs: true });
    git("clone", "-q", "--no-checkout", target, "restore");
    git("-C", "restore", "lfs", "install", "--local");
    git("-C", "restore", "checkout", "-q", "main");
    assert.equal(
      readFileSync(join(root, "restore/tiny.bin"), "utf8"),
      "contents",
    );
  },
);

test("a snapshot larger than the Git command output buffer can be restored", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mirror-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [source, target, dir, restore] = ["a", "b", "cache", "restore"].map(
    (n) => join(root, n),
  );
  for (const repo of [source, target])
    execFileSync("git", ["init", "--bare", "-q", repo]);
  // Use multibyte text so the byte count exceeds 32 MiB with a smaller JS string.
  const length = 11 * 1024 * 1024;
  mirror({
    source,
    target,
    dir,
    metadata: { sourceId: "test", text: "備".repeat(length) },
    archiveBranch: "backup",
  });
  assert.equal(readArchive(restore, target, "backup").text.length, length);
});
