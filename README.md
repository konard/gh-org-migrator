# git-hosting-sync

Synchronize Git repositories and discussions across hosts or to a renamed backup on the same host. Start with a dry run and use a dedicated destination. The original migration commands remain available below.

## Installation

Use Node.js 22.13 or later and Git. Install the package by name first. After transfer, the fallback is [github.com/link-foundation/git-hosting-sync](https://github.com/link-foundation/git-hosting-sync).

```bash
npm install --global git-hosting-sync || npm install --global github:link-foundation/git-hosting-sync
git-hosting-sync --help
```

From a checkout, use `npm ci` and replace `git-hosting-sync` with `node cli.js`.

## Synchronization

Here is a [single repository backup](examples/repository.json). Use a source token for private repositories.

```json
{
  "source": { "provider": "github", "kind": "user", "owner": "example-user", "repo": "project" },
  "target": { "provider": "github", "kind": "user", "owner": "example-user", "repo": "project-backup", "tokenEnv": "TARGET_TOKEN" }
}
```

Save the JSON as `sync.json`. Set `TARGET_TOKEN` in the environment or an untracked `.env`. Grant only the API permissions needed for reading, creating repositories and writing discussions. Deletion requires additional rights. Git uses its own credential helper or SSH agent. Keep secrets out of configuration files and URLs. Review the source before pushing to a destination that runs CI on incoming branches.

```bash
git-hosting-sync -c sync.json --dry-run
git-hosting-sync -c sync.json
git-hosting-sync -c sync.json --watch 300 --auto-fix
```

- Omit both `repo` fields for an entire user or organization. Use `kind: "org"` for organizations, GitLab groups and Bitbucket workspaces. See the [organization example](examples/organization.json). Set `source.repositories` to an explicit list of names to restrict discovery. Map names with a top-level `rename` object. The complete mapping is checked for collisions before writing.
- The watcher rediscovers repositories after each interval in seconds and runs them sequentially. Ctrl-C requests a stop after the current pass. One-shot runs return nonzero on errors, and the watcher reports failures before the next cycle. An interrupted writer may leave a lock directory in the cache. Verify the writer has exited before removing its `.lock` directory.
- `--dry-run` avoids remote writes. It may fetch objects and create local backups. For a missing repository the plan stops at creation. Use `--debug` for API methods and paths. Keep logs private.
- Default pushes accept fast-forwards and new refs. **`--exact` permits replacing history and pruning target-only branches, tags and notes, even for an empty source.** It checks the destination object IDs observed before the push. Protected refs and races can reject a push. Rerun after resolving the conflict. Set `extraRefs` to additional top-level namespaces such as `["bugs"]` only if both hosts support them. Set `lfs: true` to transfer LFS objects using Git LFS. For a newly created repository or an exact mirror, the tool sets the default branch on compatible API hosts before pruning. A bare Git-only target needs its HEAD set by its administrator.
- Issues and PRs use source identity markers. A second run updates managed text and state, preserves local edits and appends missing comments. Retain the cache for identity recovery if a marker is removed. `--auto-fix` also checks for redundant copies. A duplicate must have the same content, authenticated author, unchanged timestamps and no detected independent activity. Matching titles alone never qualify. APIs without PR deletion can only close redundant PRs. Avoid concurrent edits during cleanup since APIs do not offer atomic compare-and-delete.
- GitHub, GitLab and Forgejo targets reuse labels and milestones by name and create missing definitions. They add missing labels and fill empty milestones on managed issues and PRs. They keep local assignments, including removals remembered in the cache. Subsequent source removals and changes to existing definitions stay in the snapshot. GitHub label descriptions are limited to 100 characters. Set `target.catalog` to `false` to skip this step.
- Native open PRs require matching branches in the same repository. Forks, previously merged or closed PRs and missing branches get an attributed issue with branch details when possible. Reviews and inline text are copied as discussion comments. The tool never merges code to simulate a historical merge. Authors, votes, merge commits, timestamps, labels and provider-only fields are retained in the snapshot where returned by the source. Destination activity and unrelated records are preserved. Exact Git mode does not delete tracker records.

### Providers and backups

| Provider keys | API and transport |
| --- | --- |
| `github`, `gitlab`, `gitlab-cn`, `gitlab-jihu`, `gitlab-self-managed`, `moshub`, `framagit` | GitHub REST or GitLab v4. Anonymous public GitLab projects can use GraphQL when REST restricts discussion or catalog reads. Set `tokenEnv` for private projects and writes. Use the full path of a group or subgroup as owner |
| `azure-devops` | Use `organization/project` as owner. Azure Repos repositories, PRs and threads. Reads linked work items with comments unless `extras: []`. Work items stay in snapshots on Azure targets |
| `forgejo`, `gitea`, `codeberg`, `gogs` | Forgejo-compatible v1. Supply `web` for private installations |
| `gitee`, `gitcode`, `atomgit` | Gitee and GitCode v5 profiles |
| `gitflic`, `gitverse` | GitFlic project and discussion APIs and GitVerse versioned REST. Set `mine: true` for GitFlic's authenticated project list |
| `bitbucket` | Bitbucket Cloud 2.0 PRs and comments. The [issue tracker was retired](https://developer.atlassian.com/cloud/bitbucket/changelog#CHANGE-3071) |
| `radicle-http` | Read repositories, issues and patches via a Radicle seed. Use a delegate DID for discovery or supply `repo` and `rid`. See the [seed example](examples/radicle.json) |
| `sourcecraft` | [SourceCraft REST](https://sourcecraft.dev/portal/docs/en/sourcecraft/operations/api-start) with `tokenEnv`. Use the organization slug as owner. User mode restricts the authenticated user's inventory to that namespace. Set `dialect: "git"` for Git-only access |
| `crada`, `coding`, `gitlink`, `aws-codecommit`, `sourcehut`, `sourceforge`, `radicle`, `git-ssb`, `git-bug`, `git` | Explicit Git endpoints or remote helpers. Supply an existing target and a source inventory. Use an archive branch to carry discussions |

The table describes protocol profiles. Test a disposable pair on your installation before scheduling writes. A service may implement only a subset of a compatible API. See the [verification matrix](dev/log/issues/11/pulls/12/README.md#provider-evidence) for live samples and fixture coverage.

Each endpoint accepts `web`, `api`, `git` and `tokenEnv`. Use a `git` template such as `git@forge.example.org:{owner}/{repo}.git` or an absolute local path for each side. Install the appropriate remote helper for distributed protocols. See [distributed backup](examples/distributed.json). Set `dialect` to a compatible API family (e.g. `forgejo` with `api` ending in `/api/v1`) for custom installations. Crada requires an explicit endpoint. Its native API contract remains unverified. Set `metadata: false` on an endpoint to skip tracker operations. Set `source.extras` to repository collection names to archive. GitHub, GitLab, SourceCraft and Forgejo default to labels, milestones and releases. Some hosts restrict endpoints. The [case study](dev/log/issues/11/pulls/12/README.md) records verification limits.

The bare cache under `data/git-hosting-sync` (override with `directory`) contains source refs and a history of snapshots. Use a private, persistent volume. Earlier tips remain under `refs/git-hosting-sync/history/` after source deletions and rewrites. GitHub PR and GitLab merge request head refs are fetched to `refs/git-hosting-sync/reviews/` when available. They stay local. Budget disk space accordingly. Raw API responses can contain private text and author details. An optional top-level `archiveBranch` such as `backup/metadata` sends this history to the target too. Use a dedicated branch. A fresh worker can resume its history when the archived source identity matches. Retain the cache for earlier Git tips, review heads and destination identities. Verify access controls manually for Git-only targets. These endpoints have no visibility API. A snapshot stores returned JSON, including any release asset links. Download binaries and separately hosted attachments independently.

```bash
git -C "$BACKUP_DIR" show refs/git-hosting-sync/archive:snapshot.json > snapshot.json
git -C "$BACKUP_DIR" log refs/git-hosting-sync/archive
```

To try a [public GitLab backup](examples/gitlab-backup.json) without external writes, start with an empty local destination. The second pass should report zero changes if the project is unchanged.

```bash
git init --bare -b main data/backups/review-apps-nomad.git
git-hosting-sync -c examples/gitlab-backup.json
git -C data/backups/review-apps-nomad.git show backup/metadata:snapshot.json
```

For a [restore from Git](examples/restore.json), point the source at the backup and set `source.archiveBranch` to the metadata branch. The tool copies only the selected refs recorded in the embedded snapshot. If any recorded tip is missing or has changed, restoration stops before pushing Git refs, even in exact mode. Use a trusted archive and a dedicated target. To import a local JSON snapshot, set `source.snapshot` to its path and point the single source repository at the corresponding Git backup. Use `source.identity` to keep a stable source key if changing transport URLs. The JavaScript API exports `sync(config)` and `watch(config, { interval, signal })`.

## Publishing

1. After transfer, verify the package repository URL and available name. Run `npm ci`, `npm run check`, `npm test` and inspect `npm pack --dry-run`. The maintainer performs the first `npm publish --access public` manually.
2. In [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/), authorize GitHub Actions for `link-foundation/git-hosting-sync`, workflow **test.yml**. Allow the Actions bot to push version metadata to main under repository rules. No npm token is stored in CI.
3. For each production change add a separate `.changeset/<name>.md` with YAML front matter containing `"git-hosting-sync": patch`, `minor` or `major`, then a blank line and release notes. Keep the current package version in PRs. The release job takes the highest bump, updates the changelog and locks, publishes with provenance and verifies registry integrity before creating a GitHub release. Manual dispatch defaults to checks only. Select publish on main to retry.

Install Gitleaks and run `npm run hooks` to enable local formatting, validation and staged secret checks. CI runs fast checks on new PR commits and the complete suite when marked ready, on main, on schedule and on manual runs.

## Original GitHub and GitFlic commands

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

For an optional native round trip, run `FORGEJO=/path/to/forgejo node --test experiments/verify-forgejo.js` as a non-root user with a SQLite-enabled binary. It starts a disposable loopback instance, checks PR and issue writes, replay and duplicate repair, then shuts down.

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

