#!/usr/bin/env bash
set -euo pipefail

full=true
code=true
workflow=true
base=""
if [[ $GITHUB_EVENT_NAME == pull_request ]]; then
  base=$(git rev-parse "origin/$BASE_BRANCH")
  if [[ $ACTION == synchronize ]]; then full=false; fi
elif [[ $GITHUB_EVENT_NAME == push ]]; then
  base=$BEFORE
  if greens=$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/workflows/test.yml/runs?branch=main&event=push&status=success&per_page=100" --jq '.workflow_runs[].head_sha'); then
    for sha in $greens; do
      if git merge-base --is-ancestor "$sha" HEAD; then base=$sha; break; fi
    done
  else
    echo "::warning::Could not establish last green head, using push range"
  fi
fi
if [[ -n $base ]] && git merge-base --is-ancestor "$base" HEAD; then
  files=$(git diff --name-only "$base" HEAD)
  if ! grep -qvE '(\.md$|^dev/log/|^data/|^experiments/sample-|^\.changeset/|^\.gitkeep$)' <<< "$files"; then
    code=false
    echo "::notice::No runtime or test changes, skipping code checks on pull requests"
  fi
  if ! grep -qE '^\.github/' <<< "$files"; then workflow=false; fi
fi
if [[ $full == false ]]; then echo "::notice::Commit checks only. Mark ready to run full integration tests."; fi
if [[ $workflow == false ]]; then echo "::notice::Workflow files unchanged"; fi
{
  echo "base=$base"
  echo "code=$code"
  echo "workflow=$workflow"
  echo "full=$full"
} >> "$GITHUB_OUTPUT"
