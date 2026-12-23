// Run explicitly with FORGEJO=/path/to/forgejo node experiments/verify-forgejo.js.
// A disposable SQLite instance listens only on loopback. No external account.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { sync } from "../index.js";

test(
  "Forgejo to Forgejo over HTTP with a private issue, native PR, replay and duplicate repair",
  { timeout: 90000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "local-forge-"));
    const forge = process.env.FORGEJO || "forgejo";
    const socket = createServer();
    socket.listen(0, "127.0.0.1");
    await once(socket, "listening");
    const { port } = socket.address();
    await new Promise((resolve) => socket.close(resolve));
    const web = "http://127.0.0.1:" + port;
    const ini = join(root, "app.ini");
    writeFileSync(
      ini,
      `RUN_USER = ${userInfo().username}
RUN_MODE = prod
[database]
DB_TYPE = sqlite3
PATH = ${root}/test.db
[security]
INSTALL_LOCK = true
[server]
HTTP_ADDR = 127.0.0.1
HTTP_PORT = ${port}
ROOT_URL = ${web}/
DISABLE_SSH = true
[service]
DISABLE_REGISTRATION = true
[actions]
ENABLED = false
[log]
LEVEL = Error
`,
    );
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      USER: userInfo().username,
      GOMEMLIMIT: "128MiB",
      GOMAXPROCS: "1",
    };
    const opts = { cwd: root, env, encoding: "utf8" };
    const flags = ["--work-path", root, "--config", ini];
    const admin = (...args) =>
      execFileSync(forge, [...flags, ...args], opts).trim();
    let server;
    t.after(async () => {
      if (server?.exitCode === null && server.signalCode === null) {
        const ended = once(server, "exit");
        server.kill();
        await ended;
      }
      rmSync(root, { recursive: true, force: true });
    });
    admin("migrate");
    const owner = "tester";
    admin(
      "admin",
      "user",
      "create",
      "--username",
      owner,
      "--random-password",
      "--must-change-password=false",
      "--email",
      "tester@example.org",
      "--admin",
    );
    const token = admin(
      "admin",
      "user",
      "generate-access-token",
      "--username",
      owner,
      "--raw",
    );
    server = spawn(forge, [...flags, "web"], {
      ...opts,
      stdio: ["ignore", "ignore", "inherit"],
    });
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null)
        throw Error("Forgejo exited before startup");
      try {
        if ((await fetch(web + "/api/v1/version")).ok) break;
      } catch {
        /* starting */
      }
      await sleep(100);
    }
    async function api(path, body, method = body ? "POST" : "GET") {
      const response = await fetch(web + "/api/v1" + path, {
        method,
        headers: {
          Authorization: "token " + token,
          "Content-Type": "application/json",
        },
        body: body && JSON.stringify(body),
      });
      if (!response.ok)
        throw Error(
          method +
            " " +
            path +
            " HTTP " +
            response.status +
            " " +
            (await response.text()).slice(0, 200),
        );
      return response.json();
    }
    await api("/user/repos", { name: "source", private: true });
    Object.assign(process.env, {
      HOME: root,
      GIT_CONFIG_GLOBAL: join(root, ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      LOCAL_FORGE_TOKEN: token,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http." + web + "/.extraHeader",
      GIT_CONFIG_VALUE_0:
        "Authorization: Basic " +
        Buffer.from(owner + ":" + token).toString("base64"),
    });
    const git = (...args) =>
      execFileSync(
        "git",
        ["-c", "user.name=A", "-c", "user.email=a@example.org", ...args],
        { cwd: root, encoding: "utf8" },
      );
    git("init", "-q", "-b", "main", "work");
    git("-C", "work", "commit", "-qm", "first", "--allow-empty");
    git("-C", "work", "switch", "-qc", "topic");
    writeFileSync(join(root, "work", "change"), "hello");
    git("-C", "work", "add", "change");
    git("-C", "work", "commit", "-qm", "topic");
    git(
      "-C",
      "work",
      "push",
      "-q",
      web + "/tester/source.git",
      "main",
      "topic",
    );
    const src = "/repos/tester/source",
      dst = "/repos/tester/backup";
    const label = await api(src + "/labels", {
      name: "triage",
      color: "#123456",
    });
    const milestone = await api(src + "/milestones", {
      title: "First release",
    });
    const issue = await api(src + "/issues", {
      title: "Issue",
      body: "body",
      labels: [label.id],
      milestone: milestone.id,
    });
    const note = await api(src + "/issues/" + issue.number + "/comments", {
      body: "message",
    });
    for (let i = 0; i < 30 && (await api(src)).empty; i++) await sleep(250);
    assert.equal((await api(src)).empty, false);
    const pr = await api(src + "/pulls", {
      title: "Request",
      body: "text",
      labels: [label.id],
      milestone: milestone.id,
      head: "topic",
      base: "main",
    });
    await api(src + "/issues/" + pr.number + "/comments", {
      body: "discussion",
    });
    const base = {
      provider: "forgejo",
      web,
      owner,
      kind: "user",
      tokenEnv: "LOCAL_FORGE_TOKEN",
    };
    const config = {
      source: { ...base, repo: "source" },
      target: { ...base, repo: "backup" },
      directory: join(root, "mirror"),
      autoFix: true,
    };
    await sync(config);
    await sync(config);
    const items = await api(dst + "/issues?type=issues&state=all");
    assert.equal(items.length, 1);
    const pulls = await api(dst + "/pulls");
    assert.equal(pulls.length, 1);
    assert.equal((await api(dst + "/labels")).length, 1);
    assert.equal((await api(dst + "/milestones")).length, 1);
    for (const item of [items[0], pulls[0]]) {
      assert.deepEqual(
        item.labels.map((row) => row.name),
        ["triage"],
      );
      assert.equal(item.milestone.title, "First release");
      assert.equal(
        (await api(dst + "/issues/" + item.number + "/comments")).length,
        1,
      );
    }
    const duplicate = { title: items[0].title, body: items[0].body };
    await api(dst + "/issues", duplicate);
    const retained = await api(dst + "/issues", duplicate);
    await api(dst + "/issues/" + retained.number + "/comments", {
      body: "local reply",
    });
    await sync(config);
    assert.deepEqual(
      (await api(dst + "/issues?type=issues&state=all"))
        .map((i) => i.number)
        .sort(),
      [items[0].number, retained.number].sort(),
    );
    await api(
      src + "/issues/" + issue.number,
      { title: "Changed", state: "closed" },
      "PATCH",
    );
    await api(
      src + "/issues/comments/" + note.id,
      { body: "new message" },
      "PATCH",
    );
    await sync(config);
    const messages = await api(
      dst + "/issues/" + items[0].number + "/comments",
    );
    assert.equal(messages.length, 1);
    assert.match(messages[0].body, /new message/);
    const edited = await api(dst + "/issues/" + items[0].number);
    assert.equal(edited.title, "Changed");
    assert.equal(edited.state, "closed");
  },
);
