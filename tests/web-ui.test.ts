import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { request, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JSONWebKeySet, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildGraph, noteView } from "../src/core/graph.js";
import { initVault } from "../src/core/scaffold.js";
import { Vault } from "../src/core/vault.js";
import { createRemoteMcpApp, type RemoteMcpOptions } from "../src/mcp/http-server.js";
import { createLocalUiApp } from "../src/mcp/web-ui.js";

let dir: string;
let vault: Vault;
let server: Server | undefined;

function write(rel: string, text: string): void {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-web-ui-"));
  initVault(dir, { name: "UI Test" });
  write(
    "projects/Alpha.md",
    "---\nstatus: active\narea: work\nowner: Sam\n---\n# Alpha\n\nSee [[Beta]] and [[Beta]] again, [[Alpha]], and [[Ghost]].\n",
  );
  write("notes/Beta.md", "# Beta\n\nBack to [[Alpha]].\n");
  write("archive/notes/Old.md", "# Old\n\n[[Alpha]]\n");
  write("Root note.md", "No links.\n");
  vault = new Vault(dir);
});

afterEach(async () => {
  if (server) {
    server.close();
    await once(server, "close");
    server = undefined;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("buildGraph", () => {
  it("lists every note once and each resolved link once per direction", () => {
    const graph = buildGraph(vault);
    const ids = graph.nodes.map((n) => n.id);
    expect(ids).toEqual(
      expect.arrayContaining(["projects/Alpha.md", "notes/Beta.md", "archive/notes/Old.md"]),
    );
    expect(new Set(ids).size).toBe(ids.length);
    const alphaLinks = graph.links.filter((l) => l.source === "projects/Alpha.md");
    // Two links to Beta collapse into one; the self link and the broken one are left out.
    expect(alphaLinks).toEqual([{ source: "projects/Alpha.md", target: "notes/Beta.md" }]);
    expect(graph.links).toContainEqual({ source: "notes/Beta.md", target: "projects/Alpha.md" });
  });

  it("flags archived notes, counts broken links, and keeps root notes at folder ''", () => {
    const graph = buildGraph(vault);
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    expect(byId.get("archive/notes/Old.md")?.archived).toBe(true);
    expect(byId.get("projects/Alpha.md")).toMatchObject({
      archived: false,
      unresolved: 1,
      status: "active",
      area: "work",
      folder: "projects",
    });
    expect(byId.get("Root note.md")?.folder).toBe("");
  });
});

describe("noteView", () => {
  it("opens a note only by its exact path", () => {
    expect(noteView(vault, "projects/Alpha.md")?.title).toBe("Alpha");
    expect(noteView(vault, "Alpha")).toBeUndefined();
    expect(noteView(vault, " projects/Alpha.md")).toBeUndefined();
  });

  it("opens a note whose folder name starts with a space, with its backlinks", () => {
    write(" spaced/Spaced Target.md", "# Spaced Target\n");
    write("Linker.md", "# Linker\n\nSee [[Spaced Target]].\n");
    vault.refresh();
    const id = buildGraph(vault).nodes.find((n) => n.title === "Spaced Target")?.id;
    expect(id).toBe(" spaced/Spaced Target.md");
    const view = noteView(vault, id as string);
    expect(view?.path).toBe(" spaced/Spaced Target.md");
    expect(view?.backlinks.map((b) => b.path)).toEqual(["Linker.md"]);
  });

  it("sends status, area and the other fields as display text, and its backlinks", () => {
    const view = noteView(vault, "projects/Alpha.md");
    expect(view).toMatchObject({ status: "active", area: "work", type: "project" });
    expect(view?.properties).toEqual([{ key: "owner", value: "Sam" }]);
    expect(view?.backlinks.map((b) => b.path)).toEqual(["notes/Beta.md", "archive/notes/Old.md"]);
    expect(view?.links).toEqual([
      { target: "Beta", path: "notes/Beta.md", title: "Beta" },
      { target: "Alpha", path: "projects/Alpha.md", title: "Alpha" },
      { target: "Ghost" },
    ]);
  });

  it("keeps YAML aliases small and survives a value that refers to itself", () => {
    let yaml = "a0: &a0 [x, x]\n";
    for (let i = 1; i <= 30; i++) yaml += `a${i}: &a${i} [*a${i - 1}, *a${i - 1}]\n`;
    write("notes/Bomb.md", `---\n${yaml}loop: &m {self: *m}\n---\nbody\n`);
    vault.refresh();
    const view = noteView(vault, "notes/Bomb.md");
    const text = JSON.stringify(view);
    expect(text.length).toBeLessThan(20_000);
    expect(view?.properties.find((p) => p.key === "loop")?.value).toContain("*ref_");
  });
});

async function listen(app: ReturnType<typeof createLocalUiApp>): Promise<string> {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  return `http://127.0.0.1:${address.port}`;
}

function get(
  base: string,
  pathname: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: url.hostname,
        port: url.port,
        path: pathname,
        headers: { host: url.host, ...headers },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("local web UI", () => {
  it("serves the graph as JSON that is never cached, under a strict CSP", async () => {
    const base = await listen(createLocalUiApp(vault));
    const res = await get(base, "/api/graph");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(res.headers["content-security-policy"]).not.toContain("unsafe-inline");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(JSON.parse(res.body).name).toBe("UI Test");
  });

  it("answers note requests by exact path only", async () => {
    const base = await listen(createLocalUiApp(vault));
    const ok = await get(base, `/api/note?path=${encodeURIComponent("projects/Alpha.md")}`);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).backlinks).toEqual([
      { path: "notes/Beta.md", title: "Beta" },
      { path: "archive/notes/Old.md", title: "Old" },
    ]);
    expect((await get(base, "/api/note?path=Alpha")).status).toBe(404);
    expect(
      (await get(base, `/api/note?path=${encodeURIComponent("../package.json")}`)).status,
    ).toBe(404);
    expect((await get(base, "/api/note")).status).toBe(400);
    expect((await get(base, "/api/nothing")).status).toBe(404);
  });

  it("searches the full text, leaving the archive out unless asked", async () => {
    const base = await listen(createLocalUiApp(vault));
    const live = JSON.parse((await get(base, "/api/search?q=alpha")).body) as { path: string }[];
    expect(live.map((h) => h.path)).not.toContain("archive/notes/Old.md");
    const all = JSON.parse((await get(base, "/api/search?q=alpha&archived=1")).body) as {
      path: string;
    }[];
    expect(all.map((h) => h.path)).toContain("archive/notes/Old.md");
    expect((await get(base, "/api/search?q=")).status).toBe(400);
  });

  it("lists the notes with an exact tag for a #tag search, not notes that mention the word", async () => {
    write("notes/Tagged.md", "---\ntags: [infra]\n---\n# Tagged\n");
    write("notes/Inline.md", "# Inline\n\nWork on #infra today.\n");
    write("notes/Mentions.md", "# Mentions\n\nThe infra team met.\n");
    write("notes/Longer.md", "---\ntags: [infrastructure]\n---\n# Longer\n");
    vault.refresh();
    const base = await listen(createLocalUiApp(vault));
    const hits = JSON.parse((await get(base, "/api/search?q=%23Infra")).body) as {
      path: string;
    }[];
    expect(hits.map((h) => h.path).sort()).toEqual(["notes/Inline.md", "notes/Tagged.md"]);
  });

  it("serves only its own page files, with their content types", async () => {
    const base = await listen(createLocalUiApp(vault));
    const page = await get(base, "/");
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect((await get(base, "/app.js")).headers["content-type"]).toContain("text/javascript");
    expect((await get(base, "/markdown.js")).status).toBe(200);
    expect((await get(base, "/package.json")).status).toBe(404);
    expect((await get(base, "/..%2Fpackage.json")).status).toBe(404);
  });

  it("refuses a foreign Host header and a non-loopback address", async () => {
    const base = await listen(createLocalUiApp(vault));
    expect((await get(base, "/api/graph", { host: "evil.example.com" })).status).toBe(403);
    expect(() => createLocalUiApp(vault, "0.0.0.0")).toThrow(/loopback/);
  });
});

describe("history and health in the web UI", () => {
  /** Put the test vault in git, auto-committing as Claude Code for its owner. */
  function gitVault(): void {
    const run = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    run(["init", "-q"]);
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, "brain.config.json"), "utf8"));
    cfg.git = { autoCommit: true, authorName: "Owner", authorEmail: "o@example.com" };
    fs.writeFileSync(path.join(dir, "brain.config.json"), JSON.stringify(cfg));
    run(["add", "-A"]);
    run(["-c", "user.name=Owner", "-c", "user.email=o@example.com", "commit", "-q", "-m", "seed"]);
    vault = new Vault(dir);
  }

  it("lists a note's commits with who made them, and shows what one changed", async () => {
    gitVault();
    const saved = process.env.GIT_COMMITTER_NAME;
    process.env.GIT_COMMITTER_NAME = "Claude Code";
    try {
      vault.appendToNote("notes/Beta.md", "A line from the assistant.");
    } finally {
      if (saved === undefined) delete process.env.GIT_COMMITTER_NAME;
      else process.env.GIT_COMMITTER_NAME = saved;
    }
    const base = await listen(createLocalUiApp(vault));
    const res = await get(base, `/api/history?path=${encodeURIComponent("notes/Beta.md")}`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const history = JSON.parse(res.body) as {
      git: boolean;
      uncommitted: boolean;
      versions: {
        commit: string;
        committer: string;
        author: string;
        change: string;
        message: string;
      }[];
    };
    expect(history.git).toBe(true);
    expect(history.uncommitted).toBe(false);
    expect(history.versions.map((v) => [v.committer, v.change])).toEqual([
      ["Claude Code", "M"],
      ["Owner", "A"],
    ]);
    expect(history.versions[0]!.author).toBe("Owner");

    const diff = await get(
      base,
      `/api/diff?path=${encodeURIComponent("notes/Beta.md")}&commit=${history.versions[0]!.commit.slice(0, 10)}`,
    );
    expect(diff.status).toBe(200);
    const body = JSON.parse(diff.body) as { commit: string; diff: string; truncated: boolean };
    expect(body.commit).toBe(history.versions[0]!.commit);
    expect(body.diff).toContain("+A line from the assistant.");
    expect(body.truncated).toBe(false);
  });

  it("answers history and diffs by exact path, and refuses a bad hash", async () => {
    gitVault();
    const base = await listen(createLocalUiApp(vault));
    expect((await get(base, "/api/history?path=Beta")).status).toBe(404);
    expect((await get(base, "/api/history")).status).toBe(400);
    const beta = encodeURIComponent("notes/Beta.md");
    expect((await get(base, `/api/diff?path=${beta}`)).status).toBe(400);
    const bad = await get(
      base,
      `/api/diff?path=${beta}&commit=${encodeURIComponent("--output=/tmp/x")}`,
    );
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error).toMatch(/not a commit hash/);
    const other = await get(base, `/api/diff?path=${beta}&commit=0000000`);
    expect(other.status).toBe(400);
  });

  it("gives a note's own history, never a note whose path differs only by spaces", async () => {
    gitVault();
    write(" notes/Beta.md", "# Spaced Beta\n");
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync(
      "git",
      ["-c", "user.name=O", "-c", "user.email=o@x", "commit", "-q", "-m", "spaced beta"],
      { cwd: dir },
    );
    const base = await listen(createLocalUiApp(vault));
    const spaced = JSON.parse(
      (await get(base, `/api/history?path=${encodeURIComponent(" notes/Beta.md")}`)).body,
    ) as { versions: { message: string; path: string }[] };
    expect(spaced.versions.map((v) => [v.path, v.message])).toEqual([
      [" notes/Beta.md", "spaced beta"],
    ]);
  });

  it("says when the vault isn't in git rather than failing", async () => {
    const base = await listen(createLocalUiApp(vault));
    const res = await get(base, `/api/history?path=${encodeURIComponent("notes/Beta.md")}`);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ git: false, versions: [] });
  });

  it("serves the vault checks, as doctor runs them", async () => {
    const base = await listen(createLocalUiApp(vault));
    const res = await get(base, "/api/health");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const health = JSON.parse(res.body) as {
      total: number;
      counts: Record<string, number>;
      findings: { rule: string; path?: string; severity: string }[];
    };
    expect(health.total).toBe(health.findings.length);
    // Counted over every finding, not only those sent.
    for (const severity of ["error", "warning", "info"]) {
      expect(health.counts[severity]).toBe(
        health.findings.filter((f) => f.severity === severity).length,
      );
    }
    // projects/Alpha.md links to [[Ghost]], which doesn't exist.
    expect(
      health.findings.some((f) => f.rule === "broken-link" && f.path === "projects/Alpha.md"),
    ).toBe(true);
  });

  it("keeps a scoped vault's history and health to its folders", async () => {
    gitVault();
    const scoped = new Vault(dir, { include: ["notes"] });
    const base = await listen(createLocalUiApp(scoped));
    expect(
      (await get(base, `/api/history?path=${encodeURIComponent("projects/Alpha.md")}`)).status,
    ).toBe(404);
    expect(
      (await get(base, `/api/history?path=${encodeURIComponent("notes/Beta.md")}`)).status,
    ).toBe(200);
    const health = JSON.parse((await get(base, "/api/health")).body) as {
      findings: { path?: string }[];
    };
    expect(health.findings.every((f) => !f.path || f.path.startsWith("notes/"))).toBe(true);
  });
});

describe("web UI on the remote server", () => {
  const audience = "ui-test-aud";
  let signingKey: CryptoKey;
  let keys: ReturnType<typeof createLocalJWKSet>;

  beforeAll(async () => {
    const pair = await generateKeyPair("RS256");
    signingKey = pair.privateKey;
    const jwks: JSONWebKeySet = {
      keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k", alg: "RS256" }],
    };
    keys = createLocalJWKSet(jwks);
  });

  function assertion(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      email: "owner@example.com",
      type: "app",
      iss: "https://bb-ui.cloudflareaccess.com",
      aud: [audience],
      iat: now,
      exp: now + 300,
    })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .sign(signingKey);
  }

  const accessOptions = (): RemoteMcpOptions => ({
    cloudflareAccess: { teamDomain: "bb-ui", audience, keys },
    ui: true,
  });

  it("is only offered behind Cloudflare Access", () => {
    expect(() => createRemoteMcpApp(vault, { token: "x".repeat(40), ui: true })).toThrow(
      /cloudflare-access/,
    );
  });

  it("needs a valid Access assertion for the page and the API, but not for /health", async () => {
    const base = await listen(createRemoteMcpApp(vault, accessOptions()));
    expect((await get(base, "/")).status).toBe(401);
    expect((await get(base, "/api/graph")).status).toBe(401);
    expect((await get(base, "/health")).status).toBe(200);
    const signed = { "cf-access-jwt-assertion": await assertion() };
    expect((await get(base, "/", signed)).status).toBe(200);
    const graph = await get(base, "/api/graph", signed);
    expect(graph.status).toBe(200);
    expect(JSON.parse(graph.body).nodes.length).toBeGreaterThan(0);
  });

  it("limits each client's requests, before checking sign-in", async () => {
    const base = await listen(
      createRemoteMcpApp(vault, { ...accessOptions(), requestsPerMinute: 3 }),
    );
    const signed = { "cf-access-jwt-assertion": await assertion() };
    // Behind the tunnel every request comes from 127.0.0.1; Cloudflare names the client.
    const a = { ...signed, "cf-connecting-ip": "203.0.113.1" };
    const b = { ...signed, "cf-connecting-ip": "203.0.113.2" };
    for (let i = 0; i < 3; i++) expect((await get(base, "/api/graph", a)).status).toBe(200);
    const limited = await get(base, "/api/graph", a);
    expect(limited.status).toBe(429);
    expect(JSON.parse(limited.body).error).toMatch(/too many/i);
    expect((await get(base, "/api/graph", b)).status).toBe(200);
    // Unsigned requests count too, so bad assertions can't be tried without end.
    expect((await get(base, "/", { "cf-connecting-ip": "203.0.113.1" })).status).toBe(429);
    expect((await get(base, "/health")).status).toBe(200);
  });

  it("leaves the server without the UI when it isn't asked for", async () => {
    const base = await listen(
      createRemoteMcpApp(vault, { cloudflareAccess: { teamDomain: "bb-ui", audience, keys } }),
    );
    const signed = { "cf-access-jwt-assertion": await assertion() };
    expect((await get(base, "/api/graph", signed)).status).toBe(404);
  });
});
