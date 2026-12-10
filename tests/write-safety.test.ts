import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { runDoctor } from "../src/core/doctor.js";
import { noteDiff, noteHistory } from "../src/core/history.js";
import { initVault } from "../src/core/scaffold.js";
import { addTask, completeTask } from "../src/core/tasks.js";
import { Vault } from "../src/core/vault.js";
import { createRemoteMcpApp } from "../src/mcp/http-server.js";
import { buildServer } from "../src/mcp/server.js";

let dir: string;

function write(rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

function config(extra: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(dir, "brain.config.json"),
    JSON.stringify({ name: "Safety", ...extra }, null, 2),
  );
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-safety-"));
  initVault(dir, { name: "Safety" });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("locked notes", () => {
  const locked = "---\ntitle: Contract\nlocked: true\n---\n\n- [ ] sign it\n\nTerms.\n";

  it("refuse every big-brain write and stay byte-for-byte the same", () => {
    write("notes/Contract.md", locked);
    const vault = new Vault(dir);
    const attempts: Array<() => unknown> = [
      () => vault.appendToNote("Contract", "more"),
      () => vault.editNote("Contract", "Terms.", "Other terms."),
      () => vault.replaceBody("Contract", "gone"),
      () => vault.updateFrontmatter("Contract", { locked: null }),
      () => vault.archiveNote("Contract"),
      () => vault.createNote({ title: "Contract", folder: "notes", overwrite: true }),
      () => addTask(vault, { text: "another", note: "Contract" }),
      () => completeTask(vault, "sign it"),
    ];
    for (const attempt of attempts) expect(attempt).toThrow(/is locked/);
    expect(fs.readFileSync(path.join(dir, "notes/Contract.md"), "utf8")).toBe(locked);
  });

  it("stay locked when their frontmatter doesn't parse, and only true locks", () => {
    write("notes/Broken.md", "---\ntitle: [oops\nlocked: true\n---\nbody\n");
    write("notes/Open.md", "---\nlocked: false\n---\nbody\n");
    write("notes/Quoted.md", '---\nlocked: "true"\n---\nbody\n');
    const vault = new Vault(dir);
    expect(() => vault.editNote("Broken", "body", "changed")).toThrow(/is locked/);
    vault.appendToNote("Open", "fine");
    vault.appendToNote("Quoted", "fine");
  });

  it("refuse a revert, which goes through the same write", () => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    config({ git: { autoCommit: true, authorName: "T", authorEmail: "t@x" } });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-qm", "seed"], {
      cwd: dir,
    });
    const vault = new Vault(dir);
    vault.createNote({ title: "Deal", folder: "notes", body: "v1" });
    vault.appendToNote("Deal", "v2");
    vault.updateFrontmatter("Deal", { locked: true });
    const first = noteHistory(vault, "Deal").versions.at(-1)!.commit;
    expect(() => vault.revertNote("Deal", first)).toThrow(/is locked/);
  });
});

describe("review findings", () => {
  const id = ["-c", "user.name=T", "-c", "user.email=t@x"];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  function repoWith(scopes: Record<string, unknown>, extra: Record<string, unknown> = {}): void {
    git("init", "-q");
    config({ git: { autoCommit: true, authorName: "T", authorEmail: "t@x" }, scopes, ...extra });
    git("add", "-A");
    git(...id, "commit", "-qm", "seed");
  }

  it("a scope's history stops where the note moved in from outside it", () => {
    repoWith({ personal: { include: ["life"] } });
    write("work/clients/Deal.md", "# Deal\n\nConfidential fee: 500k.\n");
    git("add", "-A");
    git(...id, "commit", "-qm", "client deal");
    const secret = git("rev-parse", "HEAD").trim();
    write("work/clients/Deal.md", "# Deal\n\nPublic part only.\n");
    git(...id, "commit", "-qam", "scrub");
    fs.mkdirSync(path.join(dir, "life"), { recursive: true });
    git("mv", "work/clients/Deal.md", "life/Deal.md");
    git(...id, "commit", "-qm", "move work/clients/Deal.md to life");
    const vault = Vault.open(dir, { scope: "personal" });
    const versions = noteHistory(vault, "Deal").versions;
    // The move also changed a file outside the scope: its message, which
    // names that file, is hidden too.
    expect(versions.map((v) => [v.message, v.change, v.previousPath])).toEqual([
      [
        "(message hidden: this commit also changed files outside this connection's folders)",
        "A",
        undefined,
      ],
    ]);
    expect(JSON.stringify(versions)).not.toContain("work/");
    expect(noteDiff(vault, "Deal").diff).not.toContain("Confidential");
    expect(() => noteDiff(vault, "Deal", { commit: secret })).toThrow(/did not change/);
    expect(() => vault.revertNote("Deal", secret)).toThrow(/did not change/);
    // The whole vault still sees all of it.
    expect(noteHistory(new Vault(dir), "Deal").versions).toHaveLength(3);
  });

  it("a symlink to a folder outside the vault is outside every scope", () => {
    config({ scopes: { personal: { include: ["life"] } } });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "bb-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "Runbook.md"), "# Runbook\n\nOther company's secrets.\n");
      write("life/Garden.md", "# Garden\n");
      fs.symlinkSync(outside, path.join(dir, "life", "ext"));
      const vault = Vault.open(dir, { scope: "personal" });
      expect(vault.notes().map((n) => n.path)).toEqual(["life/Garden.md"]);
      expect(vault.get("life/ext/Runbook.md")).toBeUndefined();
      expect(() => vault.createNote({ title: "Drop", folder: "life/ext" })).toThrow(/outside/);
      expect(fs.existsSync(path.join(outside, "Drop.md"))).toBe(false);
      // Without a scope, reads still follow such a link, as before.
      expect(new Vault(dir).get("life/ext/Runbook.md")).toBeDefined();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("overwriting checks the lock in the file itself, even one the vault doesn't list", () => {
    config({ ignore: ["life/private/**"] });
    const locked = "---\nlocked: true\n---\n\nSigned terms.\n";
    write("life/private/Contract.md", locked);
    const vault = new Vault(dir);
    expect(() =>
      vault.createNote({
        title: "Contract",
        folder: "life/private",
        body: "unlocked\ud800",
        overwrite: true,
      }),
    ).toThrow(/is locked/);
    expect(fs.readFileSync(path.join(dir, "life/private/Contract.md"), "utf8")).toBe(locked);
  });

  it("a lock in unparsed frontmatter counts in any YAML spelling", () => {
    const vault = () => new Vault(dir);
    for (const line of ["locked: True", "locked: TRUE", '"locked": true', "locked : true"]) {
      write("notes/Broken.md", `---\ntitle: [oops\n${line}\n---\nbody\n`);
      expect(() => vault().editNote("Broken", "body", "changed"), line).toThrow(/is locked/);
    }
  });

  it("vault health on a scope lists only the scope's uncommitted files", () => {
    repoWith({ personal: { include: ["life"] } });
    write("life/Garden.md", "# Garden\n");
    write("work/clients/Secret Acquisition.md", "# Secret\n");
    const scopedFindings = JSON.stringify(runDoctor(Vault.open(dir, { scope: "personal" })));
    expect(scopedFindings).toContain("life/Garden.md");
    expect(scopedFindings).not.toContain("Secret Acquisition");
    expect(JSON.stringify(runDoctor(new Vault(dir)))).toContain("Secret Acquisition");
  });

  it("a misspelled scope setting is an error, not an open scope", () => {
    config({ scopes: { glance: { include: ["life"], read_only: true } } });
    expect(() => loadConfig(dir)).toThrow(/scopes.glance.read_only must be not set/);
  });
});

describe("read-only vaults", () => {
  it("read normally and refuse every write before touching anything", () => {
    write("notes/Plan.md", "# Plan\n\nbody\n");
    const vault = new Vault(dir, { readOnly: true });
    expect(vault.get("Plan")?.body).toContain("body");
    expect(vault.search("body").map((r) => r.path)).toEqual(["notes/Plan.md"]);
    expect(() => vault.appendToNote("Plan", "x")).toThrow(/read-only/);
    expect(() => vault.createNote({ title: "New" })).toThrow(/read-only/);
    expect(() => vault.archiveNote("Plan")).toThrow(/read-only/);
    expect(fs.existsSync(path.join(dir, "notes/New.md"))).toBe(false);
    expect(fs.readFileSync(path.join(dir, "notes/Plan.md"), "utf8")).toBe("# Plan\n\nbody\n");
  });
});

describe("scopes", () => {
  function scoped(readOnly?: boolean): Vault {
    config({
      scopes: {
        personal: { include: ["life", "inbox/", "AGENTS.md"] },
        glance: { include: ["life"], readOnly: true },
      },
    });
    write("life/Garden.md", "# Garden\n\nTomatoes. See [[Client X]].\n");
    write("work/clients/Client X.md", "# Client X\n\nTomatoes contract, confidential.\n");
    write("AGENTS.md", "# Rules\n");
    return Vault.open(dir, { scope: "personal", readOnly });
  }

  it("never read notes outside the scope", () => {
    const vault = scoped();
    expect(
      vault
        .notes()
        .map((n) => n.path)
        .sort(),
    ).toEqual(["AGENTS.md", "life/Garden.md"]);
    expect(vault.get("Client X")).toBeUndefined();
    expect(vault.get("work/clients/Client X.md")).toBeUndefined();
    expect(vault.search("tomatoes").map((r) => r.path)).toEqual(["life/Garden.md"]);
    expect(vault.backlinks("Garden")).toEqual([]);
    expect(vault.resolveLink("Client X")).toBeUndefined();
  });

  it("write only inside the scope", () => {
    const vault = scoped();
    vault.appendToNote("Garden", "Basil too.");
    expect(vault.createNote({ title: "Idea", folder: "inbox" }).path).toBe("inbox/Idea.md");
    expect(() => vault.createNote({ title: "Leak", folder: "work/clients" })).toThrow(
      /outside the folders this connection can use \(life, inbox, AGENTS.md\)/,
    );
    expect(() => vault.createNote({ title: "Top", folder: "" })).toThrow(/outside/);
    // The archive is outside, so archiving would move a note out of reach.
    expect(() => vault.archiveNote("Garden")).toThrow(/outside/);
    expect(fs.existsSync(path.join(dir, "work/clients/Leak.md"))).toBe(false);
  });

  it("can't be escaped through a symlinked folder", () => {
    const vault = scoped();
    fs.symlinkSync(path.join(dir, "work"), path.join(dir, "life", "work-link"));
    vault.refresh();
    expect(vault.notes().some((n) => n.path.includes("work-link"))).toBe(false);
    expect(() => vault.createNote({ title: "Sneak", folder: "life/work-link/clients" })).toThrow(
      /outside/,
    );
    expect(fs.existsSync(path.join(dir, "work/clients/Sneak.md"))).toBe(false);
  });

  it("can be read-only, by config or by the caller, never lifted", () => {
    scoped();
    expect(Vault.open(dir, { scope: "glance" }).readOnly).toBe(true);
    expect(Vault.open(dir, { scope: "glance", readOnly: false }).readOnly).toBe(true);
    expect(Vault.open(dir, { scope: "personal", readOnly: true }).readOnly).toBe(true);
    expect(() => Vault.open(dir, { scope: "nope" })).toThrow(
      /No scope named nope.*personal, glance/,
    );
  });

  it("are checked in brain.config.json", () => {
    const bad = (scopes: unknown, message: RegExp) => {
      config({ scopes });
      expect(() => loadConfig(dir)).toThrow(message);
    };
    bad([], /scopes must be an object/);
    bad({ "Has Space": { include: ["life"] } }, /named with lowercase/);
    bad({ a: { include: [] } }, /include must be a list/);
    bad({ a: { include: ["."] } }, /include must be a list/);
    bad({ a: { include: ["../elsewhere"] } }, /must stay inside the vault/);
    bad({ a: { include: ["/etc"] } }, /must be relative/);
    bad({ a: { include: ["life"], readOnly: "yes" } }, /readOnly must be true or false/);
    config({ scopes: { a: { include: ["./life/"] } } });
    expect(loadConfig(dir).scopes.a!.include).toEqual(["life"]);
  });
});

describe("MCP limits", () => {
  async function connect(vault: Vault) {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildServer(vault).connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
    return client;
  }

  it("a read-only server lists only reading tools, and says it can't save", async () => {
    const client = await connect(new Vault(dir, { readOnly: true }));
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(8);
    expect(tools.filter((t) => t.annotations?.readOnlyHint !== true)).toEqual([]);
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("read-only");
    const names = new Set(tools.map((t) => t.name));
    const named = [...new Set(instructions.match(/\b[a-z]+_[a-z_]+\b/g))];
    expect(named.filter((n) => !names.has(n))).toEqual([]);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(["orient"]);
    await client.close();
  });

  it("a scoped server says what part of the vault it sees", async () => {
    config({ scopes: { personal: { include: ["life", "inbox"] } } });
    const client = await connect(Vault.open(dir, { scope: "personal" }));
    expect(client.getInstructions()).toContain("sees only part of the vault: life, inbox");
    const { tools } = await client.listTools();
    expect(tools.some((t) => t.name === "capture")).toBe(true);
    await client.close();
  });
});

describe("remote scopes", () => {
  const token = "s".repeat(40);
  let server: Server | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  async function start(readOnly = false): Promise<string> {
    config({ scopes: { personal: { include: ["life", "inbox"] } } });
    write("life/Garden.md", "# Garden\n\nTomatoes.\n");
    write("work/clients/Client X.md", "# Client X\n\nTomatoes contract.\n");
    server = createRemoteMcpApp(new Vault(dir, { readOnly }), { token }).listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  async function client(url: string): Promise<Client> {
    const c = new Client({ name: "t", version: "1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    return c;
  }

  const textOf = (r: { content: unknown }) => (r.content as Array<{ text: string }>)[0]!.text;

  it("serves each configured scope at /mcp/<name>, limited to its folders", async () => {
    const base = await start();
    const whole = await client(`${base}/mcp`);
    const personal = await client(`${base}/mcp/personal`);
    const search = { name: "search_notes", arguments: { query: "tomatoes" } };
    expect(textOf(await whole.callTool(search))).toContain("Client X");
    expect(textOf(await personal.callTool(search))).not.toContain("Client X");
    const read = await personal.callTool({ name: "read_note", arguments: { ref: "Client X" } });
    expect(read.isError).toBe(true);
    const leak = await personal.callTool({
      name: "create_note",
      arguments: { title: "Leak", folder: "work/clients" },
    });
    expect(leak.isError).toBe(true);
    expect(fs.existsSync(path.join(dir, "work/clients/Leak.md"))).toBe(false);
    await whole.close();
    await personal.close();
  });

  it("serves one scope alone at /mcp when opened on it", async () => {
    config({ scopes: { personal: { include: ["life", "inbox"] } } });
    write("life/Garden.md", "# Garden\n\nTomatoes.\n");
    write("work/clients/Client X.md", "# Client X\n\nTomatoes contract.\n");
    server = createRemoteMcpApp(Vault.open(dir, { scope: "personal" }), { token }).listen(
      0,
      "127.0.0.1",
    );
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const only = await client(`${base}/mcp`);
    const found = await only.callTool({ name: "search_notes", arguments: { query: "tomatoes" } });
    expect(textOf(found)).toContain("life/Garden.md");
    expect(textOf(found)).not.toContain("Client X");
    const other = await fetch(`${base}/mcp/personal`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(other.status).toBe(404);
    await only.close();
  });

  it("refuses unknown scopes and unsigned requests", async () => {
    const base = await start();
    const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    const unknown = await fetch(`${base}/mcp/nope`, {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${token}` },
      body: ping,
    });
    expect(unknown.status).toBe(404);
    const unsigned = await fetch(`${base}/mcp/personal`, { method: "POST", headers, body: ping });
    expect(unsigned.status).toBe(401);
    const get = await fetch(`${base}/mcp/personal`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(get.status).toBe(405);
  });

  it("keeps every endpoint read-only when the server is", async () => {
    const base = await start(true);
    for (const url of [`${base}/mcp`, `${base}/mcp/personal`]) {
      const c = await client(url);
      const { tools } = await c.listTools();
      expect(tools.some((t) => t.name === "capture")).toBe(false);
      await c.close();
    }
  });
});
