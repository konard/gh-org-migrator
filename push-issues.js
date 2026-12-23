#!/usr/bin/env node

import { Octokit } from "@octokit/rest";
import path from "path";
import { config } from "dotenv";
import { createCache, memoryStore } from "cache-manager";
import { sleep, readJSON } from "./lib.js";

const second = 1000;
const minute = 60 * second;
const hour = 60 * minute;
const cache = createCache(
  memoryStore({
    max: 100,
    ttl: hour,
  }),
);

// Load environment variables
config();

const { GITHUB_ACCESS_TOKEN, SOURCE_ORGANIZATION, TARGET_ORGANIZATION } =
  process.env;

if (!GITHUB_ACCESS_TOKEN || !SOURCE_ORGANIZATION || !TARGET_ORGANIZATION) {
  console.error(
    "GITHUB_ACCESS_TOKEN, SOURCE_ORGANIZATION, and TARGET_ORGANIZATION must be set in the .env file.",
  );
  process.exit(1);
}

// Initialize Octokit
const octokit = new Octokit({
  auth: GITHUB_ACCESS_TOKEN,
});

// Path to the input data directory
const INPUT_DIR = path.join(process.cwd(), "data", SOURCE_ORGANIZATION);

const defaultIntervalMs = 30000;

export async function fetchAllIssues(repositoryName, page = 1, issues = []) {
  // console.log({ fetchAllIssues: { repositoryName } });
  const { data: fetchedIssues } = await octokit.issues.listForRepo({
    owner: TARGET_ORGANIZATION,
    repo: repositoryName,
    state: "all",
    per_page: 100,
    page,
  });

  issues = issues.concat(fetchedIssues);

  if (fetchedIssues.length === 100) {
    // If the current page is full, there might be more issues, so fetch the next page
    return await fetchAllIssues(repositoryName, page + 1, issues);
  } else {
    // All issues fetched
    return issues;
  }
}

export async function getCachedIssues(repositoryName) {
  try {
    // console.log({ getCachedIssues: { repositoryName } });

    const key = `${repositoryName}-issues`;
    // Check if issues are already cached
    const cachedIssues = await cache.get(key);
    if (cachedIssues) {
      // console.log("Returning cached issues");
      return cachedIssues;
    }

    // If not cached, fetch all issues from GitHub
    const issues = await fetchAllIssues(repositoryName);

    // Cache the fetched issues
    await cache.set(key, issues);
    // console.log("Fetched and cached issues from GitHub");
    return issues;
  } catch (error) {
    console.error("Error fetching issues from GitHub:", error);
    throw error;
  }
}

// Check if an issue exists in a repository
export async function issueExists(repositoryName, title, body) {
  try {
    const issues = await getCachedIssues(repositoryName);
    return issues.some(
      (i) =>
        !i.pull_request &&
        i.title === title &&
        (i.body || "").trim() === (body || "").trim(),
    );
  } catch (error) {
    console.error(
      `Error checking issue "${title}" in repository ${repositoryName}: ${error.message}`,
    );
    process.exit(1);
  }
}

export function makeBodyWithSourceLink(issue) {
  let newBody;
  if (issue?.body?.trim?.()?.length > 0) {
    newBody = `${issue.body}

---
Forked from ${issue.html_url} by https://github.com/konard/gh-org-migrator`;
  } else {
    newBody = `Forked from ${issue.html_url} by https://github.com/konard/gh-org-migrator`;
  }
  return newBody;
}

// Check the rate limit status
export async function checkRateLimit() {
  try {
    const response = await octokit.rateLimit.get();
    const rateLimit = response.data.resources.core;
    console.log(
      `Rate limit: ${rateLimit.remaining}/${rateLimit.limit}, resets at ${new Date(rateLimit.reset * 1000)}`,
    );
    if (rateLimit.remaining < 10) {
      await sleep(Math.max(0, rateLimit.reset * 1000 - Date.now() + 10000));
    }
    return rateLimit.remaining;
  } catch (error) {
    console.error(`Error checking rate limit: ${error.message}`);
    process.exit(1);
  }
}

// Create issues for a given repository with delay and rate limit check
export async function createIssues(repositoryName, issues) {
  for (const issue of issues) {
    const body = makeBodyWithSourceLink(issue);
    const exists = await issueExists(repositoryName, issue.title, body);
    if (!exists) {
      try {
        await checkRateLimit();
        console.log(
          `Creating issue "${issue.title}" in repository ${repositoryName}...`,
        );
        const { data } = await octokit.issues.create({
          owner: TARGET_ORGANIZATION,
          repo: repositoryName,
          title: issue.title,
          body,
        });
        const key = `${repositoryName}-issues`;
        const cached = await cache.get(key);
        if (cached) await cache.set(key, [...cached, data]);
        console.log(
          `Issue "${issue.title}" in repository ${repositoryName} is created.`,
        );
        await sleep(defaultIntervalMs);
      } catch (error) {
        console.error(
          `Error creating issue "${issue.title}" in repository ${repositoryName}: ${error.message}`,
        );
        process.exit(1);
      }
    } else {
      console.log(
        `Issue "${issue.title}" already exists in repository ${repositoryName}. Skipping creation.`,
      );
    }
  }
}

export async function pushIssuesForAllRepositories(repos) {
  for (const repo of repos) {
    const repositoryName = repo.name;
    const issuesFilePath = path.join(
      INPUT_DIR,
      `${repositoryName}.issues.json`,
    );
    const issues = readJSON(issuesFilePath);
    await createIssues(repositoryName, issues);
  }
}

async function main() {
  try {
    const repoFilePath = path.join(INPUT_DIR, "org.repos.json");
    const repos = readJSON(repoFilePath);

    await pushIssuesForAllRepositories(repos);

    console.log(
      `Issues pushing completed. All issues are uploaded to the ${TARGET_ORGANIZATION} organization.`,
    );
  } catch (error) {
    console.error(`Unexpected error: ${error.message}`);
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
