import { digest } from "./git.js";

const footer = /\n\n<!-- git-hosting-sync:([a-f0-9]{64}):([a-f0-9]{64}) -->$/;
const keyOf = (item) => item.body.match(footer)?.[1];
const content = (item) => [
  item.type,
  item.title,
  item.state,
  item.head,
  item.base,
  item.body.replace(footer, ""),
];
const pristine = (item) =>
  digest(content(item)) === item.body.match(footer)?.[2];
const ownerOf = (raw) => raw.user ?? raw.author ?? raw.reporter;
const owned = (raw, actor) =>
  actor != null && (ownerOf(raw)?.uuid ?? ownerOf(raw)?.id) === actor;
const same = (a, b) =>
  a.type === b.type && String(a.number) === String(b.number);

function marked(key, item) {
  const hash = digest(content(item));
  return {
    ...item,
    body: item.body + `\n\n<!-- git-hosting-sync:${key}:${hash} -->`,
  };
}

function desired(key, source, kind) {
  const archived = source.type === "pull" && kind === "issue";
  const origin = source.url ?? `${source.type} #${source.number}`;
  const attribution = source.author ? " by " + source.author : "";
  const branches = archived ? ` (${source.head} → ${source.base})` : "";
  const body = `${source.body}\n\nMirrored from ${origin}${attribution}${branches}`;
  const next = {
    title: (archived ? "[PR] " : "") + source.title,
    body,
    type: kind,
    state: source.state,
  };
  if (kind === "pull")
    Object.assign(next, { head: source.head, base: source.base });
  return marked(key, next);
}

// An identical title, a matching marker, or an empty comments count alone
// cannot establish that a copy has had no independent activity.
function untouched(raw, actor) {
  const created = raw.created_at ?? raw.createdAt ?? raw.created_on;
  const updated = raw.updated_at ?? raw.updatedAt ?? raw.updated_on;
  return (
    owned(raw, actor) &&
    created &&
    created === updated &&
    !raw.edited_at &&
    !raw.last_edited_at &&
    !raw.locked &&
    !raw.discussion_locked &&
    !raw.assignee &&
    !raw.assignees?.length &&
    !raw.assignedUsers?.length &&
    !raw.labels?.length &&
    !raw.milestone &&
    !raw.reactions?.total_count &&
    !raw.upvotes &&
    !raw.downvotes &&
    !raw.comments &&
    !raw.review_comments &&
    !raw.user_notes_count &&
    !raw.requested_reviewers?.length &&
    !raw.requested_teams?.length &&
    !raw.merged &&
    !raw.merged_at &&
    !raw.draft &&
    !raw.pinned &&
    !raw.pull_request &&
    !raw.sub_issues_summary?.total &&
    !raw.replies?.length &&
    !raw.reactions?.length &&
    !raw.task_completion_status?.count &&
    !raw.time_stats?.total_time_spent &&
    !raw.due_date &&
    !raw.weight &&
    !raw.closed_by
  );
}

function identical(item, expected) {
  return (
    expected &&
    item.body === expected.body &&
    item.title === expected.title &&
    item.state === expected.state &&
    item.head === expected.head &&
    item.base === expected.base
  );
}

async function removable(api, item, actor, expected) {
  if (!identical(item, expected)) return false;
  if (!untouched(item.raw, actor)) return false;
  if ((await api.comments(item)).length || (await api.reactions(item)).length)
    return false;
  if (item.type === "pull" && (await api.reviews(item)).length) return false;
  const fresh = await api.get(item);
  return (
    same(item, fresh) &&
    untouched(fresh.raw, actor) &&
    identical(fresh, expected)
  );
}

function discussion(source) {
  const rows = source.comments.map((note) => ["comment", note]);
  for (const review of source.reviews ?? []) {
    if (review.body || review.state)
      rows.push([
        "review",
        {
          number: review.id,
          body: `[${review.state}] ${review.body ?? ""}`,
          author: review.user?.login,
        },
      ]);
  }
  for (const line of [
    ...(source.inline ?? []),
    ...(source.reviews ?? []).flatMap((r) => r.inline ?? []),
  ]) {
    rows.push([
      "inline",
      {
        number: line.id,
        body: `${line.path}:${line.line ?? line.position} — ${line.body}`,
        author: line.user?.login,
      },
    ]);
  }
  return rows;
}

function index(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    const group = groups.get(key);
    if (!group.some((other) => same(other, row))) group.push(row);
  }
  return groups;
}

export async function reconcile({
  api,
  records,
  extra,
  sourceId,
  branches,
  autoFix = false,
  dryRun = false,
  ledger = {},
  persist = () => {},
}) {
  const actions = [];
  const existing = records.length ? await api.items() : [];
  const assign =
    api.catalog && (await api.catalog({ records, extra, dryRun, actions }));
  const groups = index(existing);
  const seen = new Set();
  let actor;
  const me = () => (actor ??= api.me());
  function remember(key, row) {
    if (dryRun || !row?.number || (ledger[key] && same(ledger[key], row)))
      return;
    ledger[key] = { type: row.type, number: row.number };
    persist(ledger);
  }
  function select(rows, group, key) {
    const previous = ledger[key] && rows.find((row) => same(ledger[key], row));
    return previous ?? group?.slice().sort((a, b) => a.number - b.number)[0];
  }
  for (const source of records) {
    const key = digest([sourceId, source.type, String(source.number)]);
    if (seen.has(key)) continue;
    seen.add(key);
    const matches = groups.get(key) ?? [];
    let current = select(existing, matches, key);
    let adopted = false;
    const legacy =
      source.url &&
      existing.filter(
        (row) =>
          row.type === "issue" &&
          row.body.endsWith(
            `Forked from ${source.url} by https://github.com/konard/gh-org-migrator`,
          ),
      );
    const native =
      source.type === "pull" &&
      api.pullsEnabled &&
      !source.fork &&
      source.state === "open" &&
      branches.includes(source.head) &&
      branches.includes(source.base);
    const kind = current?.type ?? (native ? "pull" : "issue");
    const next = desired(key, source, kind);
    const label = `${source.type} #${source.number}`;
    if (!current && legacy?.length) {
      // Only adopt a legacy copy if its historical decoration still matches.
      const body =
        (source.body.trim() ? source.body + "\n\n---\n" : "") +
        `Forked from ${source.url} by https://github.com/konard/gh-org-migrator`;
      const exact = legacy.filter(
        (row) => row.title === source.title && row.body === body,
      );
      if (!exact.length || !owned(exact[0].raw, await me())) {
        actions.push("preserve legacy " + label);
        continue;
      }
      current = exact[0];
      adopted = true;
      if (autoFix)
        for (const copy of exact.slice(1)) {
          if (
            same(current, copy) ||
            !(await removable(api, copy, await me(), current))
          )
            continue;
          actions.push("remove legacy duplicate " + label);
          if (!dryRun) await api.remove(copy);
        }
    }
    if (current && !owned(current.raw, await me())) {
      actions.push("preserve foreign " + label);
      continue;
    }
    // A provider can mutate the saved object in place. Keep the last
    // verified text so a simultaneous source edit cannot orphan its copies.
    const before =
      autoFix && current && keyOf(current) === key && pristine(current)
        ? { ...current }
        : undefined;
    if (!current) {
      if (kind === "issue" && !api.issueEnabled) {
        actions.push("archive only " + label);
        continue;
      }
      actions.push("create " + label + " as " + kind);
      if (dryRun) continue;
      // Many hosts can only create open issues. Make the intermediate
      // state replayable if the second request fails after the POST.
      if (next.state === "closed") {
        current = await api.save(
          desired(key, { ...source, state: "open" }, kind),
        );
        remember(key, current);
        current = await api.save(next, current);
      } else current = await api.save(next);
    } else if (current.body !== next.body || !pristine(current)) {
      if (
        (adopted || (keyOf(current) === key && pristine(current))) &&
        owned(current.raw, await me())
      ) {
        actions.push("update " + label);
        if (!dryRun) current = await api.save(next, current);
      } else {
        actions.push("preserve edited " + label);
      }
    }
    if (!adopted && current.body !== next.body && keyOf(current) !== key) {
      // The ledger still prevents re-creation, but the original marker is gone.
      continue;
    }
    remember(key, current);
    if (assign && pristine(current) && keyOf(current) === key) {
      const previous = ledger[key]?.catalog;
      const applied = await assign(source, current, previous);
      if (applied && JSON.stringify(previous) !== JSON.stringify(applied)) {
        ledger[key].catalog = applied;
        persist(ledger);
      }
    }
    const notes = await api.comments(current);
    const noteGroups = index(notes);
    for (const [type, note] of discussion(source)) {
      if (note.number == null) throw Error("Missing comment identity");
      const noteKey = digest([key, type, String(note.number)]);
      if (seen.has(noteKey)) continue;
      seen.add(noteKey);
      const wanted = marked(noteKey, {
        type: "comment",
        body: (note.author ? `**${note.author}**\n\n` : "") + note.body,
      });
      const copies = noteGroups.get(noteKey) ?? [];
      const old = select(notes, copies, noteKey);
      const previousBody = old?.body;
      if (!old || old.body !== wanted.body) {
        if (
          old &&
          (keyOf(old) !== noteKey ||
            !pristine(old) ||
            !owned(old.raw, await me()))
        ) {
          actions.push("preserve edited comment " + label);
          continue;
        }
        actions.push((old ? "update" : "create") + " comment " + label);
        if (!dryRun) {
          const saved = await api.comment(current, wanted.body, old);
          remember(noteKey, {
            type: "comment",
            number: saved.uuid ?? saved.id,
          });
        }
      } else remember(noteKey, old);
      if (autoFix && old && owned(old.raw, await me())) {
        for (const copy of copies) {
          if (
            same(copy, old) ||
            (copy.body !== wanted.body && copy.body !== previousBody) ||
            !untouched(copy.raw, await me())
          )
            continue;
          const expectedBody = copy.body;
          const refreshed = await api.comments(current);
          const retained = refreshed.find((row) => same(old, row));
          const fresh = refreshed.find((row) => same(copy, row));
          if (
            retained?.body !== (dryRun ? previousBody : wanted.body) ||
            !owned(retained.raw, await me()) ||
            fresh?.body !== expectedBody ||
            !untouched(fresh.raw, await me()) ||
            !api.removeComment ||
            (api.commentReactions &&
              (await api.commentReactions(current, fresh)).length)
          )
            continue;
          actions.push("remove duplicate comment " + label);
          if (!dryRun) await api.removeComment(current, copy);
        }
      }
    }
    if (
      autoFix &&
      current.body === next.body &&
      pristine(current) &&
      owned(current.raw, await me())
    ) {
      for (const copy of matches) {
        if (same(copy, current) || copy.type !== kind) continue;
        const expected = identical(copy, next) ? next : before;
        if (!(await removable(api, copy, await me(), expected))) {
          actions.push("preserve divergent duplicate " + label);
          continue;
        }
        actions.push("remove duplicate " + label);
        if (!dryRun) await api.remove(copy);
      }
    }
  }
  return actions;
}
