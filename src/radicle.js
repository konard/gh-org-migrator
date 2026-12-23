// radicle-httpd v1 exposes collaborative objects (COBs) as read-only JSON.
// Keep complete revision and review histories in the archive.
function name(repo) {
  return repo.payloads["xyz.radicle.project"].data.name;
}
function item(raw, type) {
  const revision = raw.revisions?.at(-1);
  const thread =
    raw.discussion?.slice(1) ?? raw.revisions.flatMap((r) => r.discussions);
  return {
    raw,
    type,
    number: raw.id,
    title: raw.title,
    body: raw.discussion?.[0]?.body ?? revision?.description ?? "",
    author: raw.author.alias ?? raw.author.id,
    state: ["open", "draft"].includes(raw.state.status) ? "open" : "closed",
    head: revision?.oid,
    base: revision?.base,
    fork: type === "pull",
    comments: thread.map((note) => ({
      raw: note,
      type: "comment",
      number: note.id,
      body: note.body,
      author: note.author.alias ?? note.author.id,
    })),
  };
}

export function radicle(config, http, validPart) {
  const ids = new Map();
  const rid = (name) => ids.get(name) ?? config.rid;
  const path = (name) => {
    const id = rid(name);
    if (!/^rad:z[\da-zA-Z]+$/.test(id))
      throw Error("Set radicle rid to rad:z…");
    return "/repos/" + id;
  };
  return {
    dialect: "radicle",
    gitOnly: false,
    normalize: validPart,
    async discover() {
      if (config.repo) return [validPart(config.repo)];
      if (!/^did:key:z[\da-zA-Z]+$/.test(config.owner))
        throw Error("Expected a Radicle delegate DID");
      const repos = await http.list("/delegates/" + config.owner + "/repos", {
        show: "all",
      });
      return repos.map((repo) => {
        const project = validPart(name(repo));
        if (ids.has(project))
          throw Error("Duplicate Radicle project name. Select by rid.");
        ids.set(project, repo.rid);
        return project;
      });
    },
    url(name) {
      path(name);
      return (
        config.git?.replaceAll("{rid}", rid(name)) ??
        config.web.replace(/\/$/, "") + "/" + rid(name) + ".git"
      );
    },
    async lookup(name) {
      const row = await http.call(path(name));
      return {
        ...row,
        ...row.payloads["xyz.radicle.project"].data,
        private: row.visibility.type !== "public",
      };
    },
    tracker(name) {
      return (
        config.metadata !== false && {
          async read() {
            const issues = await http.list(path(name) + "/issues", {
              status: "all",
            });
            const patches = await http.list(path(name) + "/patches", {
              status: "all",
            });
            return {
              records: [
                ...issues.map((r) => item(r, "issue")),
                ...patches.map((r) => item(r, "pull")),
              ],
              extra: {},
            };
          },
        }
      );
    },
  };
}
