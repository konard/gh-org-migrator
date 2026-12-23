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

function git(cwd, args, input, maxBuffer = 32 * 1024 * 1024) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    maxBuffer,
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

const archiveRef = "refs/git-hosting-sync/archive";
const importRef = "refs/git-hosting-sync/import";

// Keep the backup on its own ref, outside every mirrored namespace.
// The tree contains the original API responses, even for read-only fields.
export function snapshot(dir, data) {
  const run = (...args) => git(dir, args);
  const ref = archiveRef;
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

// Size the read for this particular blob. A repository's entire discussion
// history can easily exceed the output limit used for ordinary Git commands.
function readSnapshot(dir, revision) {
  const blob = git(dir, ["rev-parse", revision + ":snapshot.json"]);
  const bytes = Number(git(dir, ["cat-file", "-s", blob]));
  if (!Number.isSafeInteger(bytes) || bytes <= 0)
    throw Error("Invalid snapshot size");
  return JSON.parse(git(dir, ["cat-file", "blob", blob], undefined, bytes));
}

export function readArchive(dir, source, branch) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  git(dir, ["init", "--bare", "--quiet"]);
  const ref = "refs/heads/" + branch;
  git(dir, ["check-ref-format", ref]);
  const local = importRef;
  git(dir, [
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "--",
    remote(source),
    "+" + ref + ":" + local,
  ]);
  return readSnapshot(dir, local);
}

// Do not append a new snapshot over an unrelated branch, including in
// exact mode. A fresh worker can resume a matching portable backup.
function resumeArchive(dir, target, archive, tip, sourceId) {
  const run = (...args) => git(dir, args);
  const local = run("for-each-ref", "--format=%(objectname)", archiveRef);
  if (local === tip) return;
  run(
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "--",
    target,
    "+" + archive + ":refs/git-hosting-sync/resume",
  );
  if (run("rev-parse", "refs/git-hosting-sync/resume") !== tip)
    throw Error("Archive changed during sync");
  if (local) {
    const base = run("merge-base", tip, local);
    // The local history may be ahead after a dry run or a failed push.
    if (base === tip) return;
    if (base !== local) throw Error("Archive history diverged");
  }
  if (!sourceId || run("ls-tree", "--name-only", tip) !== "snapshot.json")
    throw Error("Archive branch is not a dedicated backup of this source");
  const prior = readSnapshot(dir, tip);
  if (sourceId !== prior.sourceId)
    throw Error("Archive belongs to another source");
  run("update-ref", archiveRef, tip, local);
}

export function prepareMirror({
  source,
  target,
  dir,
  exact = false,
  dryRun = false,
  lfs = false,
  metadata,
  archiveBranch,
  sourceArchiveBranch,
  reviewRefs,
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
  const selected = prefixes.map((prefix) => local + prefix + "/");
  const reviewPrefix = "refs/git-hosting-sync/reviews/";
  const inventory = () =>
    refs(
      run(
        "for-each-ref",
        "--format=%(objectname) %(refname)",
        ...selected,
        ...(reviewRefs ? [reviewPrefix] : []),
      ),
    );
  const previous = inventory();
  run(
    "fetch",
    "--no-tags",
    "--prune",
    "--no-write-fetch-head",
    "--",
    source,
    ...prefixes.map((prefix) => `+refs/${prefix}/*:${local}${prefix}/*`),
    ...(reviewRefs
      ? [`+refs/${reviewRefs}/*/head:refs/git-hosting-sync/reviews/*`]
      : []),
  );
  const fetched = inventory();
  const desired = new Map(),
    reviews = {};
  for (const [ref, id] of fetched) {
    if (ref.startsWith(reviewPrefix))
      reviews[ref.slice(reviewPrefix.length)] = id;
    else desired.set("refs/" + ref.slice(local.length), id);
  }
  // Protect earlier backup tips against Git garbage collection on force-push
  // or deletion. Content-addressed refs share storage across all snapshots.
  const old = new Set(
    [...previous]
      .filter(([ref, oid]) => fetched.get(ref) !== oid)
      .map(([, oid]) => oid),
  );
  if (old.size)
    git(
      dir,
      ["update-ref", "--stdin"],
      [...old]
        .map(
          (oid) =>
            "update refs/git-hosting-sync/history/" + oid + " " + oid + "\n",
        )
        .join(""),
    );
  if (sourceArchiveBranch) {
    const branch = "refs/heads/" + sourceArchiveBranch;
    if (desired.get(branch) !== run("rev-parse", importRef))
      throw Error("Source archive changed during sync");
    desired.delete(branch);
    if (!metadata?.refs) throw Error("Missing snapshot refs");
  }
  // An archive can live beside unrelated branches. Never combine one
  // generation of API data with a different generation of Git history.
  if (metadata?.refs !== undefined) {
    const manifest = metadata.refs;
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
      throw Error("Invalid snapshot refs");
    for (const [ref, id] of Object.entries(manifest)) {
      if (
        !/^refs\/[\w-]+\/.+/.test(ref) ||
        typeof id !== "string" ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)
      )
        throw Error("Invalid snapshot ref " + ref);
      if (!prefixes.some((p) => ref.startsWith("refs/" + p + "/"))) continue;
      if (desired.get(ref) !== id)
        throw Error("Snapshot does not match backup ref " + ref);
    }
    for (const ref of desired.keys())
      if (!Object.hasOwn(manifest, ref)) desired.delete(ref);
  }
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
    if (metadata && current.has(archive))
      resumeArchive(
        dir,
        target,
        archive,
        current.get(archive),
        metadata.sourceId,
      );
  }
  if (metadata) {
    const id = snapshot(dir, {
      reviews: reviewRefs ? reviews : undefined,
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
  const updates = changes.length;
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
  function push(specs) {
    if (dryRun) return;
    for (let i = 0; i < specs.length; i += 256) {
      const batch = specs.slice(i, i + 256);
      const guards = batch
        .map((spec) => leases.get(spec.split(":")[1]))
        .filter(Boolean);
      run("push", ...guards, "--", target, ...batch);
    }
  }
  return {
    update: () => {
      if (lfs && !dryRun) {
        // Git LFS resolves endpoints by remote name. Limit the transfer to
        // source tips, excluding cached history, private review refs and JSON.
        const tips = [
          ...new Set(
            [...desired].filter(([ref]) => ref !== archive).map(([, id]) => id),
          ),
        ];
        for (let i = 0; i < tips.length; i += 256) {
          const batch = tips.slice(i, i + 256);
          run(
            "-c",
            "remote.sync-source.url=" + source,
            "lfs",
            "fetch",
            "--all",
            "sync-source",
            ...batch,
          );
          run(
            "-c",
            "remote.sync-target.url=" + target,
            "lfs",
            "push",
            "--all",
            "sync-target",
            ...batch,
          );
        }
      }
      push(changes.slice(0, updates));
    },
    prune: () => push(changes.slice(updates)),
    changes,
    branches: [...desired.keys()]
      .filter((r) => r.startsWith("refs/heads/"))
      .map((r) => r.slice(11)),
  };
}

export function mirror(options) {
  const { update, prune, ...result } = prepareMirror(options);
  update();
  prune();
  return result;
}
