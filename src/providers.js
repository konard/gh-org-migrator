import { gitFlicifyRepositoryName } from "../lib.js";
import { client } from "./http.js";
import { azure } from "./azure.js";
import { radicle } from "./radicle.js";
import { collect, sourcecraft } from "./sourcecraft.js";
import { tracker } from "./tracker.js";

// A profile selects transport defaults. Self-hosted installations can override
// the web and API roots independently, including installations below a prefix.
const profiles = {
  github: ["github", "github.com", "https://api.github.com"],
  gitlab: ["gitlab", "gitlab.com", "/api/v4"],
  forgejo: ["forgejo", null, "/api/v1"],
  gitea: ["forgejo", null, "/api/v1"],
  codeberg: ["forgejo", "codeberg.org", "/api/v1"],
  gitee: ["gitee", "gitee.com", "/api/v5"],
  gitverse: ["gitverse", "gitverse.ru", "https://api.gitverse.ru"],
  gitflic: ["gitflic", "gitflic.ru", "https://api.gitflic.ru"],
  bitbucket: ["bitbucket", "bitbucket.org", "https://api.bitbucket.org/2.0"],
  framagit: ["gitlab", "framagit.org", "/api/v4"],
  "gitlab-cn": ["gitlab", "jihulab.com", "/api/v4"],
  gitcode: ["gitcode", "gitcode.com", "https://api.gitcode.com/api/v5"],
  coding: ["git", null],
  atomgit: ["gitcode", "atomgit.com", "https://api.gitcode.com/api/v5"],
  sourcecraft: [
    "sourcecraft",
    "git.sourcecraft.dev",
    "https://api.sourcecraft.tech",
  ],
  sourcehut: ["git", "git.sr.ht"],
  sourceforge: ["git", "git.code.sf.net"],
  crada: ["git", null],
  radicle: ["git", null],
  "radicle-http": ["radicle", null, "/api/v1"],
  "azure-devops": ["azure", "dev.azure.com", "https://dev.azure.com"],
  "aws-codecommit": ["git", null],
  "gitlab-jihu": ["gitlab", "jihulab.com", "/api/v4"],
  gitlink: ["git", "www.gitlink.org.cn"],
  moshub: ["gitlab", "hub.mos.ru", "/api/v4"],
  gogs: ["forgejo", null, "/api/v1"],
  "gitlab-self-managed": ["gitlab", null, "/api/v4"],
  "git-ssb": ["git", null],
  "git-bug": ["git", null],
  git: ["git", null],
};
export const providers = Object.keys(profiles);
const enc = encodeURIComponent;

export function validPart(name) {
  if (
    typeof name !== "string" ||
    !name ||
    /[\s\\/:?#\0]/.test(name) ||
    /^\.{1,2}$/.test(name)
  ) {
    throw Error("Invalid owner or repository name");
  }
  return name;
}

export function endpoint(config, transport) {
  if (!Object.hasOwn(profiles, config.provider))
    throw Error(`Unknown provider ${config.provider}`);
  const [family, host, suffix] = profiles[config.provider];
  const dialect = config.dialect ?? family;
  if (!Object.values(profiles).some(([d]) => d === dialect))
    throw Error("Unsupported API dialect");
  if (config.repo !== undefined) validPart(config.repo);
  if (config.repo && config.repositories)
    throw Error("Use either repo or repositories");
  const owner = config.owner;
  if (dialect !== "radicle")
    for (const part of owner.split("/")) validPart(part);
  const user = config.kind === "user";
  if (!user && config.kind !== "org") throw Error("kind must be user or org");
  const web = config.web?.replace(/\/$/, "") ?? (host && "https://" + host);
  const gitOnly = dialect === "git";
  const gl = dialect === "gitlab",
    gf = dialect === "gitflic",
    bb = dialect === "bitbucket";
  const api =
    config.api ??
    (dialect === family &&
      suffix &&
      (suffix.startsWith("/") ? web && web + suffix : !config.web && suffix));
  if (!gitOnly && !api) throw Error("Set api for custom hosts");
  const http = !gitOnly && client({ ...config, api, dialect }, transport);
  if (dialect === "azure")
    return azure({ ...config, web, api }, http, validPart);
  if (dialect === "radicle") return radicle(config, http, validPart);
  const key = enc(owner);
  function path(name) {
    validPart(name);
    if (gl) return "/projects/" + enc(owner + "/" + name);
    return (
      (gf ? "/project/" : bb ? "/repositories/" : "/repos/") +
      key +
      "/" +
      enc(name)
    );
  }
  async function discover() {
    if (config.repo) return [validPart(config.repo)];
    if (config.repositories) return config.repositories.map(validPart);
    if (gitOnly) throw Error("Provide repositories for a Git-only host");
    const { list, call } = http;
    let rows;
    if (dialect === "sourcecraft") {
      rows = await collect(
        call,
        user ? "/me/repos" : "/orgs/" + key + "/repos",
        "repositories",
      );
      return rows
        .filter((r) => r.organization.slug === owner)
        .map((r) => validPart(r.slug));
    }
    if (gl) {
      const id = user
        ? (await list("/users", { username: owner })).find(
            (u) => u.username === owner,
          )?.id
        : key;
      if (!id) throw Error("GitLab user not found");
      rows = await list(`/${user ? "users" : "groups"}/${id}/projects`, {
        with_shared: false,
      });
      return rows
        .filter((r) => r.namespace.full_path === owner)
        .map((r) => validPart(r.path));
    }
    if (bb)
      return (await list("/repositories/" + key)).map((r) => validPart(r.slug));
    if (gf) {
      rows = config.mine
        ? await list("/project/my")
        : user
          ? await list("/user/" + key + "/projects")
          : await list("/project", { q: owner });
      return rows
        .filter(
          (r) =>
            (r.ownerAlias ?? r.owner?.alias ?? r.owner?.username) === owner,
        )
        .map((r) => validPart(r.alias));
    }
    let url = user ? "/users/" + key + "/repos" : "/orgs/" + key + "/repos";
    if (
      user &&
      config.tokenEnv &&
      (await call("/user")).login.toLowerCase() === owner.toLowerCase()
    )
      url = "/user/repos";
    rows = await list(
      url,
      url === "/user/repos" && dialect === "github"
        ? { affiliation: "owner" }
        : {},
    );
    return rows
      .filter(
        (r) =>
          (
            r.full_name?.split("/")[0] ??
            r.owner.login ??
            r.owner.username
          ).toLowerCase() === owner.toLowerCase(),
      )
      .map((r) => validPart(r.path ?? r.name));
  }
  async function lookup(name) {
    if (gitOnly) return { name, private: true };
    try {
      return await http.call(path(name));
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }
  async function create(name, source) {
    const { call } = http;
    const restricted = isPrivate(source);
    const description = source.description ?? "";
    if (dialect === "sourcecraft")
      return call("/orgs/" + key + "/repos", "POST", {
        name,
        slug: name,
        description,
        visibility: restricted ? "private" : "public",
      });
    if (gl) {
      const namespace = await call("/namespaces/" + key);
      if (namespace.full_path !== owner || !namespace.id)
        throw Error("Wrong GitLab namespace");
      return call("/projects", "POST", {
        name,
        path: name,
        description,
        namespace_id: namespace.id,
        visibility: restricted ? "private" : "public",
      });
    }
    if (gf)
      return call("/project", "POST", {
        ownerAlias: owner,
        ownerAliasType: user ? "USER" : "COMPANY",
        alias: name,
        title: name,
        description,
        isPrivate: restricted,
      });
    if (bb)
      return call(path(name), "POST", {
        scm: "git",
        name,
        description,
        is_private: restricted,
      });
    if (
      user &&
      (await call("/user")).login.toLowerCase() !== owner.toLowerCase()
    )
      throw Error("Can only create repositories for the authenticated user");
    return call(user ? "/user/repos" : "/orgs/" + key + "/repos", "POST", {
      name,
      description,
      private: restricted,
      auto_init: false,
    });
  }
  function url(name) {
    validPart(name);
    if (config.git)
      return config.git
        .replaceAll("{owner}", () => owner)
        .replaceAll("{repo}", () => name);
    if (!web) throw Error("Provide git URL or template");
    if (config.provider === "azure-devops")
      return web + "/" + owner + "/_git/" + name;
    if (config.provider === "sourceforge")
      return web + "/p/" + owner + "/" + name;
    if (config.provider === "sourcehut") return web + "/" + owner + "/" + name;
    return `${web}/${gf ? "project/" : ""}${owner}/${name}.git`;
  }
  return {
    owner,
    apiKey: gitOnly ? null : (name) => api.replace(/\/$/, "") + path(name),
    async setDefaultBranch(name, branch) {
      if (gitOnly || gf) return;
      await http.call(
        path(name),
        gl || bb ? "PUT" : "PATCH",
        bb ? { mainbranch: { name: branch } } : { default_branch: branch },
      );
    },
    discover,
    lookup,
    create,
    url,
    gitOnly,
    dialect,
    normalize: gf ? gitFlicifyRepositoryName : validPart,
    tracker: (name, repo) =>
      !gitOnly &&
      config.metadata !== false &&
      (dialect === "sourcecraft"
        ? sourcecraft(http, path(name), config.extras)
        : tracker({
            http,
            dialect,
            repo,
            base: path(name),
            owner,
            name,
            extras: config.extras,
            graphql: config.graphql,
            copyCatalog: config.catalog,
            publicGitlab:
              gl &&
              !config.tokenEnv &&
              repo.visibility === "public" &&
              /\/api\/v4\/?$/.test(api) &&
              api.replace(/\/v4\/?$/, "/graphql"),
          })),
  };
}

export function isPrivate(repo) {
  return (
    repo.private ??
    repo.is_private ??
    repo.isPrivate ??
    repo.visibility !== "public"
  );
}
