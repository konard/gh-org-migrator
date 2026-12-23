import inquirer from "inquirer";

// Never let a failed source pull fall through to the destination switch.
export async function pullSourceBranch(git, repoDir, branch, mergeDiverged) {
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
      // A prior GitHub migration may have merged destination commits locally.
      if (mergeDiverged && /Not possible to fast-forward/i.test(error.message)) {
        return mergeDiverged(repoDir, branch);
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
