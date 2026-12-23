// Azure Repos scopes work items to a project, not a repository. Only follow
// explicit links from a pull request so a backup cannot sweep unrelated boards.
const enc = encodeURIComponent;
const branch = (ref) => ref.replace(/^refs\/heads\//, "");
function normalize(raw) {
  return {
    type: "pull",
    number: raw.pullRequestId,
    title: raw.title,
    body: raw.description ?? "",
    state: raw.status === "active" ? "open" : "closed",
    author: raw.createdBy?.displayName,
    url: raw._links?.web?.href,
    head: branch(raw.sourceRefName),
    base: branch(raw.targetRefName),
    fork: !!raw.forkSource,
    raw: { ...raw, author: raw.createdBy },
  };
}

export function azure(config, http, validPart) {
  const { owner, web, api } = config;
  const [org, project, extra] = owner.split("/");
  if (!project || extra !== undefined)
    throw Error("Set Azure owner to organization/project");
  const prefix = "/" + enc(org) + "/" + enc(project) + "/_apis";
  const repos = prefix + "/git/repositories";
  const path = (name) => repos + "/" + enc(validPart(name));
  const call = (route, method, data) =>
    http.call(
      route + (route.includes("?") ? "&" : "?") + "api-version=7.1",
      method,
      data,
    );
  const repo = (row) => ({
    ...row,
    private: row.project?.visibility !== "public",
    default_branch: row.defaultBranch && branch(row.defaultBranch),
  });

  function tracker(name) {
    const pulls = path(name) + "/pullrequests";
    const pr = (item) => pulls + "/" + enc(item.number);
    const get = async (item) => normalize(await call(pr(item)));
    async function items() {
      const rows = [];
      const seen = new Set();
      for (;;) {
        const { value } = await call(
          pulls + "?searchCriteria.status=all&$top=50&$skip=" + rows.length,
        );
        for (const { pullRequestId: number } of value) {
          if (!number || seen.has(number))
            throw Error("Invalid Azure PR pagination");
          seen.add(number);
          // The list API truncates descriptions at 400 characters, including markers.
          rows.push(await get({ number }));
        }
        if (value.length < 50) return rows;
      }
    }
    const threads = (item) => pr(item) + "/threads";
    async function comments(item) {
      const { value } = await call(threads(item));
      item.threads = value;
      return value.flatMap((thread) =>
        thread.comments
          .filter((row) => !row.isDeleted)
          .map((raw) => ({
            type: "comment",
            number: thread.id + "/" + raw.id,
            body: raw.content ?? "",
            author: raw.author?.displayName,
            raw,
          })),
      );
    }
    async function workItem(number) {
      const base = prefix + "/wit/workItems/" + enc(number);
      const raw = await call(base);
      const fields = raw.fields;
      const comments = [];
      const tokens = new Set();
      let token;
      do {
        const page = await http.call(
          base +
            "/comments?api-version=7.1-preview.4" +
            (token ? "&continuationToken=" + enc(token) : ""),
        );
        for (const row of page.comments)
          comments.push({
            type: "comment",
            number: row.id,
            body: row.text,
            author: row.createdBy?.displayName,
            raw: row,
          });
        token = page.continuationToken;
        if (tokens.has(token)) throw Error("Repeated Azure work item cursor");
        tokens.add(token);
      } while (token);
      return {
        type: "issue",
        number,
        title: fields["System.Title"],
        body: fields["System.Description"] ?? "",
        state: ["Closed", "Done", "Removed", "Resolved"].includes(
          fields["System.State"],
        )
          ? "closed"
          : "open",
        author: fields["System.CreatedBy"]?.displayName,
        url: raw._links?.html?.href,
        raw,
        comments,
      };
    }
    async function read() {
      const records = await items();
      const links = new Set();
      for (const row of records) {
        row.comments = await comments(row);
        if (config.extras?.includes("workitems") ?? true) {
          row.workItems = (await call(pr(row) + "/workitems")).value;
          for (const link of row.workItems) links.add(link.id);
        }
      }
      for (const number of links) records.push(await workItem(number));
      return { records, extra: {} };
    }
    async function save(next, old) {
      const body = { title: next.title, description: next.body };
      if (!old || old.base !== next.base)
        body.targetRefName = "refs/heads/" + next.base;
      if (old) body.status = next.state === "closed" ? "abandoned" : "active";
      else body.sourceRefName = "refs/heads/" + next.head;
      return normalize(
        await call(old ? pr(old) : pulls, old ? "PATCH" : "POST", body),
      );
    }
    async function comment(parent, content, old) {
      if (old) {
        const [thread, id] = String(old.number).split("/");
        await call(
          threads(parent) + "/" + enc(thread) + "/comments/" + enc(id),
          "PATCH",
          { content },
        );
        return { id: old.number };
      }
      const result = await call(threads(parent), "POST", {
        comments: [{ content, commentType: "text", parentCommentId: 0 }],
        status: "active",
      });
      return { id: result.id + "/" + result.comments[0].id };
    }
    return {
      items,
      read,
      comments,
      save,
      comment,
      get,
      issueEnabled: false,
      pullsEnabled: true,
      me: async () =>
        (await http.call("/" + enc(org) + "/_apis/connectionData"))
          .authenticatedUser.id,
      // Azure doesn't expose a reliable last-edited timestamp on PRs.
      // Decline automatic deletion if independent activity can't be ruled out.
      reactions: async () => [],
      reviews: async (item) => item.raw.reviewers,
      remove: async () => {
        throw Error("Azure Repos cannot delete pull requests");
      },
    };
  }
  return {
    dialect: "azure",
    gitOnly: false,
    normalize: validPart,
    apiKey: (name) => api + path(name),
    url: (name) =>
      config.git
        ?.replaceAll("{owner}", () => owner)
        .replaceAll("{repo}", () => name) ??
      web + "/" + owner + "/_git/" + name,
    async discover() {
      if (config.repo) return [config.repo];
      if (config.repositories) return config.repositories.map(validPart);
      return (await call(repos)).value.map((r) => validPart(r.name));
    },
    async lookup(name) {
      try {
        return repo(await call(path(name)));
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },
    async create(name, source) {
      const info = await call(
        "/" + enc(org) + "/_apis/projects/" + enc(project),
      );
      if (source.private && info.visibility === "public")
        throw Error("Refusing private to public sync");
      return repo(
        await call(repos, "POST", { name, project: { id: info.id } }),
      );
    },
    setDefaultBranch: (name, branch) =>
      call(path(name), "PATCH", { defaultBranch: "refs/heads/" + branch }),
    tracker: (name) => config.metadata !== false && tracker(name),
  };
}
