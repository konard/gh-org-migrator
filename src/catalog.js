// Labels and milestones have different numeric IDs on every host. Resolve
// names once per project and keep existing destination definitions intact.
const labelName = (row) =>
  typeof row === "string" ? row : (row?.name ?? row?.title);
const labelsOf = (row) => (Array.isArray(row?.labels) ? row.labels : []);
const milestoneOf = (row) => row?.milestone?.title;

function catalogRows(extra, records, type) {
  const names = new Map();
  const add = (row) => {
    const name = type === "labels" ? labelName(row) : row?.title;
    if (name && !names.has(name)) names.set(name, row);
  };
  if (Array.isArray(extra?.[type])) extra[type].forEach(add);
  for (const { raw } of records) {
    if (type === "labels") labelsOf(raw).forEach(add);
    else add(raw?.milestone);
  }
  return names;
}

export function catalog({ call, list }, base, dialect) {
  const gl = dialect === "gitlab",
    gh = dialect === "github";
  function definition(type, name, row) {
    if (type === "labels") {
      const color = row.color?.replace(/^#/, "");
      const hex = /^[a-f0-9]{6}$/i.test(color) ? color : "ededed";
      return {
        name,
        color: gh ? hex : "#" + hex,
        description: gh
          ? [...(row.description ?? "")].slice(0, 100).join("")
          : (row.description ?? ""),
      };
    }
    const due = row.due_on ?? row.due_date ?? row.dueDate;
    const data = { title: name, description: row.description ?? "" };
    if (due) {
      if (gl) data.due_date = due.slice(0, 10);
      else data.due_on = due.length === 10 ? due + "T00:00:00Z" : due;
    }
    if (!gl)
      data.state =
        String(row.state).toLowerCase() === "closed" ? "closed" : "open";
    return data;
  }
  return async ({ records, extra, dryRun, actions }) => {
    const key = (name) => (gh ? name.toLowerCase() : name);
    async function resolve(type) {
      const expected = catalogRows(extra, records, type);
      const resolved = new Map();
      if (!expected.size) return resolved;
      const path = base + "/" + type;
      const rows = await list(
        path,
        type === "milestones" && !gl ? { state: "all" } : {},
      );
      const existing = new Map(
        rows.map((row) => [key(type === "labels" ? row.name : row.title), row]),
      );
      for (const [name, row] of expected) {
        let local = existing.get(key(name));
        if (!local) {
          actions.push("create " + type.slice(0, -1) + " " + name);
          if (dryRun) continue;
          local = await call(path, "POST", definition(type, name, row));
          if (
            gl &&
            type === "milestones" &&
            String(row.state).toLowerCase() === "closed"
          )
            await call(path + "/" + encodeURIComponent(local.id), "PUT", {
              state_event: "close",
            });
          existing.set(key(name), local);
        }
        const value =
          type === "labels"
            ? dialect === "forgejo"
              ? local.id
              : local.name
            : gh
              ? local.number
              : local.id;
        if (!value) throw Error("Missing destination identifier for " + type);
        resolved.set(name, value);
      }
      return resolved;
    }
    const labels = await resolve("labels");
    const milestones = await resolve("milestones");
    return async (source, item, previous = {}) => {
      const names = [
        ...new Set(labelsOf(source.raw).map(labelName).filter(Boolean)),
      ];
      const title = milestoneOf(source.raw);
      if (!names.length && !title) return;
      // Use additive APIs. A locally removed label or milestone should stay
      // removed on replay, and local replacements take precedence.
      const current = new Set(
        labelsOf(item.raw).map(labelName).filter(Boolean).map(key),
      );
      const add = names.filter(
        (name) => !current.has(key(name)) && !previous.labels?.includes(name),
      );
      const assign = title && !milestoneOf(item.raw) && !previous.milestone;
      if (add.length)
        actions.push("add labels to " + item.type + " #" + item.number);
      if (assign)
        actions.push("set milestone on " + item.type + " #" + item.number);
      if (dryRun) return;
      const ids = add.map((name) => labels.get(name));
      const milestone = assign ? milestones.get(title) : undefined;
      const id = encodeURIComponent(item.number);
      const issue = base + "/issues/" + id;
      if (gl) {
        const path =
          item.type === "pull" ? base + "/merge_requests/" + id : issue;
        if (ids.some((name) => name.includes(",")))
          throw Error("GitLab cannot represent a comma in a label name");
        if (ids.length || milestone)
          await call(path, "PUT", {
            add_labels: ids.length ? ids.join(",") : undefined,
            milestone_id: milestone,
          });
      } else {
        if (ids.length) await call(issue + "/labels", "POST", { labels: ids });
        if (milestone) await call(issue, "PATCH", { milestone });
      }
      return { labels: names, milestone: title };
    };
  };
}
