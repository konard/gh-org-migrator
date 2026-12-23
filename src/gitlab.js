// Some GitLab installations require authentication for REST collections,
// even when the GraphQL API publishes them for anonymous readers.
export function publicReader(call, endpoint, project) {
  async function connection(field, selection, parent = []) {
    const seen = new Set();
    const rows = [];
    let after = null;
    do {
      const url = new URL(endpoint);
      const query = `query {
        project(fullPath: ${JSON.stringify(project)}) {
          ${parent.map((key) => key + " {").join(" ")}
          ${field}(first: 50, after: ${JSON.stringify(after)}) {
            nodes { ${selection} }
            pageInfo { endCursor hasNextPage }
          }
          ${"}".repeat(parent.length)}
        }
      }`;
      url.searchParams.set("query", query);
      const result = await call(url);
      let scope = result?.data?.project;
      for (const key of parent) scope = scope?.[key.split("(")[0]];
      const page = scope?.[field];
      if (
        result?.errors?.length ||
        !Array.isArray(page?.nodes) ||
        typeof page.pageInfo?.hasNextPage !== "boolean"
      )
        throw Error("Incomplete GitLab public " + field);
      rows.push(...page.nodes);
      if (!page.pageInfo.hasNextPage) break;
      after = page.pageInfo.endCursor;
      if (!after || seen.has(after))
        throw Error("Invalid GitLab " + field + " cursor");
      seen.add(after);
    } while (after);
    return rows;
  }
  return {
    async notes(item) {
      const field = item.type === "issue" ? "issue" : "mergeRequest";
      const nodes = await connection(
        "notes",
        `
        id body createdAt updatedAt system internal url resolved resolvable
        author { id username name webUrl }
        discussion { id }
        position { newPath newLine oldPath oldLine }
      `,
        [field + "(iid: " + JSON.stringify(String(item.number)) + ")"],
      );
      return nodes.map((raw) => {
        // Keep the GraphQL record for restoration, but key the mirror by the
        // REST note ID so introducing a token later won't duplicate comments.
        const number = raw?.id?.match(/^gid:\/\/gitlab\/\w*Note\/(\d+)$/)?.[1];
        if (!number || typeof raw.body !== "string")
          throw Error("Invalid GitLab public notes");
        return {
          type: "comment",
          number,
          raw,
          body: raw.body,
          author: raw.author?.username,
        };
      });
    },
    labels: () => connection("labels", "id title color description textColor"),
    milestones: () =>
      connection(
        "milestones",
        "id iid title description dueDate state startDate createdAt updatedAt",
      ),
    async releases() {
      const releases = await connection(
        "releases",
        "id name tagName description createdAt releasedAt author { username } assets { count }",
      );
      for (const row of releases) {
        const scope = [
          "release(tagName: " + JSON.stringify(row.tagName) + ")",
          "assets",
        ];
        row.assets.links = await connection(
          "links",
          "id name url directAssetUrl linkType",
          scope,
        );
        row.assets.sources = await connection("sources", "format url", scope);
      }
      return releases;
    },
  };
}
