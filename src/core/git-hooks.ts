/**
 * Git hooks for every repository on this machine, kept in the vault:
 *
 *   <agents>/git-hooks/<hook>   -> <global hooks folder>/<hook>   (one link per hook)
 *
 * The global hooks folder is the one the global `core.hooksPath` names. When it
 * is unset, big-brain uses git's own config folder ($XDG_CONFIG_HOME/git/hooks,
 * else ~/.config/git/hooks) and sets `core.hooksPath` to it. With it set, git
 * no longer runs a repository's .git/hooks, so a hook kept here should run the
 * repository's hook of the same name itself.
 *
 * Same rules as agent profiles: everything is planned and validated before the
 * first write, an unmanaged file in the way is replaced only when asked (and
 * backed up first), and if a step fails the steps already done are undone.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  Backup,
  canonicalPath,
  defaultSystem,
  type InstallOptions,
  readLinkAbs,
  type SystemEnv,
  stateDir,
} from "./agents.js";

export const GIT_HOOKS_FOLDER = "git-hooks";

/** The hook names git runs (githooks(5)). A file named anything else is never run. */
const HOOK_NAMES = new Set([
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "post-index-change",
]);

export interface GitHooksPaths {
  /** The vault folder holding the hooks (<agents>/git-hooks). */
  source: string;
  userHome: string;
  env: Record<string, string | undefined>;
  /** Where replaced hooks are backed up; outside the hooks folder. */
  backupRoot: string;
}

export function gitHooksPaths(
  vaultDir: string,
  agentsFolder: string,
  sys: SystemEnv = defaultSystem(),
): GitHooksPaths {
  return {
    source: path.join(canonicalPath(vaultDir), agentsFolder, GIT_HOOKS_FOLDER),
    userHome: sys.userHome,
    env: sys.env,
    backupRoot: path.join(stateDir(sys), "backups", GIT_HOOKS_FOLDER),
  };
}

/** Whether the vault keeps git hooks at all; without the folder, nothing is planned. */
export function hasGitHooks(p: GitHooksPaths): boolean {
  return fs.lstatSync(p.source, { throwIfNoEntry: false }) !== undefined;
}

// ---------------------------------------------------------------------------
// The global core.hooksPath

function git(p: GitHooksPaths, args: string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
    // HOME decides which global config git reads and how it expands `~/`.
    env: { PATH: process.env.PATH, ...p.env, HOME: p.userHome, GIT_TERMINAL_PROMPT: "0" },
  });
}

/** The global core.hooksPath as written and as git resolves it, or null when unset. */
function readHooksPath(p: GitHooksPaths): { raw: string; resolved: string } | null {
  try {
    const raw = git(p, ["config", "--global", "--get", "core.hooksPath"]).trim();
    const resolved = git(p, [
      "config",
      "--global",
      "--type=path",
      "--get",
      "core.hooksPath",
    ]).trim();
    return { raw, resolved };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { status?: number };
    if (e.status === 1) return null; // git config --get: the key is not set
    if (e.code === "ENOENT") throw new Error("git is not installed, so git hooks can't be set up");
    throw err;
  }
}

function writeHooksPath(p: GitHooksPaths, value: string | null): void {
  if (value === null) git(p, ["config", "--global", "--unset", "core.hooksPath"]);
  else git(p, ["config", "--global", "core.hooksPath", value]);
}

/** git's own config folder's hooks/, written with `~/` when it is under the home. */
function defaultHooksPath(p: GitHooksPaths): { value: string; dir: string } {
  const config = p.env.XDG_CONFIG_HOME || path.join(p.userHome, ".config");
  const dir = path.join(config, "git", "hooks");
  const value = dir.startsWith(`${p.userHome}${path.sep}`)
    ? `~/${dir
        .slice(p.userHome.length + 1)
        .split(path.sep)
        .join("/")}`
    : dir;
  return { value, dir };
}

// ---------------------------------------------------------------------------
// Planning

export type HookState = "linked" | "missing" | "occupied" | "other-link";
export type HookAction = "none" | "link" | "replace" | "conflict";

export interface HookPlan {
  name: string;
  src: string;
  state: HookState;
  action: HookAction;
  /** Why a conflict can't be resolved with --replace. */
  reason?: string;
}

export interface HooksPathPlan {
  /** The global core.hooksPath as written, or null when unset. */
  current: string | null;
  /** The value git uses after install: the current one, or the one big-brain sets. */
  value: string;
  /** `skip`: left unset because no hook can be linked yet. */
  action: "ok" | "set" | "skip" | "conflict";
  reason?: string;
}

export interface GitHooksReport {
  /** The folder git runs hooks from, or null when core.hooksPath can't be used. */
  hooksDir: string | null;
  hooks: HookPlan[];
  hooksPath: HooksPathPlan;
  /** Links into the vault's git-hooks folder whose hook is gone from it. */
  stale: string[];
  pruned: string[];
  backupDir: string | null;
  dryRun: boolean;
}

/** The hooks in the vault folder. Throws before any change if the folder is unsafe to apply. */
function collectHooks(p: GitHooksPaths): { name: string; src: string }[] {
  const st = fs.lstatSync(p.source, { throwIfNoEntry: false });
  if (!st) return [];
  if (st.isSymbolicLink()) {
    throw new Error(`Symlinks are not allowed in an agent profile: ${GIT_HOOKS_FOLDER}`);
  }
  const hooks: { name: string; src: string }[] = [];
  for (const entry of fs
    .readdirSync(p.source, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    // Room for a README or notes next to the hooks.
    if (entry.name.startsWith(".") || entry.name.endsWith(".md")) continue;
    const where = `${GIT_HOOKS_FOLDER}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      throw new Error(`Symlinks are not allowed in an agent profile: ${where}`);
    }
    if (!entry.isFile()) {
      throw new Error(`${where} is not a file; each git hook is one file named after the hook`);
    }
    if (!HOOK_NAMES.has(entry.name)) {
      throw new Error(
        `${where} is not a git hook name, so git would never run it (use a name such as pre-commit, commit-msg or pre-push)`,
      );
    }
    hooks.push({ name: entry.name, src: path.join(p.source, entry.name) });
  }
  return hooks;
}

function hookState(dst: string, src: string): HookState {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dst);
  } catch {
    return "missing";
  }
  if (st.isSymbolicLink()) return readLinkAbs(dst) === src ? "linked" : "other-link";
  return "occupied";
}

function isExecutable(file: string): boolean {
  // Windows has no executable bit; git there runs a hook whatever its mode.
  return process.platform === "win32" || (fs.statSync(file).mode & 0o111) !== 0;
}

/** Symlinks in the hooks folder into the vault's git-hooks folder whose hook is gone. */
function staleLinks(p: GitHooksPaths, hooksDir: string, names: Set<string>): string[] {
  if (!fs.statSync(hooksDir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs
    .readdirSync(hooksDir)
    .filter((name) => !names.has(name) && isOurLink(p, path.join(hooksDir, name)))
    .sort();
}

function isOurLink(p: GitHooksPaths, file: string): boolean {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  return readLinkAbs(file)?.startsWith(`${p.source}${path.sep}`) ?? false;
}

function planGitHooks(p: GitHooksPaths, replace: boolean) {
  const hooks = collectHooks(p);
  const current = readHooksPath(p);
  const fallback = defaultHooksPath(p);
  const value = current?.raw ?? fallback.value;
  const empty = { hooksDir: null, hooks: [] as HookPlan[], stale: [] as string[] };

  if (current && !path.isAbsolute(current.resolved)) {
    return {
      ...empty,
      hooksPath: {
        current: current.raw,
        value,
        action: "conflict",
        reason: `it is ${current.raw}, a folder inside each repository, so one set of hooks can't serve them all; point it at a folder (or unset it) and run install again`,
      } satisfies HooksPathPlan,
    };
  }
  const hooksDir = canonicalPath(current?.resolved ?? fallback.dir);
  const dirStat = fs.statSync(hooksDir, { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) {
    return {
      ...empty,
      hooksPath: {
        current: current?.raw ?? null,
        value,
        action: "conflict",
        reason: `${hooksDir} is a file, not a folder; move it and run install again`,
      } satisfies HooksPathPlan,
    };
  }

  const plans: HookPlan[] = hooks.map(({ name, src }) => {
    const state = hookState(path.join(hooksDir, name), src);
    if (!isExecutable(src)) {
      return {
        name,
        src,
        state,
        action: "conflict",
        reason: `not executable in the vault, so git would skip it; run chmod +x ${GIT_HOOKS_FOLDER}/${name} and commit it`,
      };
    }
    const action: HookAction =
      state === "linked" ? "none" : state === "missing" ? "link" : replace ? "replace" : "conflict";
    return { name, src, state, action };
  });

  // Setting core.hooksPath turns off every repository's own .git/hooks, so it
  // is only set once a hook from the vault will be there to run instead.
  const linkable = plans.some((h) => h.action !== "conflict");
  const hooksPath: HooksPathPlan = current
    ? { current: current.raw, value, action: "ok" }
    : { current: null, value, action: linkable ? "set" : "skip" };
  const stale = staleLinks(p, hooksDir, new Set(hooks.map((h) => h.name)));
  return { hooksDir, hooks: plans, hooksPath, stale };
}

// ---------------------------------------------------------------------------
// Install

export function installGitHooks(p: GitHooksPaths, opts: InstallOptions = {}): GitHooksReport {
  // Plan and validate everything first: a refusal leaves the machine untouched.
  const plan = planGitHooks(p, Boolean(opts.replace));
  const report: GitHooksReport = {
    hooksDir: plan.hooksDir,
    hooks: plan.hooks,
    hooksPath: plan.hooksPath,
    stale: plan.stale,
    pruned: [],
    backupDir: null,
    dryRun: Boolean(opts.dryRun),
  };
  const hooksDir = plan.hooksDir;
  if (opts.dryRun || hooksDir === null) return report;

  // Each step registers how to undo it; if one fails, the steps already done
  // are undone in reverse so the machine is not left half-changed.
  const backup = new Backup(hooksDir, p.backupRoot);
  const undo: (() => void)[] = [];
  try {
    for (const hook of plan.hooks) {
      if (hook.action !== "link" && hook.action !== "replace") continue;
      const dst = path.join(hooksDir, hook.name);
      if (hook.action === "replace") backup.take(hook.name, "move");
      fs.mkdirSync(hooksDir, { recursive: true });
      fs.symlinkSync(hook.src, dst);
      undo.push(() => fs.unlinkSync(dst));
    }

    if (plan.hooksPath.action === "set") {
      // Refuse if someone set it while we were planning.
      if (readHooksPath(p) !== null)
        throw new Error("core.hooksPath changed during install; run it again");
      writeHooksPath(p, plan.hooksPath.value);
      undo.push(() => writeHooksPath(p, null));
    }

    if (opts.prune) {
      for (const name of plan.stale) {
        const dst = path.join(hooksDir, name);
        if (!isOurLink(p, dst)) continue; // re-checked right before deleting
        const target = fs.readlinkSync(dst);
        fs.unlinkSync(dst);
        undo.push(() => fs.symlinkSync(target, dst));
        report.pruned.push(name);
      }
    }
  } catch (err) {
    let complete = true;
    for (const step of undo.reverse()) {
      try {
        step();
      } catch {
        complete = false; // keep undoing the rest
      }
    }
    if (!backup.restore()) complete = false;
    if (!complete) {
      throw new Error(
        `Git hooks install failed and could not be fully rolled back: ${(err as Error).message}. Nothing was deleted; originals are in ${backup.dir}`,
      );
    }
    throw new Error(`Git hooks install failed and was rolled back: ${(err as Error).message}`);
  }
  report.backupDir = backup.used ? backup.dir : null;
  return report;
}
