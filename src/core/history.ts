/**
 * A note's past, read from git: every write is a commit, so the vault already
 * keeps each version of each note. This module lists those versions, shows
 * what changed, and reads an old version back (Vault.revertNote writes it).
 *
 * Commits are only ever named by hashes git itself printed for this note's
 * history, so a caller's text never reaches git as a revision or an option.
 */
import { hasChanges, isGitRepo, readGit } from "./git.js";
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
    `--max-count=${limit}`,
    `--format=${RECORD}%H${FIELD}%cI${FIELD}%an${FIELD}%cn${FIELD}%s`,
    "--name-status",
    "--",
    canonicalNotePath(vault.dir, note.path),
  ]);
  const inVault = (repoPath: string) =>
    repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : repoPath;
  const result: Located[] = [];
  // Each record: the header, NUL, a newline, then status and path(s), each
  // ended by NUL. -z keeps paths with quotes or tabs unescaped.
  for (const record of out.split(RECORD).slice(1)) {
    const [header = "", ...rest] = record.split("\0");
    const [commit = "", date = "", author = "", committerName = "", message = ""] =
      header.split(FIELD);
    const fields = rest.map((f) => f.replace(/^\n/, "")).filter((f) => f !== "");
    const status = fields[0] ?? "";
    const change = status.charAt(0);
    const moved = (change === "R" || change === "C") && fields.length >= 3;
    const repoPath = moved ? fields[2]! : (fields[1] ?? "");
    if (!/^[0-9a-f]{40,64}$/.test(commit) || repoPath === "") continue;
    if (change === "C") {
      // A copy: the note began here, as a copy of another file whose older
      // history --follow would go on to list. That history is not this note's.
      result.push({
        commit,
        date,
        author,
        committer: committerName,
        message,
        change: "A",
        path: inVault(repoPath),
        repoPath,
      });
      break;
    }
    const previousRepoPath = moved ? fields[1] : undefined;
    result.push({
      commit,
      date,
      author,
      committer: committerName,
      message,
      change,
      path: inVault(repoPath),
      repoPath,
      ...(previousRepoPath !== undefined
        ? { previousPath: inVault(previousRepoPath), previousRepoPath }
        : {}),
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
const PLAIN_DIFF = ["--no-color", "--no-ext-diff", "--no-textconv", "-M"];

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
  const root = repoRoot(vault);
  let diff: string;
  if (opts.since !== undefined) {
    const prefix = readGit(vault.dir, ["rev-parse", "--show-prefix"]).trim();
    const current = `${prefix}${canonicalNotePath(vault.dir, note.path)}`;
    const paths = [...new Set([version.repoPath, current])];
    diff = readGit(root, ["diff", ...PLAIN_DIFF, version.commit, "--", ...paths]);
  } else {
    const paths = [version.previousRepoPath, version.repoPath].filter(
      (p): p is string => p !== undefined,
    );
    diff = readGit(root, ["show", ...PLAIN_DIFF, "--format=", version.commit, "--", ...paths]);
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
  const text = readGit(repoRoot(vault), [
    "cat-file",
    "blob",
    `${version.commit}:${version.repoPath}`,
  ]);
  return { version: publicVersion(version), text };
}

/** "abc1234 2026-12-09 Claude Code: big-brain: append life/x.md" */
export function versionLine(v: NoteVersion): string {
  const who = v.committer && v.committer !== v.author ? `${v.committer} for ${v.author}` : v.author;
  const moved = v.previousPath ? ` (moved from ${v.previousPath})` : "";
  return `${v.commit.slice(0, 7)} ${v.date.slice(0, 16).replace("T", " ")} ${who}: ${v.message}${moved}`;
}
