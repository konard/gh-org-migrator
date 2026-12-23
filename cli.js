#!/usr/bin/env node
import "dotenv/config";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { sync, watch, providers } from "./index.js";

const help = `git-hosting-sync --config FILE [--dry-run] [--auto-fix] [--exact] [--watch SECONDS] [--debug]

Mirror a repository, user or organization from a JSON configuration.
--dry-run    Plan without writing to either remote
--auto-fix   Remove only verified, unmodified managed duplicates
--exact      Replace and prune destination Git refs, including target-only refs
--watch      Repeat after each completed cycle, in seconds
--debug      Trace API methods and paths without credentials

Providers: ${providers.join(", ")}
See README.md for endpoint configuration, backup and recovery.`;

try {
  const { values } = parseArgs({
    options: {
      config: { type: "string", short: "c" },
      help: { type: "boolean", short: "h" },
      "dry-run": { type: "boolean" },
      "auto-fix": { type: "boolean" },
      exact: { type: "boolean" },
      watch: { type: "string" },
      debug: { type: "boolean" },
    },
  });
  if (values.help) console.log(help);
  else {
    if (!values.config) throw Error(help);
    const config = JSON.parse(readFileSync(values.config, "utf8"));
    for (const [flag, key] of Object.entries({
      "dry-run": "dryRun",
      "auto-fix": "autoFix",
      exact: "exact",
      debug: "debug",
    })) {
      if (values[flag]) config[key] = true;
    }
    if (values.watch !== undefined) {
      const controller = new AbortController();
      for (const event of ["SIGINT", "SIGTERM"])
        process.once(event, () => controller.abort());
      await watch(config, {
        signal: controller.signal,
        interval: Number(values.watch),
      });
    } else await sync(config);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
