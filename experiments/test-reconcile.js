import test from "node:test";
import assert from "node:assert/strict";
import { reconcile } from "../src/reconcile.js";

function fixture() {
  const clean = { user: { id: 5 }, created_at: "today", updated_at: "today" };
  const items = [],
    notes = new Map(),
    ledger = {};
  let serial = 0;
  const api = {
    issueEnabled: true,
    pullsEnabled: true,
    me: async () => 5,
    items: async () => items,
    save: async (item, old) => {
      if (old) return Object.assign(old, item);
      const row = { ...item, number: ++serial, raw: clean };
      items.push(row);
      return row;
    },
    get: async (item) => item,
    comments: async (item) => notes.get(item.number) ?? [],
    reactions: async () => [],
    reviews: async () => [],
    comment: async (item, body, old) => {
      const row = old ?? { number: ++serial, raw: clean, type: "comment" };
      row.body = body;
      if (!old) notes.set(item.number, [...(await api.comments(item)), row]);
      return { id: row.number };
    },
    remove: async (item) => items.splice(items.indexOf(item), 1),
    removeComment: async (item, copy) =>
      notes.set(
        item.number,
        notes.get(item.number).filter((r) => r !== copy),
      ),
  };
  const source = {
    type: "issue",
    number: 3,
    state: "open",
    title: "A",
    body: "B",
    comments: [],
    url: "https://github.com/x/y/issues/3",
  };
  const run = (options) =>
    reconcile({
      api,
      sourceId: "x/y",
      records: [source, source],
      branches: ["topic", "main"],
      ledger,
      ...options,
    });
  return { api, items, notes, run, source, clean };
}

test("closed issue, source edits, comment updates and removed markers on the destination", async () => {
  const { run, items, source, notes } = fixture();
  source.state = "closed";
  source.comments = [{ number: 5, body: "reply" }];
  await run({ dryRun: true });
  assert.equal(items.length, 0);
  await run();
  assert.equal(items[0].state, "closed");
  assert.deepEqual(await run(), []);
  source.title = "changed";
  source.state = "open";
  source.comments[0].body = "new";
  await run();
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "changed");
  assert.equal(items[0].state, "open");
  assert.match(notes.get(1)[0].body, /^new/);
  notes.get(1)[0].body = "local reply";
  items[0].body = "local text";
  await run({ autoFix: true });
  assert.equal(items.length, 1);
  assert.equal(notes.get(1).length, 1);
  assert.equal(notes.get(1)[0].body, "local reply");
  assert.equal(items[0].body, "local text");
});

test("auto-fix removes only verified pristine copies, rechecking activity before deletion", async () => {
  const { run, items, api, notes, clean } = fixture();
  await run();
  for (const [i, raw] of [
    {},
    {},
    { updated_at: "later" },
    { user: { id: 8 } },
    { labels: ["local"] },
    { upvotes: 1 },
    {},
    {},
    {},
    {},
  ].entries())
    items.push({ ...items[0], number: i + 2, raw: { ...clean, ...raw } });
  items[2].title = "edit";
  notes.set(8, [{ body: "new comment" }]);
  items[9].body = "edited " + items[9].body;
  api.reactions = async (row) => (row.number === 9 ? [{}] : []);
  api.get = async (row) =>
    row.number === 11 ? { ...row, title: "changed during scan" } : row;
  await run();
  assert.equal(items.length, 11);
  await run({ autoFix: true, dryRun: true });
  assert.equal(items.length, 11);
  await run({ autoFix: true });
  assert.deepEqual(
    items.map((i) => i.number),
    [1, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
});

test("auto-fix also removes clean duplicate comments while preserving edits", async () => {
  const { run, notes, source } = fixture();
  source.comments = [{ number: 1, body: "comment" }];
  await run();
  const [first] = notes.get(1);
  notes
    .get(1)
    .push(
      { ...first, number: 3 },
      { ...first, number: 4, body: "local " + first.body },
    );
  await run({ autoFix: true });
  assert.deepEqual(
    notes.get(1).map((n) => n.number),
    [2, 4],
  );
});

test("native PR lifecycle, replay of review text and archival fallback for forks and merged PRs", async () => {
  const { run, source, items, notes } = fixture();
  Object.assign(source, {
    type: "pull",
    head: "topic",
    base: "main",
    reviews: [{ id: 1, state: "APPROVED", body: "ok" }],
  });
  await run();
  assert.equal(items[0].type, "pull");
  assert.match(notes.get(1)[0].body, /APPROVED/);
  source.state = "closed";
  await run();
  assert.equal(items[0].state, "closed");
  await run({
    records: [
      { ...source, number: 4 },
      { ...source, number: 5, state: "open", fork: true },
    ],
  });
  assert.deepEqual(
    items.map((r) => r.type),
    ["pull", "issue", "issue"],
  );
  assert.match(items[1].body, /topic → main/);
});

test("adopt historical attribution and never match by title alone", async () => {
  const { run, source, items, clean } = fixture();
  const old = {
    ...source,
    raw: clean,
    body:
      "B\n\n---\nForked from " +
      source.url +
      " by https://github.com/konard/gh-org-migrator",
  };
  items.push(old, { ...old, number: 4 }, { ...old, number: 5, body: "manual" });
  await run({ autoFix: true });
  assert.deepEqual(
    items.map((r) => r.number),
    [3, 5],
  );
  assert.match(old.body, /git-hosting-sync:/);
});

test("resume an interrupted close and avoid rewriting unchanged identities", async () => {
  const { api, items, source, run } = fixture();
  const save = api.save;
  let writes = 0;
  const persist = () => writes++;
  source.state = "closed";
  api.save = async (item, old) => {
    if (old) throw Error("offline");
    return save(item);
  };
  await assert.rejects(run({ persist }), /offline/);
  api.save = save;
  await run({ persist });
  await run({ persist });
  assert.equal(items.length, 1);
  assert.equal(items[0].state, "closed");
  assert.equal(writes, 1);
});

test("do not remove a duplicate comment with a reaction", async () => {
  const { api, source, notes, run } = fixture();
  source.comments = [{ number: 12, body: "reply" }];
  await run();
  const entries = notes.get(1);
  entries.push({ ...entries[0], number: 3 });
  api.commentReactions = async () => [{ id: 123 }];
  await run({ autoFix: true });
  assert.equal(notes.get(1).length, 2);
});

test("a foreign copy of a marker must never attract mirrored comments", async () => {
  const { run, source, items, notes } = fixture();
  await run();
  items[0].raw = { user: { id: 99 } };
  source.comments = [{ number: 42, body: "reply" }];
  await run({ autoFix: true });
  assert.equal(notes.size, 0);
  assert.equal(items.length, 1);
});

test("repair untouched duplicates from the previous pass when the source changes", async () => {
  const { run, items, source, notes } = fixture();
  source.comments = [{ number: 12, body: "before" }];
  await run();
  const [issue] = items;
  items.push({ ...issue, number: 3 }, { ...issue, number: 4, title: "local" });
  const replies = notes.get(issue.number);
  replies.push(
    { ...replies[0], number: 5 },
    { ...replies[0], number: 6, body: "edited " + replies[0].body },
  );
  source.title = "after";
  source.comments[0].body = "new text";
  await run({ autoFix: true });
  assert.deepEqual(
    items.map((i) => i.title),
    ["after", "local"],
  );
  assert.deepEqual(
    notes.get(issue.number).map((n) => n.number),
    [2, 6],
  );
  assert.match(notes.get(issue.number)[0].body, /new text/);
  assert.match(notes.get(issue.number)[1].body, /edited/);
  assert.equal(
    (await run({ autoFix: true })).some((a) => a.startsWith("remove")),
    false,
  );
});

test("retain the last clean comment when the canonical edit did not stick", async () => {
  const { run, api, source, notes } = fixture();
  source.comments = [{ number: 12, body: "before" }];
  await run();
  const replies = notes.get(1);
  replies.push({ ...replies[0], number: 3 });
  source.comments[0].body = "new text";
  api.comment = async () => ({ id: replies[0].number });
  await run({ autoFix: true });
  assert.equal(notes.get(1).length, 2);
});
