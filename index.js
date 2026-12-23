import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { endpoint, isPrivate, validPart } from "./src/providers.js";
import { digest, mirror } from "./src/git.js";
import { reconcile } from "./src/reconcile.js";

export { providers } from "./src/providers.js";
export { mirror, reconcile };

function mappings(names, from, to, config) {
  const sources = new Set();
  const targets = new Set();
  const plans = [];
  if (config.target.repo && !config.source.repo)
    throw Error("A fixed target repo requires a single source repo");
  for (const name of names) {
    const mapped = Object.hasOwn(config.rename ?? {}, name)
      ? config.rename[name]
      : name;
    const dest = to.normalize(validPart(config.target.repo ?? mapped));
    const source = from.url(name),
      target = to.url(dest);
    const key = (url) => url.replace(/\.git\/?$/, "").toLowerCase();
    if (targets.has(key(target)) || sources.has(key(source)))
      throw Error("Repository mapping collision");
    sources.add(key(source));
    targets.add(key(target));
    plans.push({ name, dest, source, target });
  }
  for (const url of targets)
    if (sources.has(url))
      throw Error("Destination overlaps the source inventory");
  return plans;
}

async function once(config, from, to, plan, log) {
  const { name, dest, source, target } = plan;
  const { autoFix, dryRun, exact, lfs, extraRefs, archiveBranch } = config;
  const dir = resolve(
    config.directory ?? "data/git-hosting-sync",
    digest([source, target]),
  );
  const sourceRepo = await from.lookup(name);
  if (!sourceRepo) throw Error("Source repository not found");
  const sourceApi = from.tracker(name, sourceRepo);
  const sourceId = config.source.identity ?? source;
  const data = config.source.snapshot
    ? JSON.parse(readFileSync(config.source.snapshot, "utf8"))
    : {
        sourceId,
        repo: sourceRepo,
        ...(sourceApi ? await sourceApi.read() : { records: [], extra: {} }),
      };
  let targetRepo = await to.lookup(dest);
  if (!targetRepo) {
    log("create repository " + dest);
    if (dryRun) return;
    targetRepo = await to.create(dest, data.repo);
    if (!targetRepo) throw Error("Creation returned no repository");
  }
  if (isPrivate(data.repo) && !isPrivate(targetRepo))
    throw Error("Refusing private to public sync");
  const git = mirror({
    dir,
    source,
    target,
    metadata: data,
    archiveBranch,
    exact,
    dryRun,
    lfs,
    extraRefs,
  });
  log(`${name} → ${dest}: ${git.changes.length} ref changes (backup ${dir})`);
  const api = to.tracker(dest, targetRepo);
  if (!api || !data.records.length) return;
  const state = join(dir, "identities.json");
  const ledger = existsSync(state)
    ? JSON.parse(readFileSync(state, "utf8"))
    : {};
  const actions = await reconcile({
    api,
    records: data.records,
    sourceId: data.sourceId,
    branches: git.branches,
    autoFix,
    dryRun,
    ledger,
    persist: (next) => {
      writeFileSync(state + ".tmp", JSON.stringify(next), { mode: 0o600 });
      renameSync(state + ".tmp", state);
    },
  });
  for (const action of actions) log(`${dest}: ${action}`);
}

export async function sync(config, { transport, log = console.log } = {}) {
  for (const key of ["dryRun", "autoFix", "exact", "lfs"]) {
    if (config[key] !== undefined && typeof config[key] !== "boolean")
      throw Error(key + " must be boolean");
  }
  if ((config.source.identity || config.source.snapshot) && !config.source.repo)
    throw Error(
      "An explicit source identity or snapshot requires one repository",
    );
  const from = endpoint({ ...config.source, debug: config.debug }, transport);
  const to = endpoint({ ...config.target, debug: config.debug }, transport);
  if (to.dialect === "radicle")
    throw Error(
      "radicle-httpd is read-only. Use a radicle remote helper and archiveBranch as target",
    );
  const plans = mappings(await from.discover(), from, to, config);
  if (!plans.length) throw Error("No source repositories discovered");
  const failures = [];
  for (const plan of plans) {
    const root = resolve(config.directory ?? "data/git-hosting-sync");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const lock = join(root, digest(plan.target) + ".lock");
    try {
      mkdirSync(lock);
      try {
        await once(config, from, to, plan, log);
      } finally {
        rmSync(lock, { recursive: true });
      }
    } catch (error) {
      failures.push(`${plan.name}: ${error.message}`);
    }
  }
  if (failures.length) throw Error(failures.join("\n"));
}

export async function watch(
  config,
  { signal, interval = 300, ...options } = {},
) {
  if (!Number.isInteger(interval) || interval < 1 || interval > 2147483)
    throw Error("Invalid polling interval in seconds");
  while (!signal?.aborted) {
    try {
      await sync(config, options);
    } catch (error) {
      console.error(error.message);
    }
    try {
      await sleep(interval * 1000, undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  }
}
