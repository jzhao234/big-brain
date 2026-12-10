/**
 * A note's past, read from git: every write is a commit, so the vault already
 * keeps each version of each note. This module lists those versions, shows
 * what changed, and reads an old version back (Vault.revertNote writes it).
 *
 * Commits are only ever named by hashes git itself printed for this note's
 * history, so a caller's text never reaches git as a revision or an option.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasChanges, isGitRepo, readGit, readGitBytes } from "./git.js";
import type { Note } from "./types.js";
import type { Vault } from "./vault.js";
import { canonicalNotePath } from "./write.js";

/** One commit that touched a note. */
export interface NoteVersion {
  /** Full commit hash. */
  commit: string;
  /** Committer date, ISO 8601. */
  date: string;
  author: string;
  /** Who made the commit: the assistant, for writes made through one. */
  committer: string;
  /** The commit message's first line. */
  message: string;
  /** What the commit did to the note: A added, M modified, R renamed (moved), D deleted. */
  change: string;
  /** The note's vault-relative path in this commit. */
  path: string;
  /** The note's path before this commit, when the commit moved it. */
  previousPath?: string;
}

/** Where a version lives in the repository (paths relative to its root). */
interface Located extends NoteVersion {
  repoPath: string;
  previousRepoPath?: string;
}

export const DEFAULT_HISTORY = 20;
/** How far back a commit named by hash is looked for. */
const MAX_HISTORY = 1000;
export const MAX_DIFF_CHARS = 30_000;

const FIELD = "\x1f";
const RECORD = "\x1e";

function requireGit(vault: Vault): void {
  if (!isGitRepo(vault.dir)) {
    throw new Error(`${vault.dir} is not a git repository, so notes have no history`);
  }
}

function found(vault: Vault, ref: string): Note {
  vault.refresh();
  const note = vault.get(ref);
  if (!note) throw new Error(`Note not found: ${ref}`);
  return note;
}

/** Newest first, following moves (archiving renames a note). */
function versions(vault: Vault, note: Note, limit: number): Located[] {
  requireGit(vault);
  try {
    readGit(vault.dir, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  } catch {
    return []; // no commits yet
  }
  const prefix = readGit(vault.dir, ["rev-parse", "--show-prefix"]).trim();
  const out = readGit(vault.dir, [
    "log",
    "-z",
    "--follow",
    // --follow also looks for copies, and two short notes made from one
    // template are easily 60% alike: a new note would inherit an unrelated
    // note's history (and revert_note could restore that note's text). Only
    // near-identical moves are followed.
    "-M90%",
    // A merge that changed the note (a resolved conflict) is a version too.
    "--diff-merges=first-parent",
    `--max-count=${limit}`,
    `--format=${RECORD}%H${FIELD}%cI${FIELD}%an${FIELD}%cn${FIELD}%s`,
    "--name-status",
    "--",
    canonicalNotePath(vault.dir, note.path),
  ]);
  const inVault = (repoPath: string) =>
    repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : repoPath;
  // A path outside the vault's folder (a vault kept in a subfolder of a
  // repository) is not one of its notes: history stops where the note came in.
  const visible = (repoPath: string) => repoPath.startsWith(prefix);
  const result: Located[] = [];
  // With -z every field ends in NUL, which no path or message can contain:
  // a header (RECORD, then FIELD-separated values), then for a commit that
  // touched the note a newline-led status and one path, or two for a move.
  // Read in that order, so a path holding RECORD or FIELD is still a path.
  const tokens = out.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++]!;
    if (!token.startsWith(RECORD)) continue;
    const [commit = "", date = "", author = "", committerName = "", ...subject] = token
      .slice(RECORD.length)
      .split(FIELD);
    const status = tokens[i]?.startsWith("\n") ? tokens[i]!.slice(1) : undefined;
    if (status === undefined || !/^[A-Z]\d*$/.test(status)) continue; // no change listed
    i++;
    const change = status.charAt(0);
    const twoPaths = change === "R" || change === "C";
    const first = tokens[i++] ?? "";
    const second = twoPaths ? (tokens[i++] ?? "") : undefined;
    const repoPath = second ?? first;
    if (!/^[0-9a-f]{40,64}$/.test(commit) || repoPath === "") continue;
    if (!visible(repoPath)) break;
    const base = {
      commit,
      date,
      author,
      committer: committerName,
      message: subject.join(FIELD),
      path: inVault(repoPath),
      repoPath,
    };
    if (change === "C" || (change === "R" && !visible(first))) {
      // A copy, or a move in from outside: the note began here as far as this
      // vault is concerned. The older history --follow would go on to list
      // belongs to another file, or to a place this vault doesn't cover.
      result.push({ ...base, change: "A" });
      break;
    }
    result.push({
      ...base,
      change,
      ...(change === "R" ? { previousPath: inVault(first), previousRepoPath: first } : {}),
    });
  }
  return result;
}

function publicVersion(v: Located): NoteVersion {
  const { repoPath: _repo, previousRepoPath: _previous, ...rest } = v;
  return rest;
}

export interface NoteHistory {
  note: Note;
  versions: NoteVersion[];
  /** The file on disk differs from its last commit (an edit not yet committed). */
  uncommitted: boolean;
}

/** A note's commits, newest first. */
export function noteHistory(vault: Vault, ref: string, limit = DEFAULT_HISTORY): NoteHistory {
  const note = found(vault, ref);
  const list = versions(vault, note, Math.min(Math.max(1, Math.floor(limit)), MAX_HISTORY));
  return {
    note,
    versions: list.map(publicVersion),
    uncommitted: hasChanges(vault.dir, [canonicalNotePath(vault.dir, note.path)]),
  };
}

/**
 * The version of a note named by a commit hash (or a unique prefix of one,
 * at least 7 characters) from that note's own history.
 */
function findVersion(vault: Vault, note: Note, commit: string): Located {
  const wanted = commit.trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(wanted)) {
    throw new Error(
      `"${commit}" is not a commit hash; use one listed by note_history (7 or more characters)`,
    );
  }
  const matches = versions(vault, note, MAX_HISTORY).filter((v) => v.commit.startsWith(wanted));
  if (matches.length === 0) {
    throw new Error(
      `Commit ${commit} did not change ${note.path}; see note_history for its commits`,
    );
  }
  if (matches.length > 1) {
    throw new Error(`Commit ${commit} is ambiguous; give more of the hash`);
  }
  return matches[0]!;
}

/** The repository root, where paths from `git log` are relative to. */
function repoRoot(vault: Vault): string {
  return readGit(vault.dir, ["rev-parse", "--show-toplevel"]).trim();
}

/** Diff options that never run a configured external program. */
const PLAIN_DIFF = ["--no-color", "--no-ext-diff", "--no-textconv"];

export interface NoteDiff {
  note: Note;
  /** The commit the diff is about, or compared from. */
  version: NoteVersion;
  /** "commit": what that commit changed; "since": that version against the file now. */
  mode: "commit" | "since";
  diff: string;
  /** The diff was longer than MAX_DIFF_CHARS and was cut. */
  truncated: boolean;
}

/**
 * What one commit changed in a note (`commit`, default its latest), or how
 * the note differs now from the version at `since` (uncommitted edits too).
 */
export function noteDiff(
  vault: Vault,
  ref: string,
  opts: { commit?: string; since?: string } = {},
): NoteDiff {
  if (opts.commit !== undefined && opts.since !== undefined) {
    throw new Error("Give commit or since, not both");
  }
  const note = found(vault, ref);
  let version: Located;
  if (opts.commit !== undefined || opts.since !== undefined) {
    version = findVersion(vault, note, (opts.commit ?? opts.since)!);
  } else {
    const latest = versions(vault, note, 1)[0];
    if (!latest) throw new Error(`${note.path} has no commits yet`);
    version = latest;
  }
  let diff: string;
  if (opts.since !== undefined) {
    // The two texts themselves, not two paths in two trees: a moved note's
    // old path may hold a different note by now, which must not show up.
    const before = version.change === "D" ? "" : blobText(vault, version);
    diff = textDiff(before, fs.readFileSync(note.absPath, "utf8"), version.path, note.path);
  } else {
    const paths = [version.previousRepoPath, version.repoPath].filter(
      (p): p is string => p !== undefined,
    );
    diff = readGit(repoRoot(vault), [
      "show",
      ...PLAIN_DIFF,
      "-M90%",
      "--diff-merges=first-parent",
      "--format=",
      version.commit,
      "--",
      ...paths,
    ]);
  }
  const truncated = diff.length > MAX_DIFF_CHARS;
  return {
    note,
    version: publicVersion(version),
    mode: opts.since !== undefined ? "since" : "commit",
    diff: truncated ? diff.slice(0, MAX_DIFF_CHARS) : diff,
    truncated,
  };
}

function blobText(vault: Vault, version: Located): string {
  return readGit(repoRoot(vault), ["cat-file", "blob", `${version.commit}:${version.repoPath}`]);
}

/**
 * A unified diff of two texts, by `git diff --no-index` on two private
 * temporary files, labelled with the note's paths.
 */
function textDiff(before: string, after: string, beforePath: string, afterPath: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "big-brain-diff-"));
  try {
    fs.writeFileSync(path.join(dir, "a"), before, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, "b"), after, { mode: 0o600 });
    let out: string;
    try {
      out = readGit(dir, ["diff", "--no-index", ...PLAIN_DIFF, "--", "a", "b"]);
    } catch (err) {
      // Exit status 1 means "the files differ"; its output is the diff.
      const status = (err as { status?: unknown }).status;
      const stdout = (err as { stdout?: unknown }).stdout;
      if (status !== 1 || typeof stdout !== "string") throw err;
      out = stdout;
    }
    const lines = out.split("\n");
    const firstHunk = lines.findIndex((l) => l.startsWith("@@"));
    const head = firstHunk === -1 ? lines.length : firstHunk;
    for (let i = 0; i < head; i++) {
      const line = lines[i]!;
      if (line.startsWith("diff --git ")) lines[i] = `diff --git a/${beforePath} b/${afterPath}`;
      else if (line === "--- a/a") lines[i] = `--- a/${beforePath}`;
      else if (line === "+++ b/b") lines[i] = `+++ b/${afterPath}`;
    }
    return lines.join("\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A note's full text as it was right after `commit`, for Vault.revertNote. */
export function versionText(
  vault: Vault,
  note: Note,
  commit: string,
): { version: NoteVersion; text: string } {
  const version = findVersion(vault, note, commit);
  if (version.change === "D") {
    throw new Error(
      `${version.commit.slice(0, 7)} deleted ${version.path}; pick the version before it`,
    );
  }
  return { version: publicVersion(version), text: blobText(vault, version) };
}

/**
 * The note's bytes as last committed (HEAD), or undefined when HEAD doesn't
 * have it. Compared with the file itself, so an edit hidden from `git
 * status` (assume-unchanged, skip-worktree) still counts. Throws when git
 * fails, so a caller can't mistake a failure for "nothing to lose".
 */
export function committedBytes(vault: Vault, note: Note): Buffer | undefined {
  const prefix = readGit(vault.dir, ["rev-parse", "--show-prefix"]).trim();
  const spec = `HEAD:${prefix}${canonicalNotePath(vault.dir, note.path)}`;
  try {
    readGit(repoRoot(vault), ["rev-parse", "--verify", "--quiet", `${spec}`]);
  } catch {
    return undefined;
  }
  return readGitBytes(repoRoot(vault), ["cat-file", "blob", spec]);
}

/** "abc1234 2026-12-09 Claude Code: big-brain: append life/x.md" */
export function versionLine(v: NoteVersion): string {
  const who = v.committer && v.committer !== v.author ? `${v.committer} for ${v.author}` : v.author;
  const moved = v.previousPath ? ` (moved from ${v.previousPath})` : "";
  return `${v.commit.slice(0, 7)} ${v.date.slice(0, 16).replace("T", " ")} ${who}: ${v.message}${moved}`;
}
