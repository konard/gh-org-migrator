import { catalog } from "./catalog.js";
import { publicReader } from "./gitlab.js";

const enc = encodeURIComponent;
const who = (row) => row.user ?? row.author ?? row.reporter;
const author = (row) =>
  who(row)?.login ?? who(row)?.username ?? who(row)?.display_name;
const id = (row) => row.uuid ?? row.id;

function normalize(raw, type) {
  const state = String(raw.state ?? raw.status?.id ?? "").toLowerCase();
  const number = raw.iid ?? raw.localId ?? raw.number ?? raw.id;
  if (!number || !raw.title || !state)
    throw Error(`Incomplete ${type} response`);
  const fork = raw.head
    ? !raw.head.repo || raw.head.repo.id !== raw.base?.repo?.id
    : raw.source_project_id
      ? raw.source_project_id !== raw.target_project_id
      : raw.sourceProject
        ? raw.sourceProject.id !== raw.targetProject?.id
        : raw.source?.repository?.uuid !== raw.destination?.repository?.uuid;
  return {
    type,
    number,
    title: raw.title,
    body: raw.body ?? raw.description ?? raw.content?.raw ?? "",
    url: raw.html_url ?? raw.web_url ?? raw.links?.html?.href,
    state:
      [
        "merged",
        "closed",
        "completed",
        "declined",
        "resolved",
        "invalid",
        "wontfix",
        "duplicate",
        "cancelled",
        "canceled",
      ].includes(state) || raw.merged_at
        ? "closed"
        : "open",
    head:
      raw.head?.ref ??
      raw.source_branch ??
      raw.sourceBranch?.id ??
      raw.source?.branch?.name,
    base:
      raw.base?.ref ??
      raw.target_branch ??
      raw.targetBranch?.id ??
      raw.destination?.branch?.name,
    fork,
    author: author(raw),
    raw,
  };
}

export function tracker({
  http: { call, list },
  dialect,
  base,
  repo,
  owner,
  name,
  publicGitlab,
  copyCatalog,
  extras,
  graphql,
}) {
  const gl = dialect === "gitlab",
    gf = dialect === "gitflic",
    bb = dialect === "bitbucket";
  const gh = dialect === "github",
    forge = dialect === "forgejo",
    gitee = dialect === "gitee";
  const collection = (type) =>
    base +
    (type === "issue"
      ? gf
        ? "/issue"
        : "/issues"
      : gl
        ? "/merge_requests"
        : gf
          ? "/merge-request"
          : bb
            ? "/pullrequests"
            : "/pulls");
  const path = (item) => collection(item.type) + "/" + enc(item.number);
  // Bitbucket Cloud retired issues (CHANGE-3071). The repository flag can
  // still be true, and GET /issues then returns 410 even for public repos.
  const issueEnabled =
    !bb && repo.has_issues !== false && repo.issues_enabled !== false;
  const pullsEnabled =
    !(forge && repo.empty) &&
    repo.has_pull_requests !== false &&
    repo.merge_requests_enabled !== false;
  async function items() {
    const rows = [];
    for (const type of ["issue", "pull"]) {
      if (type === "issue" ? !issueEnabled : !pullsEnabled) continue;
      const endpoint =
        collection(type) + (gf && type === "pull" ? "/list" : "");
      // Bitbucket defaults to open PRs and requires separate state filters.
      const queries =
        bb && type === "pull"
          ? ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"].map((state) => ({
              state,
            }))
          : [bb || gf ? {} : { state: "all", ...(gl ? { scope: "all" } : {}) }];
      for (const query of queries) {
        for (const row of await list(endpoint, query)) {
          if (type === "issue" && (row.pull_request || row.is_pull)) continue;
          rows.push(normalize(row, type));
        }
      }
    }
    return rows;
  }
  function discussion(item) {
    if (gl) return path(item) + "/notes";
    if (gf)
      return item.type === "issue"
        ? base + "/issue-discussion/" + enc(item.number)
        : path(item) + "/discussions";
    if (bb || gitee || dialect === "gitcode") return path(item) + "/comments";
    return collection("issue") + "/" + enc(item.number) + "/comments";
  }
  const publicApi =
    publicGitlab && publicReader(call, publicGitlab, owner + "/" + name);
  const restricted = (error) => error.status === 401 || error.status === 403;
  let usePublicNotes = false;
  async function comments(item) {
    if (usePublicNotes) return publicApi.notes(item);
    let notes;
    try {
      notes = await list(discussion(item));
    } catch (error) {
      if (!publicApi || !restricted(error)) throw error;
      usePublicNotes = true;
      return publicApi.notes(item);
    }
    return notes
      .flatMap((n) => [
        n.rootNote ? { ...n, ...n.rootNote } : n,
        ...(n.replies ?? []),
      ])
      .map((raw) => ({
        number: id(raw),
        type: "comment",
        author: author(raw),
        raw,
        body: raw.body ?? raw.message ?? raw.content?.raw ?? raw.note ?? "",
      }));
  }
  async function read() {
    const records = await items();
    for (const item of records) {
      item.comments = await comments(item);
      if (item.type === "pull" && (gh || forge || dialect === "gitcode")) {
        item.reviews = await list(path(item) + "/reviews");
        if (gh) item.inline = await list(path(item) + "/comments");
        if (forge)
          for (const review of item.reviews) {
            review.inline = await list(
              path(item) + "/reviews/" + enc(review.id) + "/comments",
            );
          }
      }
    }
    const extra = {};
    for (const resource of extras ??
      (gh || gl || forge ? ["labels", "milestones", "releases"] : [])) {
      if (!/^[\w-]+$/.test(resource)) throw Error("Invalid extra collection");
      try {
        extra[resource] = await list(
          base + "/" + resource,
          resource === "milestones" && !gl ? { state: "all" } : {},
        );
      } catch (error) {
        if (
          !publicApi ||
          !restricted(error) ||
          !["labels", "milestones", "releases"].includes(resource)
        )
          throw error;
        extra[resource] = await publicApi[resource]();
      }
    }
    return { records, extra };
  }
  async function save(next, old) {
    const { type, title, head, base: target, body, state } = next;
    const pr = type === "pull";
    let url = old ? path(old) : collection(type);
    let method = old ? "PATCH" : "POST";
    let data = { title, body };
    if (gl) {
      if (old) method = "PUT";
      data = { title, description: body };
      if (old && old.state !== state)
        data.state_event = state === "closed" ? "close" : "reopen";
      if (pr)
        Object.assign(data, {
          source_branch: old ? undefined : head,
          target_branch: target,
        });
    } else if (gf) {
      data = { title, description: body };
      if (old) method = "PUT";
      if (pr) {
        url = collection(type);
        Object.assign(data, {
          id: old?.raw.id,
          sourceBranch: old ? undefined : { id: head },
          targetBranch: { id: target },
          sourceProject: { id: repo.id },
          targetProject: { id: repo.id },
          removeSourceBranch: false,
        });
      } else {
        if (old) url += "/edit";
        Object.assign(data, {
          status: { id: state.toUpperCase() },
          assignedUsers: old?.raw.assignedUsers ?? [],
          labels: old?.raw.labels ?? [],
        });
      }
    } else if (bb) {
      if (old) method = "PUT";
      if (!pr) throw Error("Bitbucket Cloud issues are retired");
      data = {
        title,
        description: body,
        source: { branch: { name: head } },
        destination: { branch: { name: target } },
      };
    } else {
      if (pr) {
        data.base = target;
        if (!old) data.head = gitee ? owner + ":" + head : head;
      } else if (gitee) {
        url =
          "/repos/" +
          enc(owner) +
          "/issues" +
          (old ? "/" + enc(old.number) : "");
        data.repo = base.split("/").pop();
      }
      if (old) data.state = state;
    }
    const raw = await call(url, method, data);
    let item = normalize(raw, type);
    if (!old && item.state !== state) return save(next, item);
    if (pr && (gf || bb) && old && old.state !== state) {
      const action = bb ? "decline" : "close";
      if (state !== "closed") throw Error("Cannot reopen this pull request");
      await call(path(item) + "/" + action, "POST");
      item = normalize(await call(path(item)), type);
    }
    return item;
  }
  async function comment(parent, body, old) {
    if (gf && parent.type === "pull" && old)
      throw Error("GitFlic cannot edit a merge request discussion");
    let url = discussion(parent),
      method = "POST";
    if (old) {
      method = gl || gf || bb ? "PUT" : "PATCH";
      if (!gl && !gf && !bb)
        url =
          collection(gitee || dialect === "gitcode" ? parent.type : "issue") +
          "/comments";
      url += "/" + enc(old.number) + (gf ? "/edit" : "");
    } else if (gf) url += "/create";
    const data = gf
      ? parent.type === "issue"
        ? { note: body }
        : { message: body }
      : bb
        ? { content: { raw: body } }
        : { body };
    const result = await call(url, method, data);
    return result?.rootNote ?? result;
  }
  async function remove(item) {
    if (item.type === "pull") {
      if (gl) return call(path(item), "DELETE");
      if (item.state === "open") await save({ ...item, state: "closed" }, item);
      return;
    }
    if (gh) {
      if (!item.raw.node_id) throw Error("Missing GitHub issue node ID");
      const result = await call(graphql ?? "/graphql", "POST", {
        query:
          "mutation Delete($id: ID!) { deleteIssue(input: {issueId: $id}) { clientMutationId } }",
        variables: { id: item.raw.node_id },
      });
      if (!result.data?.deleteIssue || result.errors)
        throw Error("GitHub refused issue deletion");
    } else if (gl || gf || forge)
      await call(path(item) + (gf ? "/delete" : ""), "DELETE");
    else await save({ ...item, state: "closed" }, item);
  }
  return {
    catalog:
      copyCatalog !== false &&
      (gh || gl || forge) &&
      catalog({ call, list }, base, dialect),
    items,
    read,
    comments,
    save,
    comment,
    remove,
    removeComment: (parent, note) => {
      if (gf)
        return call(
          discussion(parent) +
            (parent.type === "issue"
              ? "/" + enc(note.number) + "/delete"
              : "/delete/" + enc(note.number)),
          "DELETE",
        );
      const prefix =
        gl || bb
          ? discussion(parent)
          : collection(gitee || dialect === "gitcode" ? parent.type : "issue") +
            "/comments";
      return call(prefix + "/" + enc(note.number), "DELETE");
    },
    issueEnabled,
    pullsEnabled,
    get: async (item) => normalize(await call(path(item)), item.type),
    me: async () => id(await call(gf ? "/user/me" : "/user")),
    commentReactions: async (parent, note) =>
      gl
        ? list(discussion(parent) + "/" + enc(note.number) + "/award_emoji")
        : gh || forge
          ? list(
              collection("issue") +
                "/comments/" +
                enc(note.number) +
                "/reactions",
            )
          : [],
    reactions: async (item) =>
      gl
        ? list(path(item) + "/award_emoji")
        : forge || gh
          ? list(collection("issue") + "/" + enc(item.number) + "/reactions")
          : [],
    reviews: async (item) => {
      if (gl) return (await call(path(item) + "/approvals")).approved_by;
      if (gh || forge || dialect === "gitcode")
        return list(path(item) + "/reviews");
      return item.raw.participants ?? [];
    },
  };
}
