# gh-org-migrator (GitHub Organization Migrator)
A tool to migrate organization

# JavaScript version (the only one recommended at the moment)

0. Install dependencies

```bash
yarn
```

1. Create .env file:

```bash
touch .env
nano .env
```

```env
GITHUB_ACCESS_TOKEN=
GITFLIC_ACCESS_TOKEN=
SOURCE_ORGANIZATION=deep-foundation
TARGET_ORGANIZATION=link-foundation
```

2. Download data from source organization

```bash
node pull.js
```

3. Upload data to target organization

```bash
node push.js
```

## Push repositories

```bash
node push-repositories.js 2>&1 | tee push-repositories.log.txt
```

```bash
node push-repositories.js > >(tee -a push-repositories.stdout.log.txt) 2> >(tee -a push-repositories.stderr.log.txt >&2)
```

## Push repositories to GitFlic

```bash
node push-repositories-to-gitflic.js 2>&1 | tee push-repositories-to-gitflic.log.txt
```

```bash
node push-repositories-to-gitflic.js > >(tee -a push-repositories-to-gitflic.stdout.log.txt) 2> >(tee -a push-repositories-to-gitflic.stderr.log.txt >&2)
```

GitFlic names replace unsupported characters, including dots, with hyphens.
For example, `deepcase.github.io` becomes `deepcase-github-io`. Digits,
underscores, existing hyphens, and letter case are preserved. Creation and code
pushes use the same name transformation.

API failures report the response status and body. To also log creation payloads
without authentication headers, enable verbose diagnostics:

```bash
GITFLIC_DEBUG=1 node push-repositories-to-gitflic.js
```

Verbose payload logging is disabled by default.

## Tests

```bash
npm ci
npm test
node experiments/verify-issue-5.js
```

The tests run the real GitFlic creation CLI against an offline Axios fixture;
they use no real credentials and make no remote changes. Full Git history is
needed to replay the issue-era CLI. The comparison reproduces its dotted-name
422 and checks the current CLI's normalized request. See the
[issue #5 investigation](experiments/issue-5-investigation.md) for evidence and
the limits of this validation.

The code push tests run the real push CLIs against local bare repositories that
stand in for GitHub and GitFlic. See the
[issue #1 investigation](experiments/issue-1-investigation.md).
The issue #2 tests also reproduce rejected pushes and verify branch history
preservation, conflict handling, and subsequent migrations. Run them separately
with `node --test experiments/test-push-fix.js`; see the
[issue #2 investigation](experiments/issue-2-investigation.md).

## Push issues

```bash
node push-issues.js 2>&1 | tee push-issues.log.txt
```

```bash
node push-issues.js > >(tee -a push-issues.stdout.log.txt) 2> >(tee -a push-issues.stderr.log.txt >&2)
```

## Push code commits

```bash
node push-code-commits.js 2>&1 | tee push-code-commits.log.txt
```

```bash
node push-code-commits.js > >(tee -a push-code-commits.stdout.log.txt) 2> >(tee -a push-code-commits.stderr.log.txt >&2)
```

Empty source repositories have no commits to push, so they are reported as
empty and skipped.

Both the GitHub and GitFlic commands pull all branches before pushing any
branches or tags for that repository. If a source pull loses its connection,
restore connectivity and confirm the retry for that branch. Declining (the
default) stops the migration with exit code 1 and leaves the destination
repository unchanged.

If Git reports `Not possible to fast-forward` during a source pull, both
commands use `SOURCE_PULL_STRATEGY` from the environment or `.env`.

| Value | Behavior on divergence |
| --- | --- |
| `merge` (default) | Automatically merge the source into a clean local branch, preserving both histories. |
| `stash-reset` | Back up the local tip, stash local files and reset to the fetched source commit. |
| `stop` | Exit with status 1 without prompting. |
| `retry` | Ask whether to retry the fast-forward pull after you reconcile the branch manually. |

For a migration clone that should match the source on divergence, run

```bash
SOURCE_PULL_STRATEGY=stash-reset node push-code-commits.js
```

This option runs `git stash push --all`, including untracked and ignored
files. Those files may contain secrets and will be stored in the local Git
object database. The command leaves the stash in place and prints a unique
backup ref even when the working tree is clean. Neither backup refs nor
stashes are pushed. To recover work in the clone, find the ref with
`git for-each-ref refs/gh-org-migrator/backups`, run
`git switch -c recovered <backup-ref>`, then use `git stash list` and
`git stash apply --index 'stash@{N}'` with the matching entry if present.
A failed backup, stash or reset stops the migration before any push.
Other pull errors still use the retry prompt.

When Git rejects a branch push with `non-fast-forward` or `fetch first`, the
retry prompt offers to pull and merge that same branch from the target `origin`.
Accepting fast-forwards a behind branch or merges divergent histories while
preserving source and target commits. By default, later migrations also merge new source
commits into the local branch when it contains previously migrated target work.
Merge conflicts and unrelated histories stop the migration; an attempted
conflicting merge is aborted, and the error must be resolved before rerunning.

To trace Git commands and output, enable simple-git's existing diagnostics
(disabled by default):

```bash
DEBUG=simple-git:task:*,simple-git:output:* node push-code-commits.js
```

## Push code commits to GitFlic

```bash
node push-code-commits-to-gitflic.js 2>&1 | tee push-code-commits-to-gitflic.log.txt
```

```bash
node push-code-commits-to-gitflic.js > >(tee -a push-code-commits-to-gitflic.stdout.log.txt) 2> >(tee -a push-code-commits-to-gitflic.stderr.log.txt >&2)
```

