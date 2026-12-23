import test from "node:test";
import assert from "node:assert/strict";
import { endpoint } from "../src/providers.js";

function fixture(config, responses) {
  const calls = [];
  const host = endpoint(
    { kind: "org", owner: "dev", ...config },
    async (url, options) => {
      calls.push({
        url,
        method: options.method,
        body: options.body && JSON.parse(options.body),
        headers: options.headers,
      });
      assert.ok(responses.length, "Unexpected request " + url.pathname);
      const value = responses.shift();
      return value instanceof Response ? value : Response.json(value);
    },
  );
  return { calls, host };
}

test("all pages of organization repositories, including private repositories, and owner filtering", async () => {
  const row = (name) => ({ name, owner: { login: "dev" } });
  const { host, calls } = fixture({ provider: "github" }, [
    Response.json([row("a")], {
      headers: {
        link: '<https://api.github.com/orgs/dev/repos?page=2>; rel="next"',
      },
    }),
    [row("b"), { name: "ignore", owner: { login: "other" } }],
    new Response(null, { status: 404 }),
    { name: "b", private: true },
  ]);
  assert.deepEqual(await host.discover(), ["a", "b"]);
  assert.equal(await host.lookup("b"), null);
  await host.create("b", { private: true });
  assert.equal(calls[3].body.private, true);
  assert.equal(calls[3].url.pathname, "/orgs/dev/repos");
});

test("do not leak credentials on foreign pagination or treat errors as missing repositories", async () => {
  const { host, calls } = fixture({ provider: "github" }, [
    Response.json([], {
      headers: { link: '<https://foreign.invalid/>; rel="next"' },
    }),
    new Response(null, { status: 403 }),
  ]);
  await assert.rejects(host.discover(), /Cross-origin/);
  await assert.rejects(host.lookup("x"), /403/);
  assert.equal(calls.length, 2);
});

test("GitLab resolves nested namespaces and uses local merge request IDs for notes and updates", async () => {
  const raw = {
    iid: 3,
    id: 99,
    title: "Change",
    description: "text",
    state: "opened",
    source_branch: "topic",
    target_branch: "main",
  };
  const { host, calls } = fixture(
    { provider: "gitlab", owner: "dev/sub", extras: [] },
    [
      [{ namespace: { full_path: "dev/sub" }, path: "x" }],
      { id: 7, full_path: "dev/sub" },
      {},
      [],
      [raw],
      [{ id: 1, body: "ok" }],
      { ...raw, state: "closed" },
    ],
  );
  assert.deepEqual(await host.discover(), ["x"]);
  await host.create("x", { private: true });
  assert.equal(calls[2].body.namespace_id, 7);
  const api = host.tracker("x", {});
  const {
    records: [pr],
  } = await api.read();
  assert.equal(pr.comments[0].body, "ok");
  assert.equal(
    calls[5].url.pathname,
    "/api/v4/projects/dev%2Fsub%2Fx/merge_requests/3/notes",
  );
  await api.save({ ...pr, state: "closed" }, pr);
  assert.equal(calls[6].body.state_event, "close");
});

for (const provider of [
  "github",
  "forgejo",
  "codeberg",
  "gitverse",
  "gitcode",
  "gitee",
  "crada",
]) {
  test(provider + " compatible user, issue and PR endpoints", async () => {
    const options =
      provider === "forgejo"
        ? { web: "https://example.org" }
        : provider === "crada"
          ? {
              web: "https://example.org",
              api: "https://example.org/api/v1",
              dialect: "forgejo",
            }
          : {};
    const issue = { number: 1, title: "a", state: "open", body: "x" };
    const pr = {
      ...issue,
      number: 2,
      head: { ref: "b", repo: { id: 1 } },
      base: { ref: "main", repo: { id: 1 } },
    };
    const { host, calls } = fixture({ provider, ...options, kind: "user" }, [
      [{ name: "r", owner: { login: "dev" } }],
      [issue, { ...pr, pull_request: {} }],
      [pr],
      issue,
      pr,
      {},
    ]);
    assert.deepEqual(await host.discover(), ["r"]);
    const api = host.tracker("r", {});
    const rows = await api.items();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].head, "b");
    assert.equal(calls[1].url.searchParams.get("state"), "all");
    await api.save(rows[0]);
    await api.save(rows[1]);
    await api.comment(rows[0], "hello");
    assert.match(calls[0].url.pathname, /users\/dev\/repos$/);
    assert.equal(calls[4].body.base, "main");
    assert.equal(calls[5].body.body, "hello");
  });
}

test("GitFlic HAL issue pagination, alias normalization and discussions", async () => {
  const page = (i, title) => ({
    _embedded: {
      issueModelList: [{ localId: i + 1, title, status: { id: "OPEN" } }],
    },
    page: { number: i, totalPages: 2 },
  });
  const { host, calls } = fixture({ provider: "gitflic" }, [
    page(0, "A"),
    page(1, "B"),
    { page: { totalElements: 0, totalPages: 0 } },
    {},
  ]);
  assert.equal(host.normalize("r.x"), "r-x");
  const api = host.tracker("r-x", {});
  const rows = await api.items();
  assert.equal(rows.length, 2);
  await api.comment(rows[1], "hello");
  assert.equal(
    calls[3].url.pathname,
    "/project/dev/r-x/issue-discussion/2/create",
  );
  assert.equal(calls[3].body.note, "hello");
});

test("Bitbucket Cloud follows next and enumerates all pull states", async () => {
  const { host, calls } = fixture({ provider: "bitbucket" }, [
    {
      values: [{ slug: "a" }],
      next: "https://api.bitbucket.org/2.0/repositories/dev?page=2",
    },
    { values: [{ slug: "b" }] },
    ...Array(4).fill({ values: [] }),
  ]);
  assert.deepEqual(await host.discover(), ["a", "b"]);
  await host.tracker("a", { has_issues: true }).items();
  assert.equal(calls[4].url.searchParams.get("state"), "DECLINED");
});

test("Radicle HTTP delegate discovery, issue comments and patch revisions", async () => {
  const project = {
    rid: "rad:z1234",
    visibility: { type: "public" },
    payloads: { "xyz.radicle.project": { data: { name: "code" } } },
  };
  const common = {
    author: { alias: "user" },
    title: "Title",
    state: { status: "closed" },
  };
  const { host, calls } = fixture(
    {
      provider: "radicle-http",
      web: "https://seed.example",
      owner: "did:key:z123",
    },
    [
      [project],
      project,
      [
        {
          ...common,
          id: "i",
          discussion: [
            { body: "initial" },
            { author: common.author, id: "ok", body: "reply" },
          ],
        },
      ],
      [
        {
          ...common,
          id: "p",
          revisions: [
            {
              oid: "head",
              base: "main",
              description: "fix",
              discussions: [],
              reviews: [{ id: "r" }],
            },
          ],
        },
      ],
    ],
  );
  assert.deepEqual(await host.discover(), ["code"]);
  assert.equal(host.url("code"), "https://seed.example/rad:z1234.git");
  assert.equal((await host.lookup("code")).private, false);
  const data = await host.tracker("code").read();
  assert.equal(calls[2].url.searchParams.get("page"), "0");
  assert.equal(calls[3].url.searchParams.get("status"), "all");
  assert.equal(data.records[0].comments[0].body, "reply");
  assert.equal(data.records[1].raw.revisions[0].reviews[0].id, "r");
});

test("GitFlic preserves nested review notes and uses authenticated actor identity", async () => {
  const hal = (...entries) => ({ _embedded: { list: entries } });
  const { host, calls } = fixture({ provider: "gitflic", kind: "user" }, [
    hal({ alias: "demo", owner: { alias: "dev" } }),
    { id: "self" },
    hal({
      rootNote: { uuid: "first", message: "body" },
      replies: [{ uuid: "reply", message: "answer" }],
    }),
    {},
  ]);
  assert.deepEqual(await host.discover(), ["demo"]);
  const api = host.tracker("demo", {});
  assert.equal(await api.me(), "self");
  const parent = { type: "pull", number: 3 };
  const notes = await api.comments(parent);
  assert.deepEqual(
    notes.map((r) => [r.number, r.body]),
    [
      ["first", "body"],
      ["reply", "answer"],
    ],
  );
  await api.removeComment(parent, notes[1]);
  assert.equal(calls[0].url.pathname, "/user/dev/projects");
  assert.equal(calls[1].url.pathname, "/user/me");
  assert.equal(
    calls[3].url.pathname,
    "/project/dev/demo/merge-request/3/discussions/delete/reply",
  );
});

test("GitHub deletes a confirmed duplicate by its global ID and propagates GraphQL errors", async () => {
  const { host, calls } = fixture({ provider: "github" }, [
    { data: { deleteIssue: { clientMutationId: null } } },
    { errors: [{ message: "forbidden" }] },
  ]);
  const api = host.tracker("demo", {});
  const issue = { type: "issue", number: 1, raw: { node_id: "node-1" } };
  await api.remove(issue);
  assert.equal(calls[0].url.pathname, "/graphql");
  assert.deepEqual(calls[0].body.variables, { id: "node-1" });
  await assert.rejects(api.remove(issue), /refused/);
});

test("Azure Repos reads full PR descriptions, threads and linked work items only", async () => {
  const raw = {
    pullRequestId: 2,
    title: "Review",
    description: "x".repeat(450),
    sourceRefName: "refs/heads/feature",
    targetRefName: "refs/heads/main",
    status: "active",
    createdBy: { id: 1 },
  };
  const { host, calls } = fixture(
    { provider: "azure-devops", owner: "dev/team" },
    [
      { value: [{ name: "repo" }] },
      { value: [{ pullRequestId: 2, description: "truncated" }] },
      raw,
      { value: [{ id: 7, comments: [{ id: 3, content: "reply" }] }] },
      { value: [{ id: "4" }] },
      { id: 4, fields: { "System.Title": "bug", "System.State": "Done" } },
      { comments: [{ id: 5, text: "hello" }] },
      { ...raw, status: "abandoned" },
      { id: 1, comments: [{ id: 2 }] },
    ],
  );
  assert.deepEqual(await host.discover(), ["repo"]);
  const api = host.tracker("repo");
  const {
    records: [pr, issue],
  } = await api.read();
  assert.equal(pr.body.length, 450);
  assert.equal(pr.comments[0].number, "7/3");
  assert.equal(issue.comments[0].body, "hello");
  assert.equal(issue.state, "closed");
  assert.equal(calls[1].url.searchParams.get("searchCriteria.status"), "all");
  await api.save({ ...pr, state: "closed" }, pr);
  assert.equal(calls[7].body.status, "abandoned");
  assert.deepEqual(await api.comment(pr, "message"), { id: "1/2" });
});

test("a host ignoring pagination cannot produce an unbounded inventory", async () => {
  const page = Array.from({ length: 50 }, (_, i) => ({
    name: "r" + i,
    owner: { login: "dev" },
  }));
  const { host, calls } = fixture({ provider: "github" }, [page, page]);
  await assert.rejects(host.discover(), /Repeated page/);
  assert.equal(calls.length, 2);
});

test("Forgejo can return null reactions, but an absent or malformed response never authorizes removal", async () => {
  const { host } = fixture({ provider: "codeberg" }, [
    null,
    new Response(null, { status: 204 }),
    {},
  ]);
  const api = host.tracker("repo", {});
  assert.deepEqual(await api.reactions({ number: 1 }), []);
  await assert.rejects(api.reactions({ number: 1 }));
  await assert.rejects(api.reactions({ number: 1 }));
});

test("SourceCraft uses repository slugs, separate Git endpoint and short opaque pages", async () => {
  const repo = {
    slug: "project",
    name: "Display name",
    organization: { slug: "dev" },
  };
  const { host, calls } = fixture({ provider: "sourcecraft" }, [
    { repositories: [repo], next_page_token: "a+/=" },
    { repositories: [{ ...repo, slug: "other" }] },
    repo,
  ]);
  assert.deepEqual(await host.discover(), ["project", "other"]);
  assert.equal(calls[0].url.origin, "https://api.sourcecraft.tech");
  assert.equal(calls[1].url.searchParams.get("page_token"), "a+/=");
  assert.equal(
    host.url("project"),
    "https://git.sourcecraft.dev/dev/project.git",
  );
  await host.create("project", { private: true });
  assert.equal(calls[2].body.visibility, "private");
  assert.equal(calls[2].url.pathname, "/orgs/dev/repos");
  const page = { repositories: [repo], next_page_token: "repeat" };
  const user = fixture({ provider: "sourcecraft", kind: "user" }, [page, page]);
  await assert.rejects(user.host.discover(), /Repeated SourceCraft/);
  assert.equal(user.calls[0].url.pathname, "/me/repos");
});

test("SourceCraft archives issue links, attachment metadata, fork branches, inline notes and reviewers", async () => {
  const { host } = fixture({ provider: "sourcecraft" }, [
    {
      issues: [
        {
          slug: "42",
          title: "Bug",
          status: { status_type: "completed" },
          visibility: "private",
        },
      ],
    },
    {
      pull_requests: [
        {
          slug: "7",
          title: "PR",
          status: "open",
          source: { label: "other/fork:patch", ref: "patch" },
          target: { label: "dev/code:main", ref: "main" },
        },
      ],
    },
    {
      issue_comments: [{ id: "n1", body: "fixed", author: { slug: "alice" } }],
    },
    { attachments: [{ id: "a1" }] },
    { links: [{ id: "l1" }] },
    {
      pull_request_comments: [{ id: "n2", body: "edit", anchor: { line: 4 } }],
    },
    { attachments: [] },
    { reviewers: [{ review_decision: "approved" }] },
    { items: [{ slug: "bug" }] },
    { items: [] },
    { releases: [] },
  ]);
  const {
    records: [issue, pull],
    extra,
  } = await host.tracker("code").read();
  assert.equal(issue.number, "42");
  assert.equal(issue.state, "closed");
  assert.equal(issue.raw.visibility, "private");
  assert.equal(issue.comments[0].author, "alice");
  assert.equal(issue.attachments[0].id, "a1");
  assert.equal(issue.links[0].id, "l1");
  assert.equal(pull.fork, true);
  assert.equal(pull.head, "patch");
  assert.equal(pull.comments[0].raw.anchor.line, 4);
  assert.equal(pull.reviewers.length, 1);
  assert.equal(extra.labels[0].slug, "bug");
});

test("SourceCraft closes issues, publishes PRs and comments, and guards replies and attachments", async () => {
  const issue = {
    slug: "2",
    title: "issue",
    status: { status_type: "completed" },
  };
  const pr = { slug: "3", title: "pull", status: "open" };
  const reply = { id: "r", parent_id: "c", body: "local reply" };
  const { host, calls } = fixture({ provider: "sourcecraft" }, [
    issue,
    pr,
    { id: "c" },
    { id: "c" },
    { pull_request_comments: [reply] },
    { pull_request_comments: [] },
    { attachments: [{ id: "file" }] },
    { links: [{ id: "l" }] },
    { ...pr, status: "discarded" },
  ]);
  const api = host.tracker("code");
  const old = { type: "issue", state: "open", number: "2" };
  const closed = await api.save(
    { ...old, title: "issue", state: "closed" },
    old,
  );
  assert.equal(calls[0].body.status_slug, "closed");
  const pull = await api.save({
    type: "pull",
    title: "pull",
    head: "topic",
    base: "main",
    state: "open",
  });
  assert.deepEqual(calls[1].body, {
    title: "pull",
    source_branch: "topic",
    target_branch: "main",
    publish: true,
  });
  const note = { number: "c", raw: {} };
  await api.comment(pull, "text");
  assert.equal(calls[2].body.publish, true);
  await api.comment(pull, "edit", note);
  assert.equal(calls[3].url.pathname, "/pull_comments/id:c");
  assert.equal((await api.commentReactions(pull, note)).length, 1);
  assert.equal((await api.commentReactions(pull, note)).length, 1);
  assert.equal((await api.reactions(closed)).length, 1);
  await api.remove(pull);
  assert.equal(calls.at(-1).url.pathname, "/repos/dev/code/pulls/3/discard");
});

test("anonymous GitLab uses public GraphQL for REST-restricted notes and retains numeric identities", async () => {
  const page = (key, num, next) => ({
    data: {
      project: {
        [key]: {
          notes: {
            nodes: [
              {
                id: "gid://gitlab/Note/" + num,
                body: "hello",
                author: { username: "test" },
                system: false,
              },
            ],
            pageInfo: { endCursor: next, hasNextPage: !!next },
          },
        },
      },
    },
  });
  const { host, calls } = fixture(
    {
      provider: "gitlab",
      web: "https://example.org/gl",
      owner: "dev/sub",
      extras: [],
    },
    [
      [{ iid: 7, title: "issue", state: "opened" }],
      [{ iid: 77, title: "PR", state: "opened" }],
      new Response(null, { status: 401 }),
      page("issue", 10, "abcd+/="),
      page("issue", 11, null),
      page("mergeRequest", 12, null),
    ],
  );
  const { records } = await host.tracker("x", { visibility: "public" }).read();
  assert.deepEqual(
    records.map((r) => r.comments.map((n) => String(n.number))),
    [["10", "11"], ["12"]],
  );
  assert.equal(records[0].comments[0].raw.id, "gid://gitlab/Note/10");
  assert.equal(records[1].comments[0].author, "test");
  assert.equal(calls[3].url.pathname, "/gl/api/graphql");
  assert.match(calls[3].url.searchParams.get("query"), /dev\/sub\/x/);
  assert.match(calls[4].url.searchParams.get("query"), /abcd\+\//);
  assert.match(calls[5].url.searchParams.get("query"), /mergeRequest/);
  assert.equal(calls[5].headers.Authorization, undefined);
});

test("incomplete GitLab public notes stop the backup and credentials never silently downgrade", async (t) => {
  const note = { type: "pull", number: 3 };
  const failed = new Response(null, { status: 401 });
  const config = { provider: "gitlab" };
  const partial = fixture(config, [
    failed,
    { errors: [{ message: "rate limited" }], data: { project: null } },
  ]);
  await assert.rejects(
    partial.host.tracker("x", { visibility: "public" }).comments(note),
    /GitLab.*notes/,
  );
  const privateRepo = fixture(config, [failed]);
  await assert.rejects(
    privateRepo.host.tracker("x", { visibility: "private" }).comments(note),
    /401/,
  );
  assert.equal(privateRepo.calls.length, 1);
  process.env.GL_TEST_TOKEN = "fake";
  t.after(() => delete process.env.GL_TEST_TOKEN);
  const authed = fixture({ ...config, tokenEnv: "GL_TEST_TOKEN" }, [failed]);
  await assert.rejects(
    authed.host.tracker("x", { visibility: "public" }).comments(note),
    /401/,
  );
  assert.equal(authed.calls.length, 1);
});

test("GitLab public labels, milestones and release collections include paginated asset links", async () => {
  const page = (nodes, endCursor = null) => ({
    nodes,
    pageInfo: { endCursor, hasNextPage: !!endCursor },
  });
  const project = (data) => ({ data: { project: data } });
  const asset = (data) => project({ release: { assets: data } });
  const denied = () => new Response(null, { status: 403 });
  const { host, calls } = fixture({ provider: "gitlab" }, [
    [],
    [],
    denied(),
    project({ labels: page([{ title: "feature" }]) }),
    denied(),
    project({ milestones: page([{ iid: "5" }]) }),
    denied(),
    project({ releases: page([{ tagName: "v1", assets: { count: 3 } }]) }),
    asset({ links: page([{ name: "a" }], "next") }),
    asset({ links: page([{ name: "b" }]) }),
    asset({ sources: page([{ format: "zip" }]) }),
  ]);
  const { extra } = await host.tracker("x", { visibility: "public" }).read();
  assert.equal(extra.labels[0].title, "feature");
  assert.equal(extra.milestones[0].iid, "5");
  assert.deepEqual(
    extra.releases[0].assets.links.map((r) => r.name),
    ["a", "b"],
  );
  assert.equal(extra.releases[0].assets.sources[0].format, "zip");
  assert.match(
    calls[9].url.searchParams.get("query"),
    /release\(tagName: "v1"\).*assets/,
  );
  assert.match(calls[9].url.searchParams.get("query"), /after: "next"/);
});

test("GitHub reuses labels, resolves milestone numbers and preserves local changes on replay", async () => {
  const item = {
    type: "pull",
    number: 7,
    raw: { labels: [{ name: "local" }] },
  };
  const source = {
    raw: { labels: ["triage", "review"], milestone: { title: "next" } },
  };
  const { host, calls } = fixture({ provider: "github" }, [
    [{ name: "Triage" }],
    { name: "review" },
    [],
    { id: 33, number: 4 },
    [],
    {},
  ]);
  const api = host.tracker("x", {});
  const actions = [];
  const assign = await api.catalog({
    records: [source],
    actions,
    extra: {
      labels: [
        { title: "review", color: "#123456", description: "from GitLab" },
      ],
      milestones: [{ title: "next", due_date: "2026-03-04" }],
    },
  });
  const state = await assign(source, item);
  assert.deepEqual(calls[1].body, {
    name: "review",
    color: "123456",
    description: "from GitLab",
  });
  assert.equal(calls[3].body.due_on, "2026-03-04T00:00:00Z");
  assert.equal(calls[4].url.pathname, "/repos/dev/x/issues/7/labels");
  assert.deepEqual(calls[4].body, { labels: ["Triage", "review"] });
  assert.deepEqual(calls[5].body, { milestone: 4 });
  await assign(
    source,
    { ...item, raw: { labels: [], milestone: { title: "local" } } },
    state,
  );
  assert.equal(calls.length, 6);
});

test("GitLab appends labels and references destination milestone IDs on merge requests", async () => {
  const record = {
    raw: {
      labels: [{ name: "enhancement", color: "aabbcc" }],
      milestone: { id: 5, title: "next", state: "closed" },
    },
  };
  const { host, calls } = fixture({ provider: "gitlab" }, [
    [],
    { name: "enhancement" },
    [],
    { id: 20, title: "next" },
    {},
    {},
  ]);
  const assign = await host
    .tracker("x", {})
    .catalog({ records: [record], actions: [] });
  await assign(record, { type: "pull", number: 3, raw: {} });
  assert.equal(calls[1].body.color, "#aabbcc");
  assert.deepEqual(calls[4].body, { state_event: "close" });
  assert.equal(
    calls[5].url.pathname,
    "/api/v4/projects/dev%2Fx/merge_requests/3",
  );
  assert.deepEqual(calls[5].body, {
    add_labels: "enhancement",
    milestone_id: 20,
  });
});

test("Forgejo dry runs plan labels without creating them, and writes use numeric IDs", async () => {
  const record = { raw: { labels: ["task"], milestone: { title: "first" } } };
  const { host, calls } = fixture(
    { provider: "forgejo", web: "https://example.org" },
    [[], [], [{ id: 12, name: "task" }], [{ id: 31, title: "first" }], [], {}],
  );
  const catalog = host.tracker("x", {}).catalog;
  const actions = [];
  const args = { records: [record], actions };
  const plan = await catalog({ ...args, dryRun: true });
  await plan(record, { type: "issue", number: 1, raw: {} });
  assert.equal(calls.length, 2);
  assert.ok(actions.includes("create label task"));
  const assign = await catalog(args);
  await assign(record, { type: "issue", number: 1, raw: {} });
  assert.deepEqual(calls[4].body, { labels: [12] });
  assert.deepEqual(calls[5].body, { milestone: 31 });
});
