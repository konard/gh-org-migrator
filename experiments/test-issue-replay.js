import assert from "node:assert/strict";
import test from "node:test";

Object.assign(process.env, {
  SOURCE_ORGANIZATION: "old",
  TARGET_ORGANIZATION: "new",
  GITHUB_ACCESS_TOKEN: "fixture",
});
const { createIssues, makeBodyWithSourceLink } =
  await import("../push-issues.js");

test("replaying a closed or repeated source issue never creates a second copy", async (t) => {
  const closed = {
    title: "Fixed",
    html_url: "https://github.com/old/r/issues/1",
  };
  const open = { title: "New", html_url: "https://github.com/old/r/issues/2" };
  const writes = [];
  const timer = setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms) =>
    timer(fn, ms === 30000 ? 0 : ms),
  );
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/rate_limit")) {
      return Response.json({ resources: { core: { remaining: 100 } } });
    }
    if (options.method === "POST") {
      const row = JSON.parse(options.body);
      writes.push(row.title);
      return Response.json(row, { status: 201 });
    }
    return Response.json(
      new URL(url).searchParams.get("state") === "all"
        ? [{ ...closed, body: makeBodyWithSourceLink(closed), state: "closed" }]
        : [],
    );
  });
  await createIssues("r", [closed, open, open]);
  assert.deepEqual(writes, ["New"]);
});
