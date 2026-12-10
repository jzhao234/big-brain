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
import { commitAs } from "../src/core/git.js";
import { noteDiff, noteHistory } from "../src/core/history.js";
import { Vault } from "../src/core/vault.js";
import { agentFromUserAgent, agentName } from "../src/mcp/agent.js";
import { createRemoteMcpApp } from "../src/mcp/http-server.js";
import { buildServer } from "../src/mcp/server.js";

let repo: string;
let dir: string;

function git(args: string[], cwd = repo): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/** A git repository whose vault is `sub` (or the root), auto-committing as "Test". */
function makeVault(sub = ""): Vault {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "bb-history-"));
  dir = path.join(repo, sub);
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-q"]);
  fs.writeFileSync(
    path.join(dir, "brain.config.json"),
    JSON.stringify({
      name: "History",
      git: { autoCommit: true, authorName: "Test", authorEmail: "t@example.com" },
    }),
  );
  git(["add", "-A"]);
  git(["-c", "user.name=Seed", "-c", "user.email=s@example.com", "commit", "-q", "-m", "seed"]);
  return new Vault(dir);
}

const committers = (rel: string) =>
  git(["log", "--format=%an|%cn|%s", "--", rel], dir).trim().split("\n");

let savedCommitter: string | undefined;
beforeEach(() => {
  savedCommitter = process.env.GIT_COMMITTER_NAME;
  delete process.env.GIT_COMMITTER_NAME;
});

afterEach(() => {
  if (savedCommitter === undefined) delete process.env.GIT_COMMITTER_NAME;
  else process.env.GIT_COMMITTER_NAME = savedCommitter;
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("note history", () => {
  it("lists a note's commits newest first and follows it into the archive", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "one" });
    vault.appendToNote("Plan", "two");
    vault.archiveNote("Plan");
    const history = noteHistory(vault, "Plan");
    expect(history.note.path).toBe("archive/notes/Plan.md");
    expect(history.versions.map((v) => [v.change, v.message])).toEqual([
      ["R", "big-brain: archive notes/Plan.md"],
      ["M", "big-brain: append notes/Plan.md"],
      ["A", "big-brain: create notes/Plan.md"],
    ]);
    expect(history.versions[0]!.previousPath).toBe("notes/Plan.md");
    expect(history.versions[1]!.path).toBe("notes/Plan.md");
    expect(history.uncommitted).toBe(false);
    expect(noteHistory(vault, "Plan", 1).versions).toHaveLength(1);
  });

  it("never takes another note's history for a new note that looks like it", () => {
    const vault = makeVault();
    vault.createNote({ title: "Monday", folder: "daily", type: "daily", body: "## Log" });
    vault.appendToNote("Monday", "- private to Monday");
    vault.createNote({ title: "Tuesday", folder: "daily", type: "daily", body: "## Log" });
    const history = noteHistory(vault, "Tuesday");
    expect(history.versions.map((v) => [v.change, v.path])).toEqual([["A", "daily/Tuesday.md"]]);
    expect(() =>
      vault.revertNote("Tuesday", noteHistory(vault, "Monday").versions[0]!.commit),
    ).toThrow(/did not change/);
  });

  it("uses vault paths when the vault is a folder inside its repository", () => {
    const vault = makeVault("brain");
    vault.createNote({ title: "Deep", folder: "notes", body: "one" });
    vault.appendToNote("Deep", "two");
    const [latest, first] = noteHistory(vault, "Deep").versions;
    expect(latest!.path).toBe("notes/Deep.md");
    const { note } = vault.revertNote("Deep", first!.commit.slice(0, 7));
    expect(note.body).not.toContain("two");
  });

  it("reports edits not committed yet, and a vault outside git plainly", () => {
    const vault = makeVault();
    const note = vault.createNote({ title: "Draft", folder: "notes", body: "one" });
    fs.appendFileSync(note.absPath, "hand edit\n");
    expect(noteHistory(vault, "Draft").uncommitted).toBe(true);
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "bb-history-plain-"));
    try {
      const bare = new Vault(plain);
      bare.createNote({ title: "Loose", folder: "notes", body: "x" });
      expect(() => noteHistory(bare, "Loose")).toThrow(/not a git repository/);
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("note diffs", () => {
  it("shows one commit's change, or everything since a version, uncommitted edits too", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "one" });
    vault.appendToNote("Plan", "two");
    vault.appendToNote("Plan", "three");
    const [third, second, first] = noteHistory(vault, "Plan").versions;

    const latest = noteDiff(vault, "Plan");
    expect(latest.version.commit).toBe(third!.commit);
    expect(latest.diff).toContain("+three");
    expect(latest.diff).not.toContain("+two");

    expect(noteDiff(vault, "Plan", { commit: second!.commit }).diff).toContain("+two");

    fs.appendFileSync(vault.get("Plan")!.absPath, "four\n");
    const since = noteDiff(vault, "Plan", { since: first!.commit.slice(0, 8) });
    expect(since.mode).toBe("since");
    expect(since.diff).toMatch(/\+two[\s\S]*\+three[\s\S]*\+four/);
    expect(() => noteDiff(vault, "Plan", { commit: "abc1234", since: "abc1234" })).toThrow(
      /not both/,
    );
  });

  it("only accepts hashes from the note's own history, never options or revisions", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "one" });
    vault.createNote({ title: "Other", folder: "notes", body: "x" });
    const other = noteHistory(vault, "Other").versions[0]!.commit;
    for (const bad of ["HEAD~1", "--output=/tmp/x", "main", "abc"]) {
      expect(() => noteDiff(vault, "Plan", { commit: bad })).toThrow(/not a commit hash/);
    }
    expect(() => noteDiff(vault, "Plan", { commit: other })).toThrow(/did not change notes\/Plan/);
  });
});

describe("revertNote", () => {
  it("restores a version as a new commit that can itself be reverted", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "one", tags: ["a"] });
    vault.appendToNote("Plan", "two");
    vault.updateFrontmatter("Plan", { status: "done" });
    const [, , created] = noteHistory(vault, "Plan").versions;

    const { note, version } = vault.revertNote("Plan", created!.commit);
    expect(version.commit).toBe(created!.commit);
    expect(note.body.trim()).toBe("one");
    expect(note.frontmatter.status).toBeUndefined();
    const [revert, beforeRevert] = noteHistory(vault, "Plan").versions;
    expect(revert!.message).toBe(
      `big-brain: revert notes/Plan.md to ${created!.commit.slice(0, 7)}`,
    );

    vault.revertNote("Plan", beforeRevert!.commit);
    expect(vault.get("Plan")!.frontmatter.status).toBe("done");
    expect(vault.get("Plan")!.body).toContain("two");
  });

  it("refuses to replace edits that were never committed, or to write a no-op", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "one" });
    vault.appendToNote("Plan", "two");
    const [latest, first] = noteHistory(vault, "Plan").versions;
    expect(() => vault.revertNote("Plan", latest!.commit)).toThrow(/already matches/);
    const file = vault.get("Plan")!.absPath;
    fs.appendFileSync(file, "unsaved\n");
    expect(() => vault.revertNote("Plan", first!.commit)).toThrow(/never committed/);
    expect(fs.readFileSync(file, "utf8")).toContain("unsaved");
  });

  it("handles file names git would otherwise quote or treat as patterns", () => {
    const vault = makeVault();
    const rel = 'notes/say "hi" [*].md';
    fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), "---\ntitle: Odd\n---\none\n");
    git(["add", "-A"]);
    git(["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-q", "-m", "odd"]);
    vault.refresh();
    vault.appendToNote(rel, "two");
    const versions = noteHistory(vault, rel).versions;
    expect(versions.map((v) => v.path)).toEqual([rel, rel]);
    expect(noteDiff(vault, rel).diff).toContain("+two");
    vault.revertNote(rel, versions[1]!.commit);
    expect(vault.get(rel)!.body).not.toContain("two");
  });
});

describe("review findings", () => {
  it("refuses a revert over an edit git status can't see (assume-unchanged)", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "one" });
    vault.appendToNote("Plan", "two");
    const first = noteHistory(vault, "Plan").versions[1]!.commit;
    git(["update-index", "--assume-unchanged", "notes/Plan.md"], dir);
    fs.appendFileSync(vault.get("Plan")!.absPath, "hidden edit\n");
    expect(() => vault.revertNote("Plan", first)).toThrow(/never committed/);
    expect(fs.readFileSync(vault.get("Plan")!.absPath, "utf8")).toContain("hidden edit");
  });

  it("keeps repository paths under diff.relative, never reading a same-named file elsewhere", () => {
    const vault = makeVault("brain");
    fs.mkdirSync(path.join(repo, "notes"), { recursive: true });
    fs.writeFileSync(path.join(repo, "notes", "Plan.md"), "OUTSIDE THE VAULT\n");
    git(["add", "-A"]);
    git(["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-q", "-m", "outside"]);
    vault.createNote({ title: "Plan", folder: "notes", body: "inside one" });
    vault.appendToNote("Plan", "inside two");
    git(["config", "diff.relative", "true"]);
    const [latest, first] = noteHistory(vault, "Plan").versions;
    expect(latest!.path).toBe("notes/Plan.md");
    vault.revertNote("Plan", first!.commit);
    const text = fs.readFileSync(path.join(dir, "notes", "Plan.md"), "utf8");
    expect(text).toContain("inside one");
    expect(text).not.toContain("OUTSIDE");
  });

  it("parses file names holding the separators it uses", () => {
    const vault = makeVault();
    const odd = "notes/Other.md\x1eextra.md";
    fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
    fs.writeFileSync(path.join(dir, odd), "odd one\n");
    fs.writeFileSync(path.join(dir, "notes/Other.md"), "plain one\n");
    git(["add", "-A"]);
    git(["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-q", "-m", "both"]);
    fs.writeFileSync(path.join(dir, odd), "odd two\n");
    git(["add", "-A"]);
    git(["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-q", "-m", "odd two"]);
    vault.refresh();
    const versions = noteHistory(vault, odd).versions;
    expect(versions.map((v) => v.path)).toEqual([odd, odd]);
    vault.revertNote(odd, versions[1]!.commit);
    expect(fs.readFileSync(path.join(dir, odd), "utf8")).toBe("odd one\n");
  });

  it("diffs a moved note against its own old text, not whatever reuses its old path", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "original" });
    const first = noteHistory(vault, "Plan").versions[0]!.commit;
    vault.archiveNote("Plan");
    vault.createNote({ title: "Plan", folder: "notes", body: "A DIFFERENT NOTE" });
    const since = noteDiff(vault, "archive/notes/Plan.md", { since: first });
    expect(since.diff).not.toContain("DIFFERENT");
    expect(since.diff.trim()).toBe("");
  });

  it("lists a merge that resolved a conflict, and can revert to it", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "base" });
    const id = ["-c", "user.name=T", "-c", "user.email=t@x"];
    git(["checkout", "-q", "-b", "other"]);
    fs.writeFileSync(vault.get("Plan")!.absPath, "other side\n");
    git([...id, "commit", "-qam", "other"]);
    git(["checkout", "-q", "-"]);
    fs.writeFileSync(vault.get("Plan")!.absPath, "main side\n");
    git([...id, "commit", "-qam", "main"]);
    try {
      git([...id, "merge", "-q", "other", "-m", "merge"]);
    } catch {
      // the conflict is the point
    }
    fs.writeFileSync(vault.get("Plan")!.absPath, "resolved\n");
    git(["add", "-A"]);
    git([...id, "commit", "-q", "-m", "merge resolved"]);
    vault.appendToNote("Plan", "later");
    const merge = noteHistory(vault, "Plan").versions.find((v) => v.message === "merge resolved");
    expect(merge).toBeDefined();
    expect(noteDiff(vault, "Plan", { commit: merge!.commit }).diff).toContain("+resolved");
    vault.revertNote("Plan", merge!.commit);
    expect(fs.readFileSync(vault.get("Plan")!.absPath, "utf8")).toBe("resolved\n");
  });

  it("starts a note's history where it moved into the vault's folder", () => {
    const vault = makeVault("brain");
    const id = ["-c", "user.name=T", "-c", "user.email=t@x"];
    fs.mkdirSync(path.join(repo, "notes"), { recursive: true });
    fs.writeFileSync(path.join(repo, "notes", "Plan.md"), "SECRET FROM OUTSIDE\n");
    git(["add", "-A"]);
    git([...id, "commit", "-q", "-m", "outside"]);
    fs.writeFileSync(path.join(repo, "notes", "Plan.md"), "public text\n");
    git([...id, "commit", "-q", "-am", "scrub"]);
    fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
    git(["mv", "notes/Plan.md", "brain/notes/Plan.md"]);
    git([...id, "commit", "-q", "-m", "move in"]);
    vault.refresh();
    const versions = noteHistory(vault, "Plan").versions;
    expect(versions.map((v) => [v.message, v.change, v.previousPath])).toEqual([
      ["move in", "A", undefined],
    ]);
    expect(noteDiff(vault, "Plan").diff).not.toContain("SECRET");
  });

  it("says when a revert was not committed", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "one" });
    vault.appendToNote("Plan", "two");
    const first = noteHistory(vault, "Plan").versions[1]!.commit;
    fs.writeFileSync(path.join(dir, "brain.config.json"), JSON.stringify({ name: "History" }));
    const manual = new Vault(dir);
    expect(manual.revertNote("Plan", first).committed).toBe(false);
    expect(manual.get("Plan")!.body).not.toContain("two");
  });

  it("restores a version byte for byte, line endings included", () => {
    const vault = makeVault();
    const file = path.join(dir, "notes", "Win.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "a\r\nb\r\n");
    git(["add", "-A"]);
    git(["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-q", "-m", "crlf"]);
    fs.writeFileSync(file, "a\nb\n");
    git(["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-q", "-am", "lf"]);
    vault.refresh();
    const crlf = noteHistory(vault, "Win").versions[1]!.commit;
    expect(vault.revertNote("Win", crlf).committed).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("a\r\nb\r\n");
  });
});

describe("review findings, round two", () => {
  const id = ["-c", "user.name=T", "-c", "user.email=t@x"];

  it("refuses a revert over an edit that is only staged", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "one" });
    vault.appendToNote("Plan", "two");
    const first = noteHistory(vault, "Plan").versions[1]!.commit;
    const file = vault.get("Plan")!.absPath;
    const committed = fs.readFileSync(file);
    fs.appendFileSync(file, "staged three\n");
    git(["add", "notes/Plan.md"], dir);
    fs.writeFileSync(file, committed);
    expect(() => vault.revertNote("Plan", first)).toThrow(/never committed/);
    expect(git(["show", ":notes/Plan.md"], dir)).toContain("staged three");
  });

  it("keeps a vault folder name's spaces when checking for uncommitted edits", () => {
    const vault = makeVault(" brain");
    vault.createNote({ title: "Plan", folder: "notes", body: "one" });
    vault.appendToNote("Plan", "two");
    const first = noteHistory(vault, "Plan").versions[1]!.commit;
    const unsaved = "UNSAVED EDIT\n";
    fs.mkdirSync(path.join(repo, "brain", "notes"), { recursive: true });
    fs.writeFileSync(path.join(repo, "brain", "notes", "Plan.md"), unsaved);
    git(["add", "-A", "brain"]);
    git([...id, "commit", "-q", "-m", "sibling"]);
    fs.writeFileSync(vault.get("Plan")!.absPath, unsaved);
    expect(() => vault.revertNote("Plan", first)).toThrow(/never committed/);
    expect(fs.readFileSync(vault.get("Plan")!.absPath, "utf8")).toBe(unsaved);
  });

  it("restores bytes that aren't UTF-8 exactly", () => {
    const vault = makeVault();
    const file = path.join(dir, "notes", "Old.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    fs.writeFileSync(file, latin1);
    git(["add", "-A"]);
    git([...id, "commit", "-q", "-m", "latin1"]);
    fs.writeFileSync(file, "new\n");
    git([...id, "commit", "-q", "-am", "utf8"]);
    vault.refresh();
    vault.revertNote("Old", noteHistory(vault, "Old").versions[1]!.commit);
    expect(fs.readFileSync(file).equals(latin1)).toBe(true);
  });

  it("treats a clean checkout with converted line endings (core.autocrlf) as clean", () => {
    const vault = makeVault();
    git(["config", "core.autocrlf", "true"]);
    const file = path.join(dir, "notes", "Win.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "a\r\nb\r\n");
    git(["add", "-A"]);
    git([...id, "commit", "-q", "-m", "crlf"]);
    vault.refresh();
    vault.appendToNote("Win", "c");
    const first = noteHistory(vault, "Win").versions[1]!.commit;
    expect(vault.revertNote("Win", first).committed).toBe(true);
    expect(fs.readFileSync(file, "utf8").replace(/\r/g, "")).toBe("a\nb\n");
  });

  it("lists a merge that took the other side's version", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "base" });
    const file = vault.get("Plan")!.absPath;
    git(["checkout", "-q", "-b", "other"]);
    fs.writeFileSync(file, "other side\n");
    git([...id, "commit", "-qam", "other"]);
    git(["checkout", "-q", "-"]);
    fs.writeFileSync(file, "main side\n");
    git([...id, "commit", "-qam", "main"]);
    try {
      git([...id, "merge", "-q", "other", "-m", "merge"]);
    } catch {
      // the conflict is the point
    }
    fs.writeFileSync(file, "other side\n");
    git(["add", "-A"]);
    git([...id, "commit", "-q", "-m", "took other"]);
    const messages = noteHistory(vault, "Plan").versions.map((v) => v.message);
    expect(messages).toContain("took other");
    expect(messages).toContain("main");
  });

  it("reads history whatever log output settings the repository has", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "one" });
    git(["config", "i18n.logOutputEncoding", "UTF-16"]);
    git(["config", "log.showSignature", "true"]);
    expect(noteHistory(vault, "Plan").versions).toHaveLength(1);
  });

  it("lists a note added in the repository's first commit (log.showRoot=false)", () => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "bb-history-"));
    dir = repo;
    git(["init", "-q"]);
    fs.writeFileSync(
      path.join(dir, "brain.config.json"),
      JSON.stringify({ name: "History", git: { autoCommit: true } }),
    );
    fs.mkdirSync(path.join(dir, "notes"));
    fs.writeFileSync(path.join(dir, "notes", "First.md"), "first\n");
    git(["add", "-A"]);
    git([...id, "commit", "-q", "-m", "root"]);
    git(["config", "log.showRoot", "false"]);
    const vault = new Vault(dir);
    expect(noteHistory(vault, "First").versions.map((v) => v.message)).toEqual(["root"]);
    expect(noteDiff(vault, "First").diff).toContain("+first");
  });

  it("writes diff headers with the note's paths whatever the diff prefix settings", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "one" });
    vault.appendToNote("Plan", "two");
    const first = noteHistory(vault, "Plan").versions[1]!.commit;
    for (const [key, value] of [
      ["diff.mnemonicPrefix", "true"],
      ["diff.noprefix", "true"],
    ]) {
      git(["config", key!, value!]);
      for (const diff of [
        noteDiff(vault, "Plan", { since: first }).diff,
        noteDiff(vault, "Plan").diff,
      ]) {
        expect(diff).toContain("--- a/notes/Plan.md");
        expect(diff).toContain("+++ b/notes/Plan.md");
      }
      git(["config", "--unset", key!]);
    }
  });

  it("quotes an unusual file name in a diff's headers, as git does", () => {
    const vault = makeVault();
    const odd = "notes/a\nb.md";
    fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
    fs.writeFileSync(path.join(dir, odd), "one\n");
    git(["add", "-A"]);
    git([...id, "commit", "-q", "-m", "odd"]);
    fs.writeFileSync(path.join(dir, odd), "two\n");
    vault.refresh();
    const first = noteHistory(vault, odd).versions[0]!.commit;
    const diff = noteDiff(vault, odd, { since: first }).diff;
    expect(diff).toContain('--- "a/notes/a\\nb.md"');
    expect(diff.split("\n")).not.toContain("b.md");
  });
});

describe("who made each commit", () => {
  it("names the assistant as committer and keeps the owner as author", () => {
    const vault = makeVault();
    commitAs("Claude Code", () => vault.createNote({ title: "Plan", folder: "notes", body: "x" }));
    vault.appendToNote("Plan", "by hand");
    expect(committers("notes/Plan.md")).toEqual([
      "Test|Test|big-brain: append notes/Plan.md",
      "Test|Claude Code|big-brain: create notes/Plan.md",
    ]);
  });

  it("leaves a committer set in the environment alone", () => {
    const vault = makeVault();
    process.env.GIT_COMMITTER_NAME = "Brain review";
    commitAs("Codex", () => vault.createNote({ title: "Plan", folder: "notes", body: "x" }));
    expect(committers("notes/Plan.md")).toEqual([
      "Test|Brain review|big-brain: create notes/Plan.md",
    ]);
  });

  it("credits MCP writes to the client that connected", async () => {
    const vault = makeVault();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildServer(vault).connect(serverSide);
    const client = new Client({ name: "claude-code", version: "2.0.0" });
    await client.connect(clientSide);
    await client.callTool({ name: "capture", arguments: { text: "an idea" } });
    expect(git(["log", "-1", "--format=%cn"], dir).trim()).toBe("Claude Code");

    const created = await client.callTool({
      name: "create_note",
      arguments: { title: "Plan", folder: "notes", body: "one" },
    });
    expect(created.isError).toBeFalsy();
    await client.callTool({ name: "append_note", arguments: { ref: "Plan", text: "two" } });
    const history = await client.callTool({ name: "note_history", arguments: { ref: "Plan" } });
    const listing = (history.content as Array<{ text: string }>)[0]!.text;
    expect(listing).toContain("Claude Code for Test: big-brain: append notes/Plan.md");
    const first = /([0-9a-f]{7}) .*create notes\/Plan\.md/.exec(listing)![1]!;

    const diff = await client.callTool({ name: "diff_note", arguments: { ref: "Plan" } });
    expect((diff.content as Array<{ text: string }>)[0]!.text).toContain("+two");
    const reverted = await client.callTool({
      name: "revert_note",
      arguments: { ref: "Plan", to: first },
    });
    expect((reverted.content as Array<{ text: string }>)[0]!.text).toContain(
      "Reverted notes/Plan.md",
    );
    expect(vault.get("Plan")!.body).not.toContain("two");

    const bad = await client.callTool({
      name: "revert_note",
      arguments: { ref: "Plan", to: "HEAD" },
    });
    expect(bad.isError).toBe(true);
    await client.close();
  });

  it("credits remote writes to the client named by the User-Agent", async () => {
    const vault = makeVault();
    const app = createRemoteMcpApp(vault, { token: "t".repeat(40) });
    const server: Server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const client = new Client({ name: "ignored", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
          requestInit: {
            headers: {
              authorization: `Bearer ${"t".repeat(40)}`,
              "user-agent": "openai-mcp/1.0.0",
            },
          },
        }),
      );
      await client.callTool({ name: "capture", arguments: { text: "from chatgpt" } });
      expect(git(["log", "-1", "--format=%an|%cn"], dir).trim()).toBe("Test|ChatGPT");
    } finally {
      await client.close();
      server.close();
    }
  });
});

describe("agent names", () => {
  it("maps known clients and keeps others short and plain", () => {
    expect(agentName("claude-code")).toBe("Claude Code");
    expect(agentName("codex-mcp-client")).toBe("Codex");
    expect(agentName("my-tool", "My Tool <beta>")).toBe("My Tool beta");
    expect(agentName("constructor")).toBe("constructor");
    expect(agentName("<<>>")).toBeUndefined();
    expect(agentName(undefined)).toBeUndefined();
    expect(agentName("x".repeat(100))).toHaveLength(40);
    expect(agentFromUserAgent("openai-mcp/1.0.0 (+https://openai.com)")).toBe("ChatGPT");
    expect(agentFromUserAgent("node")).toBe("node");
    expect(agentFromUserAgent(undefined)).toBeUndefined();
  });
});

describe("history in a scoped vault, and read-only git", () => {
  const id = ["-c", "user.name=T", "-c", "user.email=t@x"];
  const commitAll = (message: string) => {
    git(["add", "-A"], dir);
    git([...id, "commit", "-q", "-m", message], dir);
  };

  it("shows a scope only big-brain's own messages about the note", () => {
    const vault = makeVault();
    vault.createNote({ title: "Release", folder: "notes", body: "one" });
    vault.appendToNote("notes/Release.md", "two");
    // A copy changes only the note, yet its message names a private file.
    fs.mkdirSync(path.join(dir, "private"));
    fs.writeFileSync(path.join(dir, "private/Acquisition.md"), "# Acquisition\n\nthree\n");
    commitAll("add acquisition");
    fs.copyFileSync(path.join(dir, "private/Acquisition.md"), path.join(dir, "notes/Release.md"));
    git(["add", "notes/Release.md"], dir);
    git([...id, "commit", "-q", "-m", "copy private/Acquisition.md to notes/Release.md"], dir);
    // A message made to look like big-brain's, about another note.
    fs.appendFileSync(path.join(dir, "notes/Release.md"), "four\n");
    git(["add", "notes/Release.md"], dir);
    git([...id, "commit", "-q", "-m", "big-brain: edit private/Acquisition.md"], dir);
    const scoped = new Vault(dir, { include: ["notes"], scope: "public" });
    const messages = noteHistory(scoped, "notes/Release.md").versions.map((v) => v.message);
    expect(messages).toEqual([
      "(message hidden from this connection)",
      "(message hidden from this connection)",
      "big-brain: append notes/Release.md",
      "big-brain: create notes/Release.md",
    ]);
    const copy = git(["rev-parse", "HEAD~1"], dir).trim();
    expect(JSON.stringify(noteDiff(scoped, "notes/Release.md", { commit: copy }))).not.toMatch(
      /private/,
    );
    // The whole vault sees every message.
    expect(noteHistory(new Vault(dir), "notes/Release.md").versions[1]!.message).toMatch(
      /Acquisition/,
    );
  });

  it("hides the message of a move in from outside the scope", () => {
    makeVault();
    fs.mkdirSync(path.join(dir, "private"));
    fs.writeFileSync(path.join(dir, "private/Acquisition target.md"), "# Plan\n\nbody\n");
    commitAll("add plan");
    fs.mkdirSync(path.join(dir, "notes"));
    git(["mv", "private/Acquisition target.md", "notes/Plan.md"], dir);
    commitAll("rename Acquisition target to Plan");
    const scoped = new Vault(dir, { include: ["notes"] });
    const [moved] = noteHistory(scoped, "notes/Plan.md").versions;
    expect(moved!.change).toBe("A");
    expect(moved!.previousPath).toBeUndefined();
    expect(moved!.message).toMatch(/^\(message hidden/);
  });

  it("looks at history without rewriting git's index", () => {
    const vault = makeVault();
    vault.createNote({ title: "Plan", folder: "notes", body: "one" });
    const index = path.join(repo, ".git", "index");
    // A new timestamp on a committed, unchanged file: git status would
    // refresh the index and write it back.
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(dir, "notes/Plan.md"), later, later);
    const before = fs.readFileSync(index);
    const beforeStat = fs.statSync(index);
    expect(noteHistory(vault, "notes/Plan.md").uncommitted).toBe(false);
    expect(fs.readFileSync(index).equals(before)).toBe(true);
    expect(fs.statSync(index).mtimeMs).toBe(beforeStat.mtimeMs);
  });
});
