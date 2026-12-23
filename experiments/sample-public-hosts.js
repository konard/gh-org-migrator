// Optional, read-only contract probe. Keep only the first result of each list.
// Never use this deliberately truncated transport for real synchronization.
import { endpoint } from "../src/providers.js";

const examples = [
  {
    provider: "gitlab",
    tokenEnv: process.env.GITLAB_TOKEN ? "GITLAB_TOKEN" : undefined,
    owner: "gitlab-org",
    repo: "gitlab",
  },
  {
    provider: "forgejo",
    web: "https://codeberg.org",
    owner: "forgejo",
    repo: "forgejo",
  },
  {
    provider: "gitea",
    web: "https://gitea.com",
    owner: "gitea",
    repo: "runner",
  },
  { provider: "gitee", owner: "oschina", repo: "git-osc" },
  {
    provider: "bitbucket",
    owner: "atlassian",
    repo: "atlassian-aws-deployment",
  },
  {
    provider: "radicle-http",
    web: "https://seed.radicle.xyz",
    owner: "radicle",
    repo: "heartwood",
    rid: "rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5",
  },
];
async function sample(url, options) {
  if (options.method !== "GET") throw Error("Read-only probe");
  for (const key of ["limit", "per_page", "perPage", "pagelen"]) {
    if (url.searchParams.has(key)) url.searchParams.set(key, "1");
  }
  if (url.pathname.endsWith("/api/graphql")) {
    url.searchParams.set(
      "query",
      url.searchParams.get("query").replace("first: 50", "first: 1"),
    );
  }
  const response = await fetch(url, options);
  if (!response.ok) return response;
  const body = await response.json();
  const project = body.data?.project;
  if (project) {
    const scope =
      project.issue ??
      project.mergeRequest ??
      project.release?.assets ??
      project;
    for (const page of Object.values(scope))
      if (page?.pageInfo) page.pageInfo.hasNextPage = false;
  }
  if (Array.isArray(body)) return Response.json(body.slice(0, 1));
  if (body.values) return Response.json({ values: body.values.slice(0, 1) });
  return Response.json(body);
}
for (const config of examples) {
  if (process.argv.length > 2 && !process.argv.includes(config.provider))
    continue;
  try {
    const host = endpoint({ ...config, kind: "org" }, sample);
    const repo = await host.lookup(config.repo);
    const { records, extra } = await host.tracker(config.repo, repo).read();
    console.log(
      config.provider,
      records.map(
        (r) =>
          r.type + " " + r.state + " sampled comments " + r.comments.length,
      ),
      Object.keys(extra),
    );
  } catch (error) {
    process.exitCode = 1;
    console.error(config.provider, error.message);
  }
}
