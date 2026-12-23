# [Issue 11](https://github.com/konard/gh-org-migrator/issues/11) · [PR 12](https://github.com/konard/gh-org-migrator/pull/12)

## Investigation and verification plan

The [issue snapshot](issue.json) records the full task. The issue comments, sub-issues, PR conversation, reviews and inline comments were all empty at intake. The starting point was 123f0d0 plus a placeholder commit. PRs [6](https://github.com/konard/gh-org-migrator/pull/6) through [10](https://github.com/konard/gh-org-migrator/pull/10) established GitFlic alias handling, divergent pull recovery, retry and empty repository behavior. Preserve their commands and offline regression suites.

| Requirement | Approach | Verification |
| --- | --- | --- |
| Rename and prepare transfer | Use git-hosting-sync as package and executable, keep old commands, restrict tarball, document link-foundation fallback | Install from packed files, run CLI and import public API |
| Manual bootstrap then trusted publishing | Changeset, registry preflight and gated OIDC release | Simulate release decisions, inspect package and workflow without publishing |
| CI/CD guidance | Map the linked guide to this single JavaScript package | Check workflows, hooks and CI results |
| User, organization and individual mirrors, including renamed same-host pairs | Discover full paginated inventories or accept explicit repositories, validate mapping before writes | Mock discovery, creation, collisions and repeat runs |
| GitHub, GitLab, Forgejo, Crada and regional and distributed providers | Separate Git transport from API dialects, retain unrepresentable fields in backups | Exercise request contracts and real Git remotes, identify live verification gaps |
| Exact, repeated code and metadata backup | Fetch refs without checkout, reconcile with leases, retain raw records and histories, support polling | Divergence, deletions, empty and unchanged reruns, issue and PR lifecycle tests |
| Auto-fix missing objects and duplicates without losing independent changes | Stable source keys, compare last mirrored values, inspect activity before deletion | Replay and adversarial tests for edits and comments |
| Collect data, study prior work and propose solutions in one PR | Keep evidence and decisions here alongside tests | Review diff, CI, comments and outstanding limitations |

## Baseline

The old package named an absent index.js. The pull path only enumerated organizations and used GitHub's default issue filter. The push path compared titles and decorated bodies against open issues, including PRs, and cached the list for an hour without adding successful creates. Its low-quota branch referenced an out-of-scope response. There was no PR writer, durable identity or continuous mode.

Run `node --test experiments/test-issue-replay.js` with the original push-issues.js and then with the fix. Against a closed target and repeated open input the recorded titles were `["Fixed", "New", "New"]` before and `["New"]` afterwards. Keep the historical attribution in the legacy writer so existing copies still match.
