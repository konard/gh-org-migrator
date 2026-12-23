import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";

export const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function remote(url) {
  if (typeof url !== "string" || !url || /^-|[\r\n\0]|^ext::/.test(url))
    throw Error("Invalid Git remote");
  if (/^https?:/.test(url)) {
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw Error("Use a Git credential helper instead of credentials in URLs");
    }
  }
  return /^(?:[\w+.-]+:|[^/]+@[^/]+:)/.test(url) ? url : resolve(url);
}

function git(cwd, args, input) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function refs(output) {
  return new Map(
    output
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [oid, name] = line.split(/\s+/);
        return [name, oid];
      }),
  );
}

// Keep the backup on its own ref, outside every mirrored namespace.
// The tree contains the original API responses, even for read-only fields.
export function snapshot(dir, data) {
  const run = (...args) => git(dir, args);
  const ref = "refs/git-hosting-sync/archive";
  const blob = git(
    dir,
    ["hash-object", "-w", "--stdin"],
    JSON.stringify(data, null, 2),
  );
  const tree = git(dir, ["mktree"], `100644 blob ${blob}\tsnapshot.json\n`);
  const previous = run("for-each-ref", "--format=%(objectname)", ref);
  if (previous && run("rev-parse", previous + "^{tree}") === tree)
    return previous;
  const commit = run(
    "-c",
    "user.name=git-hosting-sync",
    "-c",
    "user.email=sync@localhost",
    "commit-tree",
    tree,
    "-m",
    "Back up repository metadata",
    ...(previous ? ["-p", previous] : []),
  );
  run("update-ref", ref, commit, previous);
  return commit;
}

export function mirror({
  source,
  target,
  dir,
  exact = false,
  dryRun = false,
  lfs = false,
  metadata,
  archiveBranch,
  extraRefs = [],
}) {
  source = remote(source);
  target = remote(target);
  if (source === target) throw Error("Source and destination are identical");
  const prefixes = ["heads", "tags", "notes", ...extraRefs];
  if (
    prefixes.some(
      (prefix) => !/^[\w-]+$/.test(prefix) || prefix === "git-hosting-sync",
    )
  )
    throw Error("Invalid ref namespace");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const run = (...args) => git(dir, args);
  run("init", "--bare", "--quiet");
  const local = "refs/git-hosting-sync/source/";
  run(
    "fetch",
    "--no-tags",
    "--prune",
    "--no-write-fetch-head",
    "--",
    source,
    ...prefixes.map((prefix) => `+refs/${prefix}/*:${local}${prefix}/*`),
  );
  const desired = refs(
    run(
      "for-each-ref",
      "--format=%(objectname) refs/%(refname:strip=3)",
      local,
    ),
  );
  const current = refs(
    run(
      "ls-remote",
      "--refs",
      "--",
      target,
      ...prefixes.map((p) => `refs/${p}/*`),
    ),
  );
  const archive = archiveBranch && "refs/heads/" + archiveBranch;
  if (archive) {
    run("check-ref-format", archive);
    if (desired.has(archive))
      throw Error("Archive branch collides with source");
  }
  if (metadata) {
    const id = snapshot(dir, {
      ...metadata,
      refs: Object.fromEntries(desired),
    });
    if (archive) desired.set(archive, id);
  }
  const changes = [];
  const leases = new Map();
  for (const [ref, id] of desired) {
    if (current.get(ref) === id) continue;
    changes.push(`${id}:${ref}`);
    if (exact && ref !== archive)
      leases.set(ref, `--force-with-lease=${ref}:${current.get(ref) ?? ""}`);
  }
  if (exact)
    for (const [ref, id] of current) {
      if (
        desired.has(ref) ||
        ref === archive ||
        !prefixes.some((p) => ref.startsWith(`refs/${p}/`))
      )
        continue;
      changes.push(":" + ref);
      leases.set(ref, `--force-with-lease=${ref}:${id}`);
    }
  if (!dryRun) {
    if (lfs) {
      run("lfs", "fetch", "--all", source);
      run("lfs", "push", "--all", target, ...desired.values());
    }
    for (let i = 0; i < changes.length; i += 256) {
      const batch = changes.slice(i, i + 256);
      const guards = batch
        .map((spec) => leases.get(spec.split(":")[1]))
        .filter(Boolean);
      run("push", ...guards, "--", target, ...batch);
    }
  }
  return {
    changes,
    branches: [...desired.keys()]
      .filter((r) => r.startsWith("refs/heads/"))
      .map((r) => r.slice(11)),
  };
}
