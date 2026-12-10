/**
 * Work an agent did in a repository that the vault hasn't recorded yet: the
 * commits made since the repository's owning note (or, when no note owns it,
 * today's daily note) last changed. It drives a Stop hook that reminds an
 * agent, once per batch of new commits, to log them before it finishes.
 *
 * Only facts git already has are used (commit subjects, times); the session's
 * transcript is read for its start time and nothing else, and nothing is
 * written to the vault here. The agent decides what is worth a Log line.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitRepo, noteRepos, sameRepo } from "./context.js";
import type { Note } from "./types.js";
import { todayISO } from "./util.js";
import type { Vault } from "./vault.js";
import { atomicWriteFile } from "./write.js";

export interface Commit {
  hash: string;
  subject: string;
  /** Committer time, seconds since the epoch. */
  time: number;
}

export interface UnloggedWork {
  /** owner/repo, or the folder name of a repository with no remote. */
  repo: string;
  /** Newest first. */
  commits: Commit[];
  /** The one note whose `repos:` lists the repository. */
  note?: Note;
  /** Several notes list the repository, so none was chosen. */
  owners?: Note[];
  /** Today's daily note path, where unowned work is logged. */
  daily: string;
}

const GIT_TIMEOUT_MS = 3_000;
/** Commits older than this are not news to anyone, however long the session. */
export const LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Commits listed in a reminder; the rest are counted. */
const SHOWN = 5;

function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: GIT_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  } catch {
    return undefined;
  }
}

/** The repository's top-level folder, as a real path. */
export function repoRoot(cwd: string): string | undefined {
  const root = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!root) return undefined;
  try {
    return fs.realpathSync(root);
  } catch {
    return undefined;
  }
}

/**
 * Commits on the repository's local branches since `since`, by its
 * configured user, newest first. Merges are left out (a pull is not work),
 * and so are other people's commits a pull brought in.
 */
export function recentCommits(root: string, since: Date): Commit[] {
  const email = git(root, ["config", "user.email"]);
  if (!email) return [];
  const out = git(root, [
    "log",
    "--branches",
    "--no-merges",
    "--fixed-strings",
    `--author=<${email}>`,
    `--since=${since.toISOString().replace(/\.\d{3}Z$/, "Z")}`,
    "--format=%H%x1f%ct%x1f%s",
  ]);
  if (!out) return [];
  const floor = Math.floor(since.getTime() / 1000);
  return out
    .split("\n")
    .map((line) => {
      const [hash = "", time = "", subject = ""] = line.split("\x1f");
      return { hash, subject, time: Number(time) };
    })
    .filter((c) => /^[0-9a-f]{40,64}$/.test(c.hash) && c.time >= floor);
}

function modifiedMs(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * The commits in `cwd`'s repository since `since` (never more than a day
 * back) that are newer than the last change to the note that should record
 * them. Undefined when there are none, `cwd` isn't in a repository, or the
 * repository is the vault's own (its commits are its record).
 */
export function unloggedWork(
  vault: Vault,
  opts: { cwd: string; since: Date; now?: Date },
): UnloggedWork | undefined {
  const root = repoRoot(opts.cwd);
  if (!root) return undefined;
  const vaultRoot = repoRoot(vault.dir) ?? safeRealpath(vault.dir);
  if (root === vaultRoot || isInside(root, safeRealpath(vault.dir))) return undefined;
  const now = (opts.now ?? new Date()).getTime();
  const since = new Date(Math.max(opts.since.getTime(), now - LOOKBACK_MS));
  const commits = recentCommits(root, since);
  if (commits.length === 0) return undefined;

  const remote = gitRepo(root);
  const owners = remote
    ? vault.notes().filter((n) => noteRepos(n, "repos").some((r) => sameRepo(r, remote)))
    : [];
  const note = owners.length === 1 ? owners[0] : undefined;
  const folder = vault.config.folders.daily;
  const daily = folder === "" ? `${todayISO()}.md` : `${folder}/${todayISO()}.md`;
  const recordedAt = modifiedMs(note ? note.absPath : path.join(vault.dir, daily));
  const unlogged = commits.filter((c) => c.time * 1000 > recordedAt);
  if (unlogged.length === 0) return undefined;
  return {
    repo: remote?.path ?? path.basename(root),
    commits: unlogged,
    ...(note ? { note } : {}),
    ...(owners.length > 1 ? { owners } : {}),
    daily,
  };
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** What the agent is asked to do about the work, in a sentence or three. */
export function reminder(work: UnloggedWork): string {
  const n = work.commits.length;
  const listed = work.commits
    .slice(0, SHOWN)
    .map((c) => `${c.hash.slice(0, 7)} ${c.subject}`)
    .join("; ");
  const more = n > SHOWN ? `; and ${n - SHOWN} more` : "";
  const what = `This session committed in ${work.repo} (${n} commit${n === 1 ? "" : "s"}: ${listed}${more})`;
  if (work.note) {
    return `${what}, and ${work.note.title} (${work.note.path}) hasn't changed since. If this is worth remembering beyond git, add one dated line under its Log heading with append_note, and update its Summary if the state changed. If it isn't, or you already recorded it elsewhere, just finish.`;
  }
  const why = work.owners
    ? `several notes list ${work.repo} under repos: (${work.owners.map((o) => o.path).join(", ")}), so none was picked`
    : `no note lists ${work.repo} under repos:`;
  return `${what}, and ${why}. If this is worth remembering beyond git, log it with daily_log (or on the note it belongs to). If it isn't, or you already recorded it elsewhere, just finish.`;
}

/**
 * When a Claude Code session began: the first timestamp in its transcript.
 * Read from the first lines only; undefined when the file or field is missing.
 */
export function transcriptStart(file: string | undefined): Date | undefined {
  if (!file) return undefined;
  let head: string;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(256 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      head = buf.subarray(0, n).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  for (const line of head.split("\n").slice(0, 200)) {
    try {
      const entry: unknown = JSON.parse(line);
      const ts =
        entry && typeof entry === "object"
          ? (entry as { timestamp?: unknown }).timestamp
          : undefined;
      if (typeof ts === "string") {
        const date = new Date(ts);
        if (!Number.isNaN(date.getTime())) return date;
      }
    } catch {
      // a partial last line, or not JSON
    }
  }
  return undefined;
}

/** Where reminders already given are remembered, per session. */
export function defaultStateFile(): string {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(base, "big-brain", "stop-hook.json");
}

const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type ReminderState = Record<string, { commit: string; at: number }>;

function readState(file: string): ReminderState {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as ReminderState)
      : {};
  } catch {
    return {};
  }
}

/**
 * Whether this session was already reminded about this newest commit. If
 * not, record that it now is, and drop sessions not seen for a week.
 */
export function remindOnce(
  file: string,
  session: string,
  newest: string,
  now = Date.now(),
): boolean {
  const state = readState(file);
  if (Object.hasOwn(state, session) && state[session]?.commit === newest) return false;
  const kept: ReminderState = {};
  for (const [id, entry] of Object.entries(state)) {
    if (entry && typeof entry.at === "number" && now - entry.at < STATE_TTL_MS) kept[id] = entry;
  }
  kept[session] = { commit: newest, at: now };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFile(file, JSON.stringify(kept));
  return true;
}

/** What a Claude Code Stop hook receives on stdin (the fields used here). */
export interface StopHookInput {
  session_id?: unknown;
  transcript_path?: unknown;
  cwd?: unknown;
  stop_hook_active?: unknown;
}

/**
 * The Stop hook's answer: a JSON line that keeps the agent going with a
 * reminder, or undefined to let it stop. Never throws: a broken check must
 * not hold up the agent, so every failure means "let it stop".
 */
export function stopHookDecision(
  input: StopHookInput,
  openVault: () => Vault,
  opts: { stateFile?: string; now?: Date } = {},
): string | undefined {
  try {
    // Claude is already continuing because of a Stop hook: let it finish.
    if (input.stop_hook_active === true) return undefined;
    const cwd = typeof input.cwd === "string" && input.cwd !== "" ? input.cwd : process.cwd();
    const now = opts.now ?? new Date();
    const transcript =
      typeof input.transcript_path === "string" ? input.transcript_path : undefined;
    const since = transcriptStart(transcript) ?? new Date(now.getTime() - LOOKBACK_MS);
    // Cheap checks first: most stops come after turns with no new commits.
    const root = repoRoot(cwd);
    if (!root) return undefined;
    const floor = new Date(Math.max(since.getTime(), now.getTime() - LOOKBACK_MS));
    if (recentCommits(root, floor).length === 0) return undefined;
    const work = unloggedWork(openVault(), { cwd, since, now });
    if (!work) return undefined;
    const session =
      typeof input.session_id === "string" && input.session_id !== ""
        ? input.session_id.slice(0, 200)
        : "unknown";
    if (
      !remindOnce(
        opts.stateFile ?? defaultStateFile(),
        session,
        work.commits[0]!.hash,
        now.getTime(),
      )
    ) {
      return undefined;
    }
    return JSON.stringify({ decision: "block", reason: reminder(work) });
  } catch (err) {
    console.error(`big-brain unlogged: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
