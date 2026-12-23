import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import inquirer from "inquirer";

// Never let a failed source pull fall through to the destination switch.
export async function pullSourceBranch(git, repoDir, branch) {
  const strategy = process.env.SOURCE_PULL_STRATEGY ?? "merge";
  if (!["merge", "stash-reset", "stop", "retry"].includes(strategy)) {
    throw new Error(
      "SOURCE_PULL_STRATEGY must be merge, stash-reset, stop or retry.",
    );
  }
  while (true) {
    try {
      await git
        .cwd(repoDir)
        .pull("origin", branch, { "--ff-only": null, "--no-rebase": null });
      console.log(`Pulled latest changes for branch: ${branch}`);
      return;
    } catch (error) {
      console.error(
        `Error pulling latest changes for branch: ${branch}: ${error.message}`,
      );
      if (/^(?:fatal: )?Not possible to fast-forward\b/im.test(error.message)) {
        if (strategy === "stop") throw error;
        if (strategy === "merge")
          return pullAndMergeOriginBranch(git, repoDir, branch);
        if (strategy === "stash-reset")
          return stashAndReset(git, repoDir, branch);
      }
      const { confirm } = await inquirer.prompt([
        {
          type: "confirm",
          name: "confirm",
          message: `Retry pulling origin/${branch}?`,
          default: false,
        },
      ]);
      if (!confirm) throw error;
    }
  }
}

// Keep backups outside refs/heads and refs/tags so migrations never publish them.
async function stashAndReset(git, repoDir, branch) {
  const repo = git.cwd(repoDir);
  const current = (await repo.raw(["symbolic-ref", "HEAD"])).trim();
  if (current !== `refs/heads/${branch}`) {
    throw new Error(`Refusing to reset ${branch}: current branch changed.`);
  }
  // Pin the commit fetched by this pull before running any stash hooks.
  const source = (
    await repo.raw(["rev-parse", "--verify", "FETCH_HEAD^{commit}"])
  ).trim();
  const backup = `refs/gh-org-migrator/backups/${randomUUID()}/${branch}`;
  await repo.raw(["update-ref", backup, "HEAD", ""]);
  console.log(`Saved local ${branch} at ${backup}`);

  const message = await repo.raw(["stash", "push", "--all", "-m", backup]);
  console.log(message.trim());
  if ((await repo.raw(["status", "--porcelain", "--ignored"])).trim()) {
    throw new Error(
      `Local changes remain after stashing. Refusing to reset ${branch}.`,
    );
  }
  await repo.reset(["--hard", source]);
  console.log(`Reset ${branch} to origin/${branch} (${source}).`);
}

// Name the remote branch explicitly; replacing origin removes upstream settings.
export async function pullAndMergeOriginBranch(git, repoDir, branchName) {
  const mergeHeadPath = path.resolve(
    repoDir,
    (
      await git.cwd(repoDir).raw(["rev-parse", "--git-path", "MERGE_HEAD"])
    ).trim(),
  );
  if (fs.existsSync(mergeHeadPath)) {
    throw new Error(
      `Finish the existing merge before retrying branch ${branchName}.`,
    );
  }
  if (!(await git.cwd(repoDir).status()).isClean()) {
    throw new Error(
      `Commit or stash local changes before retrying branch ${branchName}.`,
    );
  }

  console.log(
    `Pulling and merging latest changes from origin/${branchName}...`,
  );
  try {
    // Explicitly merge rather than rebase, including when pull.ff=only is configured.
    await git.cwd(repoDir).pull("origin", branchName, {
      "--no-rebase": null,
      "--ff": null,
      "--no-edit": null,
    });
    console.log(`Successfully pulled latest changes for branch: ${branchName}`);
  } catch (error) {
    if (fs.existsSync(mergeHeadPath)) {
      try {
        await git.cwd(repoDir).raw(["merge", "--abort"]);
      } catch (abortError) {
        throw new Error(
          `Could not synchronize origin/${branchName}: ${error.message}\nCould not abort the merge: ${abortError.message}`,
          { cause: abortError },
        );
      }
    }
    throw new Error(
      `Could not synchronize origin/${branchName}; push was not retried. Resolve the branch histories before running again.\n${error.message}`,
      { cause: error },
    );
  }
}
