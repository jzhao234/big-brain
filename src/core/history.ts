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

/** The note a reference names, or the note itself when the caller already has it. */
function found(vault: Vault, ref: string | Note): Note {
  vault.refresh();
  if (typeof ref !== "string") return ref;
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
  const prefix = vaultPrefix(vault);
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
  // repository), or outside a scoped vault's folders, is not one of its
  // notes: history stops where the note came in.
  const visible = (repoPath: string) =>
    repoPath.startsWith(prefix) && vault.inScope(inVault(repoPath));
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
  hideForeignMessages(vault, result, visible);
  return result;
}

const HIDDEN_MESSAGE =
  "(message hidden: this commit also changed files outside this connection's folders)";

/**
 * In a scoped vault, a commit message can name what the scope doesn't cover
 * ("move private/Deal.md to notes/Release.md"). A message is kept only when
 * every file its commit changed is inside the scope.
 */
function hideForeignMessages(
  vault: Vault,
  list: Located[],
  visible: (repoPath: string) => boolean,
): void {
  if (vault.include === undefined || list.length === 0) return;
  const commits = [...new Set(list.map((v) => v.commit))];
  let out = "";
  try {
    out = readGit(vault.dir, [
      "log",
      "--no-walk=unsorted",
      "-z",
      // Both sides of a move, not only where the file went.
      "--no-renames",
      "--diff-merges=first-parent",
      `--format=${RECORD}%H`,
      "--name-only",
      ...commits,
    ]);
  } catch {
    // Can't tell which files they changed: hide them all.
  }
  // Each commit, in the order given: a header token, then its paths (the
  // first led by a newline). A header is only ever the next commit expected.
  const foreign = new Set<string>();
  let current: string | undefined;
  let next = 0;
  for (const token of out.split("\0")) {
    if (next < commits.length && token === `${RECORD}${commits[next]}`) {
      current = commits[next++];
      continue;
    }
    const repoPath = token.replace(/^\n/, "");
    if (current !== undefined && repoPath !== "" && !visible(repoPath)) foreign.add(current);
  }
  for (const v of list) {
    if (next < commits.length || foreign.has(v.commit)) v.message = HIDDEN_MESSAGE;
  }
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
export function noteHistory(
  vault: Vault,
  ref: string | Note,
  limit = DEFAULT_HISTORY,
): NoteHistory {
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

/** One line of git output, without its newline (a path may end in a space). */
function line(out: string): string {
  return out.replace(/\r?\n$/, "");
}

/** The repository root, where paths from `git log` are relative to. */
function repoRoot(vault: Vault): string {
  return line(readGit(vault.dir, ["rev-parse", "--show-toplevel"]));
}

/** The vault folder's path inside the repository ("" at its root, else ending in /). */
function vaultPrefix(vault: Vault): string {
  return line(readGit(vault.dir, ["rev-parse", "--show-prefix"]));
}

/** Diff options that never run a configured external program. */
const PLAIN_DIFF = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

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
  ref: string | Note,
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
    const before = version.change === "D" ? Buffer.alloc(0) : blobBytes(vault, version);
    diff = textDiff(before, fs.readFileSync(note.absPath), version.path, note.path);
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

function blobBytes(vault: Vault, version: Located): Buffer {
  return readGitBytes(repoRoot(vault), [
    "cat-file",
    "blob",
    `${version.commit}:${version.repoPath}`,
  ]);
}

/**
 * A unified diff of two versions, by `git diff --no-index` on private
 * temporary copies saved under the note's own paths, so git writes (and
 * quotes, if need be) the headers itself.
 */
function textDiff(before: Buffer, after: Buffer, beforePath: string, afterPath: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "big-brain-diff-"));
  try {
    const a = path.join("a", ...beforePath.split("/"));
    const b = path.join("b", ...afterPath.split("/"));
    for (const [file, bytes] of [
      [a, before],
      [b, after],
    ] as const) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, file), bytes, { mode: 0o600 });
    }
    try {
      return readGit(dir, [
        "diff",
        "--no-index",
        ...PLAIN_DIFF.slice(0, 3),
        "--no-prefix",
        "--",
        a,
        b,
      ]);
    } catch (err) {
      // Exit status 1 means "the files differ"; its output is the diff.
      const status = (err as { status?: unknown }).status;
      const stdout = (err as { stdout?: unknown }).stdout;
      if (status !== 1 || typeof stdout !== "string") throw err;
      return stdout;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export interface RevertSource {
  version: NoteVersion;
  /** The git blob id of the note at that version. */
  blob: string;
  /** Its exact bytes. */
  bytes: Buffer;
}

/** A note as it was right after `commit`, for Vault.revertNote. */
export function versionText(vault: Vault, note: Note, commit: string): RevertSource {
  const version = findVersion(vault, note, commit);
  if (version.change === "D") {
    throw new Error(
      `${version.commit.slice(0, 7)} deleted ${version.path}; pick the version before it`,
    );
  }
  const root = repoRoot(vault);
  const spec = `${version.commit}:${version.repoPath}`;
  return {
    version: publicVersion(version),
    blob: line(readGit(root, ["rev-parse", "--verify", "--quiet", spec])),
    bytes: readGitBytes(root, ["cat-file", "blob", spec]),
  };
}

export interface NoteState {
  /** Blob id in the last commit (HEAD), if it has the note. */
  head?: string;
  /** Blob id staged in the index, if any (none while a merge conflict is open). */
  staged?: string;
  /** Blob id the file on disk would get, through git's own filters (line endings). */
  file: string;
}

/**
 * The note as committed, as staged and as on disk, as git blob ids. Throws
 * when git fails, so a caller can't mistake a failure for "nothing to lose".
 * Comparing the file through git's filters keeps a clean checkout with
 * converted line endings (core.autocrlf) clean.
 */
export function noteState(vault: Vault, note: Note): NoteState {
  const root = repoRoot(vault);
  const repoPath = `${vaultPrefix(vault)}${canonicalNotePath(vault.dir, note.path)}`;
  const id = (spec: string) => {
    try {
      return line(readGit(root, ["rev-parse", "--verify", "--quiet", spec])) || undefined;
    } catch {
      return undefined; // not there
    }
  };
  return {
    head: id(`HEAD:${repoPath}`),
    staged: id(`:0:${repoPath}`),
    file: line(readGit(root, ["hash-object", `--path=${repoPath}`, "--", note.absPath])),
  };
}

/** "abc1234 2026-12-09 Claude Code: big-brain: append life/x.md" */
export function versionLine(v: NoteVersion): string {
  const who = v.committer && v.committer !== v.author ? `${v.committer} for ${v.author}` : v.author;
  const moved = v.previousPath ? ` (moved from ${v.previousPath})` : "";
  return `${v.commit.slice(0, 7)} ${v.date.slice(0, 16).replace("T", " ")} ${who}: ${v.message}${moved}`;
}
