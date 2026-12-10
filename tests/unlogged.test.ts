import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initVault } from "../src/core/scaffold.js";
import { reminder, stopHookDecision, transcriptStart, unloggedWork } from "../src/core/unlogged.js";
import { Vault } from "../src/core/vault.js";

let root: string;
let vaultDir: string;
let repo: string;
let stateFile: string;
const now = new Date();
const ago = (minutes: number) => Math.floor(now.getTime() / 1000) - minutes * 60;

function git(args: string[], env: Record<string, string> = {}, cwd = repo): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
}

/** A commit at `when` (epoch seconds), by the repo's user unless `email` says otherwise. */
function commit(subject: string, when: number, email = "me@example.com"): string {
  fs.appendFileSync(path.join(repo, "log.txt"), `${subject}\n`);
  git(["add", "-A"]);
  const date = `@${when} +0000`;
  git(["-c", `user.email=${email}`, "-c", "user.name=Someone", "commit", "-q", "-m", subject], {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
  return git(["rev-parse", "HEAD"]).trim();
}

function owningNote(rel = "projects/Widget.md", repos = "[acme/widget]"): string {
  const file = path.join(vaultDir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\ntype: project\nrepos: ${repos}\n---\n\n## Log\n`);
  return file;
}

function touch(file: string, when: number): void {
  fs.utimesSync(file, when, when);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bb-unlogged-"));
  vaultDir = path.join(root, "vault");
  repo = path.join(root, "widget");
  stateFile = path.join(root, "state", "stop-hook.json");
  initVault(vaultDir, { name: "Unlogged" });
  fs.mkdirSync(repo);
  git(["init", "-q"]);
  git(["config", "user.email", "me@example.com"]);
  git(["config", "user.name", "Me"]);
  git(["remote", "add", "origin", "git@github.com:Acme/widget.git"]);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("unloggedWork", () => {
  it("lists commits newer than the owning note's last change, newest first", () => {
    const note = owningNote();
    touch(note, ago(120));
    commit("old work", ago(180));
    const first = commit("fix: one", ago(60));
    const second = commit("feat: two", ago(30));
    const work = unloggedWork(new Vault(vaultDir), { cwd: repo, since: new Date(0), now })!;
    expect(work.repo).toBe("acme/widget");
    expect(work.note?.path).toBe("projects/Widget.md");
    expect(work.commits.map((c) => c.hash)).toEqual([second, first]);

    touch(note, ago(10));
    expect(
      unloggedWork(new Vault(vaultDir), { cwd: repo, since: new Date(0), now }),
    ).toBeUndefined();
  });

  it("leaves out merges, other people's commits, and anything before the session or a day ago", () => {
    touch(owningNote(), ago(3000));
    commit("two days ago", ago(48 * 60));
    commit("before the session", ago(90));
    commit("someone else", ago(20), "other@example.com");
    const mine = commit("mine", ago(15));
    git(["checkout", "-q", "-b", "side"]);
    commit("on a branch", ago(12));
    git(["checkout", "-q", "-"]);
    git(["-c", "user.email=me@example.com", "merge", "-q", "--no-ff", "-m", "merge side", "side"], {
      GIT_COMMITTER_DATE: `@${ago(5)} +0000`,
      GIT_AUTHOR_DATE: `@${ago(5)} +0000`,
    });
    const work = unloggedWork(new Vault(vaultDir), {
      cwd: repo,
      since: new Date(ago(60) * 1000),
      now,
    })!;
    expect(work.commits.map((c) => c.subject)).toEqual(["on a branch", "mine"]);
    expect(work.commits.map((c) => c.hash)).toContain(mine);
  });

  it("points at the daily note when no single note owns the repository", () => {
    commit("work", ago(5));
    const unowned = unloggedWork(new Vault(vaultDir), { cwd: repo, since: new Date(0), now })!;
    expect(unowned.note).toBeUndefined();
    expect(unowned.daily).toMatch(/^daily\/\d{4}-\d{2}-\d{2}\.md$/);
    expect(reminder(unowned)).toContain("no note lists acme/widget under repos:");
    expect(reminder(unowned)).toContain("daily_log");

    touch(owningNote("projects/A.md"), ago(100));
    touch(owningNote("projects/B.md"), ago(100));
    const tied = unloggedWork(new Vault(vaultDir), { cwd: repo, since: new Date(0), now })!;
    expect(tied.owners?.map((n) => n.path).sort()).toEqual(["projects/A.md", "projects/B.md"]);
    expect(reminder(tied)).toContain("several notes list acme/widget");
  });

  it("stays quiet outside a repository and in the vault's own", () => {
    const vault = new Vault(vaultDir);
    expect(unloggedWork(vault, { cwd: root, since: new Date(0), now })).toBeUndefined();
    git(["init", "-q"], {}, vaultDir);
    git(["config", "user.email", "me@example.com"], {}, vaultDir);
    fs.writeFileSync(path.join(vaultDir, "x.md"), "x\n");
    git(["add", "-A"], {}, vaultDir);
    git(["-c", "user.name=Me", "commit", "-q", "-m", "vault work"], {}, vaultDir);
    expect(unloggedWork(vault, { cwd: vaultDir, since: new Date(0), now })).toBeUndefined();
  });
});

describe("the Stop hook", () => {
  function transcript(startedMinutesAgo: number): string {
    const file = path.join(root, "t.jsonl");
    const ts = new Date(ago(startedMinutesAgo) * 1000).toISOString();
    fs.writeFileSync(
      file,
      `{"type":"mode","mode":"normal"}\n{"type":"user","timestamp":"${ts}"}\n{"type":"x","timestamp":"2000-01-01T00:00:00Z"}\n`,
    );
    return file;
  }

  const decide = (input: Record<string, unknown>) =>
    stopHookDecision(input, () => new Vault(vaultDir), { stateFile, now });

  it("asks once per batch of new commits, naming the note and the commits", () => {
    touch(owningNote(), ago(120));
    const hash = commit("feat: ship it", ago(30));
    const input = { session_id: "s1", cwd: repo, transcript_path: transcript(60) };

    const first = JSON.parse(decide(input)!);
    expect(first.decision).toBe("block");
    expect(first.reason).toContain(`${hash.slice(0, 7)} feat: ship it`);
    expect(first.reason).toContain("Widget (projects/Widget.md)");
    expect(first.reason).toContain("append_note");

    expect(decide(input)).toBeUndefined(); // already reminded about these
    expect(decide({ ...input, session_id: "s2" })).toBeDefined(); // another session

    commit("fix: follow-up", ago(10));
    expect(decide(input)).toBeDefined();
  });

  it("lets the agent stop when continuing already, logged, or before the work began", () => {
    const note = owningNote();
    touch(note, ago(120));
    commit("work", ago(30));
    expect(decide({ session_id: "a", cwd: repo, stop_hook_active: true })).toBeUndefined();
    expect(decide({ session_id: "b", cwd: repo, transcript_path: transcript(20) })).toBeUndefined();
    touch(note, ago(5));
    expect(decide({ session_id: "c", cwd: repo, transcript_path: transcript(60) })).toBeUndefined();
  });

  it("never throws, whatever goes wrong", () => {
    commit("work", ago(5));
    const broken = stopHookDecision(
      { session_id: "x", cwd: repo },
      () => {
        throw new Error("no vault");
      },
      { stateFile, now },
    );
    expect(broken).toBeUndefined();
    expect(decide({ cwd: 42, transcript_path: ["nope"] })).toBeUndefined();
    expect(decide({ cwd: path.join(root, "missing") })).toBeUndefined();
  });

  it("reads the session start from the transcript's first timestamp", () => {
    const file = transcript(45);
    expect(transcriptStart(file)?.getTime()).toBe(ago(45) * 1000);
    expect(transcriptStart(path.join(root, "none.jsonl"))).toBeUndefined();
    expect(transcriptStart(undefined)).toBeUndefined();
  });
});
