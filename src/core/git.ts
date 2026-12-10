import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { GitConfig } from "./types.js";

const LOCAL_GIT_TIMEOUT_MS = 10_000;
const PUSH_TIMEOUT_MS = 120_000;

function git(
  vaultDir: string,
  args: string[],
  timeout = LOCAL_GIT_TIMEOUT_MS,
  env: Record<string, string> = {},
  input?: string,
): string {
  return execFileSync("git", args, {
    cwd: vaultDir,
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    input,
    timeout,
    // History can be long: a note's full log or a large diff must not hit
    // the default 1 MB output cap.
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
  });
}

/**
 * Settings that would change the shape of output parsed here: paths made
 * relative to the current folder (diff.relative), signature lines and the
 * root commit in log output, the log's text encoding, diff path prefixes,
 * and color codes.
 */
const STABLE_OUTPUT = [
  "diff.relative=false",
  "diff.noprefix=false",
  "diff.mnemonicPrefix=false",
  "log.showSignature=false",
  "log.showRoot=true",
  "i18n.logOutputEncoding=UTF-8",
  "color.ui=never",
].flatMap((setting) => ["-c", setting]);

/**
 * Run a read-only git command in the vault with every pathspec taken
 * literally (a note named `a*b.md` is that file, not a pattern). Throws on
 * failure; callers decide what a failure means.
 */
export function readGit(vaultDir: string, args: string[]): string {
  return git(vaultDir, [...STABLE_OUTPUT, ...args], LOCAL_GIT_TIMEOUT_MS, {
    GIT_LITERAL_PATHSPECS: "1",
  });
}

/** readGit, returning the exact bytes (a file's content from `cat-file`). */
export function readGitBytes(vaultDir: string, args: string[]): Buffer {
  return execFileSync("git", [...STABLE_OUTPUT, ...args], {
    cwd: vaultDir,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: LOCAL_GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" },
  });
}

const committer = new AsyncLocalStorage<string>();

/**
 * Run `fn` with the commits it makes credited to `name` as their committer,
 * so `git log --format=%cn` shows which assistant made each change. The
 * author stays the vault's owner: the assistant acts for them. A committer
 * set in the environment wins (a scheduled review tags its own commits that
 * way), and so does running without a name.
 */
export function commitAs<T>(name: string | undefined, fn: () => T): T {
  return name ? committer.run(name, fn) : fn();
}

export function isGitRepo(vaultDir: string): boolean {
  try {
    return git(vaultDir, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch {
    return false;
  }
}

/**
 * Paths per git command line. A batch (an import) can name thousands of
 * files; one command line holding them all can pass the system's argument
 * limit, so long lists go in chunks, or on stdin where git accepts them.
 */
const PATHS_PER_COMMAND = 200;

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += PATHS_PER_COMMAND) {
    out.push(items.slice(i, i + PATHS_PER_COMMAND));
  }
  return out;
}

export function hasChanges(vaultDir: string, paths: string[]): boolean {
  try {
    // --no-optional-locks: a status check never rewrites the index, so
    // looking at a note (its history, vault health) writes nothing.
    return chunks(paths).some(
      (part) =>
        git(vaultDir, [
          "--no-optional-locks",
          "status",
          "--porcelain",
          "--",
          ...literalPathspecs(part),
        ]).trim() !== "",
    );
  } catch {
    return false;
  }
}

function literalPathspecs(paths: string[]): string[] {
  return paths.map((p) => `:(literal)${p}`);
}

/**
 * The paths git can stage: present on disk or tracked. A note that was never
 * committed and has just been moved (archived) is neither, and naming it
 * would fail the whole `git add` on an unmatched pathspec.
 */
function stageablePaths(vaultDir: string, paths: string[]): string[] {
  const tracked = new Set(
    chunks(paths).flatMap((part) =>
      git(vaultDir, ["ls-files", "-z", "--", ...literalPathspecs(part)])
        .split("\0")
        .filter(Boolean),
    ),
  );
  return paths.filter((p) => tracked.has(p) || fs.existsSync(path.join(vaultDir, p)));
}

/**
 * Commit (and optionally push) only the paths touched by a vault write.
 *
 * Best-effort by design: if the vault isn't a git repo, has nothing to commit,
 * or git errors for any reason, this returns quietly (logging a one-line warning
 * to stderr for real failures). A save has ALREADY happened on disk by the time
 * this runs — git is durability, never a gate. It must not throw.
 *
 * `git commit --only` keeps unrelated staged, unstaged, and untracked work out
 * of the commit. Pre-existing edits within a touched file are necessarily
 * included because git commits files, not ownership of individual hunks.
 */
export function autoCommit(
  vaultDir: string,
  message: string,
  cfg: GitConfig,
  touchedPaths: string[] = [],
  /** For a large batch: how long `add` and `commit` may take (default 10 s). */
  timeoutMs = LOCAL_GIT_TIMEOUT_MS,
): void {
  if (!cfg.autoCommit) return;
  const paths = [...new Set(touchedPaths.filter((p) => p.trim() !== ""))];
  if (paths.length === 0) return;
  try {
    if (!isGitRepo(vaultDir)) return;
    if (!hasChanges(vaultDir, paths)) return;

    const identity: string[] = [];
    if (cfg.authorName && cfg.authorEmail) {
      identity.push("-c", `user.name=${cfg.authorName}`, "-c", `user.email=${cfg.authorEmail}`);
    }

    const pathspecs = literalPathspecs(stageablePaths(vaultDir, paths));
    if (pathspecs.length === 0) return;
    // A long list goes to git on stdin (NUL-separated, magic prefixes kept).
    const viaStdin = pathspecs.length > PATHS_PER_COMMAND;
    const pathArgs = viaStdin
      ? ["--pathspec-from-file=-", "--pathspec-file-nul"]
      : ["--", ...pathspecs];
    const input = viaStdin ? pathspecs.join("\0") : undefined;
    // Retried one step at a time: once `add` has staged an archive move, the
    // source path is gone from both index and worktree, so re-running `add`
    // after a locked commit would fail on an unmatched pathspec.
    retryWhileLocked(() => git(vaultDir, ["add", "-A", ...pathArgs], timeoutMs, {}, input));
    const agent = committer.getStore();
    const env: Record<string, string> =
      agent && !process.env.GIT_COMMITTER_NAME ? { GIT_COMMITTER_NAME: agent } : {};
    retryWhileLocked(() =>
      git(
        vaultDir,
        [...identity, "commit", "-q", "-m", message, "--only", ...pathArgs],
        timeoutMs,
        env,
        input,
      ),
    );

    if (cfg.autoPush) pushInBackground(vaultDir);
  } catch (err) {
    warn(`auto-commit skipped: ${errText(err)}`);
  }
}

const LOCK_RETRY_DELAYS_MS = [100, 250, 500, 1000];

/**
 * Run a git step, retrying while another git process holds the index lock
 * (a concurrent commit from a second agent, an editor's git plugin). Without
 * this, the second of two simultaneous writes left its note uncommitted.
 * Git takes the lock before changing anything, so a locked step did nothing
 * and can simply run again.
 */
function retryWhileLocked(step: () => unknown): void {
  for (let attempt = 0; ; attempt++) {
    try {
      step();
      return;
    } catch (err) {
      const delay = LOCK_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !errText(err).includes("index.lock")) throw err;
      sleepSync(delay);
    }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Files under the vault with uncommitted changes (modified, staged, or
 * untracked), as repository-relative paths (the vault may be a subfolder of
 * its repository). Empty when the vault isn't a git repo or git fails.
 */
/**
 * The vault folder's path inside its repository ("" at the root, else ending
 * in "/"), or undefined when git can't say.
 */
export function repoPrefix(vaultDir: string): string | undefined {
  try {
    return readGit(vaultDir, ["rev-parse", "--show-prefix"]).replace(/\r?\n$/, "");
  } catch {
    return undefined;
  }
}

export function uncommittedFiles(vaultDir: string): string[] {
  let out: string;
  try {
    if (!isGitRepo(vaultDir)) return [];
    out = git(vaultDir, [
      "--no-optional-locks",
      "status",
      "--porcelain",
      "-z",
      "--untracked-files=all",
      "--",
      ".",
    ]);
  } catch {
    return [];
  }
  const fields = out.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    // Renames and copies carry the original path as an extra field.
    if (/^[RC]|^.[RC]/.test(entry)) i++;
  }
  return paths;
}

/**
 * When each line of a vault file last changed, by 0-based file line, from
 * `git blame` (committer time in ms; lines not committed yet read as now).
 * Undefined when the vault isn't a git repo, the file isn't tracked, or git
 * fails.
 */
export function lineChangeTimes(vaultDir: string, relPath: string): number[] | undefined {
  try {
    return parseBlame(git(vaultDir, BLAME_ARGS(relPath)));
  } catch {
    return undefined;
  }
}

// blame takes a plain path after --, not a pathspec.
const BLAME_ARGS = (relPath: string) => ["blame", "--porcelain", "--", relPath];

/**
 * lineChangeTimes without blocking: a server can answer other requests
 * while git dates every line of a note.
 */
export function lineChangeTimesAsync(
  vaultDir: string,
  relPath: string,
): Promise<number[] | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      BLAME_ARGS(relPath),
      {
        cwd: vaultDir,
        encoding: "utf8",
        timeout: LOCAL_GIT_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (err, stdout) => resolve(err ? undefined : parseBlame(stdout)),
    );
  });
}

function parseBlame(out: string): number[] {
  // Porcelain output: a `<sha> <orig-line> <final-line>` header per line, the
  // commit's details (including committer-time) the first time each sha
  // appears, then the line's content prefixed with a tab.
  // Uncommitted lines carry the all-zero sha.
  const now = Date.now();
  const commitTimes = new Map<string, number>();
  const times: number[] = [];
  let sha = "";
  let line = -1;
  for (const row of out.split("\n")) {
    if (row.startsWith("\t")) {
      times[line] = /^0+$/.test(sha) ? now : (commitTimes.get(sha) ?? now);
      continue;
    }
    const header = /^([0-9a-f]{40}) \d+ (\d+)/.exec(row);
    if (header) {
      sha = header[1]!;
      line = Number(header[2]) - 1;
    } else if (row.startsWith("committer-time ")) {
      commitTimes.set(sha, Number(row.slice("committer-time ".length)) * 1000);
    }
  }
  return times;
}

/** Per vault: the push in flight, and whether another commit landed meanwhile. */
const pushes = new Map<string, { done: Promise<void>; again: boolean }>();

/**
 * Push without blocking the caller. A synchronous push held the event loop
 * for up to its timeout, which on the MCP servers stalled every other request
 * behind one slow or offline network. Pushes are coalesced per vault: while
 * one runs, later commits just mark that one more push is needed. The child
 * is detached, so a CLI process can exit and the push still completes.
 */
function pushInBackground(vaultDir: string): void {
  const running = pushes.get(vaultDir);
  if (running) {
    running.again = true;
    return;
  }
  const state = { done: Promise.resolve(), again: false };
  const once = (): Promise<void> =>
    new Promise((resolve) => {
      const child = spawn("git", ["push", "-q"], {
        cwd: vaultDir,
        detached: true,
        stdio: "ignore",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      child.unref();
      // Not spawn's `timeout` option: its timer is referenced and would keep a
      // CLI process alive until the push ends. This one only applies while
      // this process is still running anyway.
      const deadline = setTimeout(() => child.kill(), PUSH_TIMEOUT_MS);
      deadline.unref();
      child.on("error", (err) => {
        clearTimeout(deadline);
        warn(`auto-push failed (commit kept locally): ${errText(err)}`);
        resolve();
      });
      child.on("exit", (code, signal) => {
        clearTimeout(deadline);
        // Offline / no upstream / rejected: the commit is safe locally; sync later.
        if (code !== 0) {
          warn(`auto-push failed (commit kept locally): git push exited ${signal ?? code}`);
        }
        resolve();
      });
    });
  const loop = async () => {
    do {
      state.again = false;
      await once();
    } while (state.again);
    pushes.delete(vaultDir);
  };
  state.done = loop();
  pushes.set(vaultDir, state);
}

/**
 * Wait for this process's background pushes, including queued follow-ups,
 * for at most `maxMs`. A follow-up push lives only in this process, so
 * long-running servers call this on shutdown; the bound's timer keeps the
 * process alive while it waits. Resolves true if everything finished.
 */
export async function settlePushes(maxMs = Number.POSITIVE_INFINITY): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  // Always a referenced timer (Node caps delays at 2^31-1 ms, ~24 days):
  // the pushes themselves are unreferenced, so without it an idle process
  // would exit mid-wait.
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.min(maxMs, 2 ** 31 - 1));
  });
  const settled = (async () => {
    while (pushes.size > 0) await Promise.all([...pushes.values()].map((p) => p.done));
    return true;
  })();
  try {
    return await Promise.race([settled, expired]);
  } finally {
    clearTimeout(timer);
  }
}

function errText(err: unknown): string {
  if (err && typeof err === "object" && "stderr" in err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? "").trim();
    if (stderr) return stderr;
  }
  return err instanceof Error ? err.message : String(err);
}

function warn(message: string): void {
  // stderr only — never stdout, which is the MCP transport.
  console.error(`big-brain: ${message}`);
}
