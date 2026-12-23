// SourceCraft uses opaque page tokens even when a page is shorter than requested.
// https://api.sourcecraft.tech/sourcecraft.swagger.json
export async function collect(call, path, key) {
  const rows = [];
  const tokens = new Set();
  let token;
  do {
    const params = new URLSearchParams({ page_size: "50" });
    if (token) params.set("page_token", token);
    const page = await call(path + "?" + params);
    if (!Array.isArray(page[key])) throw Error("Invalid collection " + key);
    rows.push(...page[key]);
    token = page.next_page_token;
    if (tokens.has(token)) throw Error("Repeated SourceCraft page token");
    tokens.add(token);
  } while (token);
  return rows;
}

function normalize(raw, type) {
  const pr = type === "pull";
  const status = pr ? raw.status : raw.status?.status_type;
  if (!raw.slug || !raw.title || !status)
    throw Error("Incomplete SourceCraft " + type);
  const closed = ["completed", "cancelled", "merged", "discarded"].includes(
    status,
  );
  return {
    type,
    number: raw.slug,
    title: raw.title,
    body: raw.description ?? "",
    author: raw.author?.slug,
    state: closed ? "closed" : "open",
    head: raw.source?.ref ?? raw.source_branch,
    base: raw.target?.ref ?? raw.target_branch,
    fork:
      pr &&
      (!raw.source?.label ||
        !raw.target?.label ||
        raw.source.label.split(":")[0] !== raw.target.label.split(":")[0]),
    raw,
  };
}

export function sourcecraft({ call }, base, extras) {
  const collection = (type) => base + (type === "issue" ? "/issues" : "/pulls");
  const path = (item) =>
    collection(item.type) + "/" + encodeURIComponent(item.number);
  const get = async (item) => normalize(await call(path(item)), item.type);
  async function items() {
    const issues = await collect(call, collection("issue"), "issues");
    const pulls = await collect(call, collection("pull"), "pull_requests");
    return [
      ...issues.map((row) => normalize(row, "issue")),
      ...pulls.map((row) => normalize(row, "pull")),
    ];
  }
  async function comments(item) {
    const key =
      item.type === "issue" ? "issue_comments" : "pull_request_comments";
    const notes = await collect(call, path(item) + "/comments", key);
    return notes
      .filter((row) => !row.is_deleted)
      .map((raw) => ({
        number: raw.id,
        type: "comment",
        author: raw.author?.slug,
        body: raw.body ?? "",
        raw,
      }));
  }
  const reviewers = (item) =>
    collect(call, path(item) + "/reviewers", "reviewers");
  const attachments = async (item) =>
    (await call(path(item) + "/attachments")).attachments;
  const links = (item) => collect(call, path(item) + "/issue_links", "links");
  async function read() {
    const records = await items();
    for (const item of records) {
      item.comments = await comments(item);
      item.attachments = await attachments(item);
      if (item.type === "pull") item.reviewers = await reviewers(item);
      else item.links = await links(item);
    }
    const extra = {};
    for (const resource of extras ?? ["labels", "milestones", "releases"]) {
      if (!/^[\w-]+$/.test(resource)) throw Error("Invalid extra collection");
      extra[resource] = await collect(
        call,
        base + "/" + resource,
        ["labels", "milestones"].includes(resource) ? "items" : resource,
      );
    }
    return { records, extra };
  }
  async function save(next, old) {
    const pr = next.type === "pull";
    const data = { title: next.title, description: next.body };
    if (pr) {
      data.target_branch = next.base;
      if (!old)
        Object.assign(data, { source_branch: next.head, publish: true });
    } else if (old && old.state !== next.state) {
      data.status_slug = next.state;
    }
    const row = await call(
      old ? path(old) : collection(next.type),
      old ? "PATCH" : "POST",
      data,
    );
    const item = normalize(row, next.type);
    if (pr && item.state !== next.state) {
      const action = next.state === "closed" ? "/discard" : "/reopen";
      return normalize(await call(path(item) + action, "POST", {}), "pull");
    }
    return item;
  }
  const commentPath = (item, note) =>
    (item.type === "issue" ? "/issue_comments/id:" : "/pull_comments/id:") +
    encodeURIComponent(note.number);
  return {
    issueEnabled: true,
    pullsEnabled: true,
    items,
    read,
    get,
    comments,
    save,
    me: async () => (await call("/user")).id,
    comment(item, body, old) {
      return old
        ? call(commentPath(item, old), "PATCH", { body })
        : call(
            path(item) + "/comments",
            "POST",
            item.type === "pull" ? { body, publish: true } : { body },
          );
    },
    // Attachments, links and replies also count as independent activity.
    async reactions(item) {
      const row = item.raw;
      if (
        row.status === "draft" ||
        row.linked_issues?.length ||
        row.linked_prs?.length ||
        row.deadline ||
        row.planned_start_at ||
        row.planned_end_at ||
        row.started_at ||
        row.completed_at ||
        Object.keys(row.custom_field_values ?? {}).length ||
        (row.priority && row.priority !== "normal")
      )
        return [row];
      if (item.type === "issue" && (await links(item)).length) return [row];
      return attachments(item);
    },
    reviews: reviewers,
    async commentReactions(item, note) {
      if (
        note.raw.anchor ||
        note.raw.need_resolution ||
        note.raw.attachments?.length ||
        Object.keys(note.raw.reactions ?? {}).length
      )
        return [note];
      const replies = (await comments(item)).filter(
        (row) => (row.raw.parent_id ?? row.raw.parent?.id) === note.number,
      );
      if (replies.length) return replies;
      return (await call(commentPath(item, note) + "/attachments")).attachments;
    },
    removeComment: (item, note) => call(commentPath(item, note), "DELETE"),
    remove: (item) =>
      item.type === "issue"
        ? call(path(item), "DELETE")
        : call(path(item) + "/discard", "POST", {}),
  };
}
