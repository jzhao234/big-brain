/**
 * Agent profiles: a vault folder per coding agent (agents/<name>/) holds that
 * agent's personal setup, which big-brain installs on a machine and can save
 * back from it.
 *
 *   agents/<name>/instructions.md   -> the agent's global instructions file
 *   agents/<name>/skills/<skill>/   -> one link per skill directory
 *   agents/<name>/files/**          -> one link per file (status line, hooks…)
 *   agents/<name>/<settings file>   -> fragment merged into the agent's settings
 *                                      (for agents whose settings big-brain manages)
 *
 * Safety rules: nothing unmanaged is replaced unless asked (`replace`), and
 * then it is moved to a backup outside every agent folder; every change is
 * planned and validated before the first write; settings merges are
 * three-way (fragment, last applied, current), so local edits are reported,
 * never overwritten.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { isByproduct, isGeneratedSkill } from "./skill-marker.js";
import { bundledSkillsDir } from "./skills.js";

// ---------------------------------------------------------------------------
// Agent table

export type SettingsFormat = "json" | "toml";

export interface AgentDef {
  /** Vault folder name and CLI argument. */
  name: string;
  label: string;
  /** Environment variable that overrides the agent's home directory, if the agent has one. */
  homeEnv?: string;
  /** Home directory relative to the user's home when homeEnv is unset. */
  defaultHome: string;
  /** Global instructions file inside the home. */
  instructionsFile: string;
  /** A file that silently supersedes instructionsFile when present (status warns). */
  instructionsOverride?: string;
  /** Skill root inside the home. */
  skillsDir: string;
  /**
   * Settings file name (the vault fragment uses the same name). Lives inside
   * `settingsHome` when set, otherwise inside the agent's home. Absent when
   * big-brain manages no settings for the agent.
   */
  settingsFile?: string;
  /** Home-relative folder holding `settingsFile` when it lives outside `defaultHome`. */
  settingsHome?: string;
  format: SettingsFormat;
  /** Whether hook registrations in the fragment are managed for this agent. */
  managesHooks: boolean;
  /** Files in the home that are never linked or saved as plain files. */
  reserved: string[];
  /** How this agent's skills are written; `agents render` follows it. */
  skill: SkillFormat;
}

export interface SkillFormat {
  /** What the user types before a skill's name to run it. */
  prefix: "/" | "$";
  /** The agent's name in skill prose (`{{agent}}`). */
  shortLabel: string;
  /** The only frontmatter keys the agent accepts, when it accepts only some. */
  frontmatter?: readonly string[];
  /**
   * How a skill is limited to explicit use (`invocation: explicit`): a
   * frontmatter flag, Codex's `policy` in agents/openai.yaml, or, for an agent
   * with neither, a sentence in the description.
   */
  explicitOnly: "frontmatter" | "openai-policy" | "description";
}

export const AGENTS: readonly AgentDef[] = [
  {
    name: "claude",
    label: "Claude Code",
    homeEnv: "CLAUDE_CONFIG_DIR",
    defaultHome: ".claude",
    instructionsFile: "CLAUDE.md",
    skillsDir: "skills",
    settingsFile: "settings.json",
    format: "json",
    managesHooks: true,
    reserved: ["settings.json", "settings.local.json", ".credentials.json"],
    skill: { prefix: "/", shortLabel: "Claude", explicitOnly: "frontmatter" },
  },
  {
    name: "codex",
    label: "Codex",
    homeEnv: "CODEX_HOME",
    defaultHome: ".codex",
    instructionsFile: "AGENTS.md",
    instructionsOverride: "AGENTS.override.md",
    skillsDir: "skills",
    settingsFile: "config.toml",
    format: "toml",
    // Codex hooks need a per-machine trust review; registrations stay local.
    managesHooks: false,
    reserved: ["config.toml", "auth.json", "hooks.json"],
    skill: { prefix: "$", shortLabel: "Codex", explicitOnly: "openai-policy" },
  },
  {
    name: "agy",
    label: "Antigravity",
    // agy has no variable that moves this folder, its global customization root.
    defaultHome: path.join(".gemini", "config"),
    instructionsFile: "AGENTS.md",
    skillsDir: "skills",
    // agy keeps its CLI settings next door in ~/.gemini/antigravity-cli/settings.json.
    settingsFile: "settings.json",
    settingsHome: path.join(".gemini", "antigravity-cli"),
    format: "json",
    managesHooks: false,
    reserved: ["mcp_config.json", "config.json", "settings.json"],
    skill: {
      prefix: "/",
      shortLabel: "agy",
      frontmatter: ["name", "description"],
      explicitOnly: "description",
    },
  },
];

export function getAgent(name: string): AgentDef {
  const agent = AGENTS.find((a) => a.name === name);
  if (!agent) {
    throw new Error(`Unknown agent: ${name} (known: ${AGENTS.map((a) => a.name).join(", ")})`);
  }
  return agent;
}

/** Where things live on this machine; injectable so tests never touch the real home. */
export interface SystemEnv {
  userHome: string;
  env: Record<string, string | undefined>;
}

export function defaultSystem(): SystemEnv {
  return { userHome: os.homedir(), env: process.env };
}

export interface AgentPaths {
  agent: AgentDef;
  /** The vault this profile belongs to. */
  vault: string;
  /** The agent's home on this machine (e.g. ~/.claude). */
  home: string;
  /** The agent's settings file on this machine, or null when big-brain manages none. */
  settingsFile: string | null;
  /** The agent's profile folder in the vault (agents/<name>). */
  profile: string;
  /**
   * big-brain's record of what it applied to this home. One file per home,
   * so two homes (CLAUDE_CONFIG_DIR) never share a baseline.
   */
  stateFile: string;
  /** Root for backups; always outside every agent home. */
  backupRoot: string;
}

/**
 * The real location of a path, even if its last parts do not exist yet:
 * resolve the deepest existing ancestor through symlinks and append the rest.
 * Two spellings of the same folder then share one identity.
 */
export function canonicalPath(p: string): string {
  const rest: string[] = [];
  let cur = path.resolve(p);
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(p);
    rest.unshift(path.basename(cur));
    cur = parent;
  }
  return path.join(fs.realpathSync(cur), ...rest);
}

/** big-brain's state folder on this machine (records and backups). */
export function stateDir(sys: SystemEnv = defaultSystem()): string {
  return path.join(
    sys.env.XDG_STATE_HOME || path.join(sys.userHome, ".local", "state"),
    "big-brain",
  );
}

export function agentPaths(
  vaultDir: string,
  agentsFolder: string,
  agent: AgentDef,
  sys: SystemEnv = defaultSystem(),
): AgentPaths {
  const override = agent.homeEnv ? sys.env[agent.homeEnv] : undefined;
  const home = canonicalPath(override || path.join(sys.userHome, agent.defaultHome));
  const settingsDir = agent.settingsHome
    ? canonicalPath(path.join(sys.userHome, agent.settingsHome))
    : home;
  const settingsFile = agent.settingsFile ? path.join(settingsDir, agent.settingsFile) : null;
  const vault = canonicalPath(vaultDir);
  const stateRoot = stateDir(sys);
  const homeKey = crypto.createHash("sha256").update(home).digest("hex").slice(0, 12);
  return {
    agent,
    vault,
    home,
    settingsFile,
    profile: path.join(vault, agentsFolder, agent.name),
    stateFile: path.join(stateRoot, "agents", `${agent.name}-${homeKey}.json`),
    backupRoot: path.join(stateRoot, "backups", agent.name),
  };
}

// ---------------------------------------------------------------------------
// Managed entries

export type EntryKind = "instructions" | "skill" | "file" | "bundled-skill";

export interface Entry {
  /** Path relative to the agent home, POSIX separators. */
  rel: string;
  /** Absolute source path (vault profile, or the package for bundled skills). */
  src: string;
  kind: EntryKind;
}

const INSTRUCTIONS = "instructions.md";
const SKILLS = "skills";
const FILES = "files";

function toRel(p: string): string {
  return p.split(path.sep).join("/");
}

/**
 * Names never saved into a vault and never linked: secrets, history, caches,
 * databases. Matched without regard to case: `.ENV` is as secret as `.env`,
 * and on macOS and Windows `Auth.json` is the same file as `auth.json`.
 */
const DENY_BASENAME = [
  /^\.credentials\.json$/i,
  /^auth\.json$/i,
  /^\.env(\..*)?$/i,
  /\.env$/i,
  /\.(sqlite|sqlite3|db)(-.*)?$/i,
  /^history(\..*)?$/i,
];
const DENY_TOP_DIRS = new Set([
  "projects",
  "sessions",
  "shell-snapshots",
  "shell_snapshots",
  "file-history",
  "todos",
  "statsig",
  "cache",
  "logs",
  "plugins",
  "session-env",
  "paste-cache",
  "downloads",
  "backups",
  "packages",
  "tmp",
  ".tmp",
  "telemetry",
  "ide",
  "debug",
]);

function isDenied(rel: string): boolean {
  const parts = rel.split("/");
  if (DENY_TOP_DIRS.has((parts[0] ?? "").toLowerCase())) return true;
  return parts.some((part) => DENY_BASENAME.some((re) => re.test(part)));
}

/** Two agent-folder paths that name the same file on a case-insensitive disk. */
function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * A path that differs from the agent's instructions file or skills folder
 * only by case: on macOS and Windows it is that file or folder, so managing
 * it as an ordinary file would bypass the rules for them.
 */
function caseVariant(p: AgentPaths, rel: string): string | null {
  const { instructionsFile, skillsDir } = p.agent;
  if (rel !== instructionsFile && sameName(rel, instructionsFile)) return instructionsFile;
  const top = rel.split("/")[0] ?? "";
  if (top !== skillsDir && sameName(top, skillsDir)) return skillsDir;
  return null;
}

/** Normalize a user- or vault-supplied relative path; throws on escapes. */
export function normalizeRel(input: string): string {
  const rel = path.posix.normalize(input.replaceAll("\\", "/")).replace(/\/+$/, "");
  if (rel === "" || rel === "." || rel.startsWith("/") || rel === ".." || rel.startsWith("../")) {
    throw new Error(`Not a path inside the agent folder: ${input}`);
  }
  return rel;
}

function checkManageable(p: AgentPaths, rel: string, what: string): void {
  const byproduct = rel.split("/").find(isByproduct);
  if (byproduct) {
    throw new Error(`${what}: ${rel} is made by a tool (${byproduct}), never part of a profile`);
  }
  if (p.agent.reserved.some((name) => sameName(name, rel))) {
    throw new Error(
      `${what}: ${rel} is ${p.agent.label}'s own settings or credentials file and is never managed as a file`,
    );
  }
  if (isDenied(rel)) {
    throw new Error(`${what}: ${rel} looks like a secret, history, cache, or database path`);
  }
  const variant = caseVariant(p, rel);
  if (variant) {
    throw new Error(
      `${what}: ${rel} differs from ${p.agent.label}'s ${variant} only by case; use ${variant}`,
    );
  }
}

/** Walk a vault directory, byproducts aside; refuses symlinks so nothing can point outside the vault. */
function walkFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(
        `Symlinks are not allowed in an agent profile: ${toRel(path.relative(base, abs))}`,
      );
    }
    if (isByproduct(entry.name)) {
      // Never an entry, but install links whole skill folders, so its symlinks are refused too.
      if (entry.isDirectory()) walkFiles(abs, base);
      continue;
    }
    if (entry.isDirectory()) out.push(...walkFiles(abs, base));
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

/**
 * Everything the vault (and the package's bundled skills) says this agent
 * should have. Throws before any change if the profile is unsafe to apply.
 */
export function collectEntries(p: AgentPaths): Entry[] {
  const entries: Entry[] = [];
  for (const part of ["", INSTRUCTIONS, SKILLS, FILES]) {
    const abs = path.join(p.profile, part);
    if (fs.lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Symlinks are not allowed in an agent profile: ${part || p.profile}`);
    }
  }
  const instructions = path.join(p.profile, INSTRUCTIONS);
  if (fs.existsSync(instructions)) {
    entries.push({ rel: p.agent.instructionsFile, src: instructions, kind: "instructions" });
  }

  const vaultSkills = new Set<string>();
  const skillsRoot = path.join(p.profile, SKILLS);
  if (fs.existsSync(skillsRoot)) {
    for (const entry of fs
      .readdirSync(skillsRoot, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      // Hidden folders are not skills (agents render stages copies in them), nor byproducts.
      if (entry.name.startsWith(".") || isByproduct(entry.name)) continue;
      const abs = path.join(skillsRoot, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Symlinks are not allowed in an agent profile: skills/${entry.name}`);
      }
      if (!entry.isDirectory()) continue;
      if (!fs.existsSync(path.join(abs, "SKILL.md"))) {
        throw new Error(`skills/${entry.name} has no SKILL.md`);
      }
      walkFiles(abs); // refuses symlinks inside the skill
      vaultSkills.add(entry.name);
      entries.push({ rel: `${p.agent.skillsDir}/${entry.name}`, src: abs, kind: "skill" });
    }
  }

  const filesRoot = path.join(p.profile, FILES);
  if (fs.existsSync(filesRoot)) {
    for (const abs of walkFiles(filesRoot)) {
      const rel = toRel(path.relative(filesRoot, abs));
      checkManageable(p, rel, "files/");
      if (rel === p.agent.instructionsFile) {
        throw new Error(`files/${rel}: put global instructions in ${INSTRUCTIONS} instead`);
      }
      if (rel === p.agent.skillsDir || rel.startsWith(`${p.agent.skillsDir}/`)) {
        throw new Error(`files/${rel}: put skills in ${SKILLS}/ instead`);
      }
      entries.push({ rel, src: abs, kind: "file" });
    }
  }

  const bundled = bundledSkillsDir(p.agent.name);
  if (bundled) {
    for (const entry of fs.readdirSync(bundled, { withFileTypes: true })) {
      if (!entry.isDirectory() || isByproduct(entry.name)) continue;
      if (vaultSkills.has(entry.name)) continue; // the vault wins
      entries.push({
        rel: `${p.agent.skillsDir}/${entry.name}`,
        src: path.join(bundled, entry.name),
        kind: "bundled-skill",
      });
    }
  }
  return entries.sort((a, b) => a.rel.localeCompare(b.rel));
}

// ---------------------------------------------------------------------------
// Link planning

export type LinkState =
  | "linked" // a symlink to the vault source
  | "missing"
  | "occupied" // a real file or directory that is not ours
  | "other-link" // a symlink pointing somewhere else
  | "copied" // bundled skill present with the packaged content
  | "outdated" // bundled skill as big-brain copied it, and the package now has a newer one
  | "copy-differs"; // bundled skill edited here, or copied before big-brain recorded its copies

export function readLinkAbs(dst: string): string | null {
  try {
    const target = fs.readlinkSync(dst);
    return path.resolve(path.dirname(dst), target);
  } catch {
    return null;
  }
}

function sameTree(a: string, b: string): boolean {
  const sa = fs.statSync(a);
  const sb = fs.statSync(b);
  if (sa.isDirectory() !== sb.isDirectory()) return false;
  if (!sa.isDirectory()) return fs.readFileSync(a).equals(fs.readFileSync(b));
  const list = (dir: string) =>
    fs
      .readdirSync(dir)
      .filter((n) => !isByproduct(n))
      .sort();
  const la = list(a);
  const lb = list(b);
  if (la.join("\0") !== lb.join("\0")) return false;
  return la.every((n) => sameTree(path.join(a, n), path.join(b, n)));
}

export function entryState(p: AgentPaths, entry: Entry): LinkState {
  const dst = path.join(p.home, entry.rel);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dst);
  } catch {
    return "missing";
  }
  if (entry.kind === "bundled-skill") {
    if (st.isSymbolicLink()) return "other-link";
    try {
      return sameTree(entry.src, dst) ? "copied" : "copy-differs";
    } catch {
      return "copy-differs";
    }
  }
  if (st.isSymbolicLink()) return readLinkAbs(dst) === entry.src ? "linked" : "other-link";
  return "occupied";
}

export type LinkAction = "none" | "link" | "copy" | "update" | "replace" | "conflict" | "keep";

export interface LinkPlan {
  entry: Entry;
  state: LinkState;
  action: LinkAction;
  /** Why a conflict can't be resolved with --replace (e.g. a parent folder is a link). */
  reason?: string;
}

/**
 * Every folder between the agent home and `rel` must be a real directory (or
 * not exist yet): writing through a symlinked parent could touch files
 * outside the home, and a regular file in the way would fail midway.
 */
export function parentProblem(home: string, rel: string): string | null {
  const parts = rel.split("/").slice(0, -1);
  let cur = home;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i] as string);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return null; // missing: everything below will be created
    }
    const shown = parts.slice(0, i + 1).join("/");
    if (st.isSymbolicLink()) return `${shown} is a symlink`;
    if (!st.isDirectory()) return `${shown} is a file, not a folder`;
  }
  return null;
}

/** Content hash of a folder (relative paths and file bytes, byproducts aside), to recognize a copy big-brain made. */
export function treeHash(dir: string): string {
  const hash = crypto.createHash("sha256");
  const visit = (abs: string, rel: string): void => {
    const st = fs.lstatSync(abs);
    if (st.isDirectory()) {
      hash.update(`d\0${rel}\0`);
      for (const name of fs.readdirSync(abs).sort()) {
        if (isByproduct(name)) continue;
        visit(path.join(abs, name), rel ? `${rel}/${name}` : name);
      }
    } else if (st.isSymbolicLink()) {
      const target = Buffer.from(fs.readlinkSync(abs));
      hash.update(`l\0${rel}\0${target.length}\0`).update(target);
    } else {
      // Byte length first, so no file's content can pass for the next entry.
      const bytes = fs.readFileSync(abs);
      hash.update(`f\0${rel}\0${bytes.length}\0`).update(bytes);
    }
  };
  visit(dir, "");
  return hash.digest("hex");
}

/**
 * @param copied hash of the bundled skill big-brain last copied to this entry,
 *   from the agent's state record
 */
function planLink(p: AgentPaths, entry: Entry, replace: boolean, copied?: string): LinkPlan {
  const parent = parentProblem(p.home, entry.rel);
  if (parent) return { entry, state: "occupied", action: "conflict", reason: parent };
  let state = entryState(p, entry);
  let action: LinkAction;
  if (entry.kind === "bundled-skill") {
    // Bundled skills are copied (the package path can change between versions).
    // A copy still exactly as big-brain made it follows the package; one edited
    // here, or copied before big-brain recorded its copies, is kept unless
    // --replace, since it may hold the user's own changes.
    if (
      state === "copy-differs" &&
      copied !== undefined &&
      sameHash(path.join(p.home, entry.rel), copied)
    ) {
      state = "outdated";
    }
    action =
      state === "missing"
        ? "copy"
        : state === "outdated"
          ? "update"
          : (state === "other-link" || state === "copy-differs") && replace
            ? "replace"
            : "keep";
  } else if (state === "linked") action = "none";
  else if (state === "missing") action = "link";
  else action = replace ? "replace" : "conflict";
  return { entry, state, action };
}

function sameHash(dir: string, hash: string): boolean {
  try {
    return treeHash(dir) === hash;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Settings: three-way merge of the vault fragment into the agent's settings

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function isPlainObject(v: unknown): v is Record<string, Json> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return deepEqual(ka, kb) && ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

function clone<T>(v: T): T {
  return structuredClone(v);
}

/**
 * A managed setting. Plain keys are addressed by their path; a hook is
 * addressed by (event, matcher, command) so editing its timeout updates it
 * in place instead of registering it twice.
 */
export type Leaf =
  | { kind: "key"; path: string[] }
  | { kind: "hook"; event: string; matcher: string; command: string };

export function leafId(leaf: Leaf): string {
  return leaf.kind === "key"
    ? `key:${JSON.stringify(leaf.path)}`
    : `hook:${JSON.stringify([leaf.event, leaf.matcher, leaf.command])}`;
}

export function parseLeafId(id: string): Leaf {
  if (id.startsWith("key:")) return { kind: "key", path: JSON.parse(id.slice(4)) };
  const [event, matcher, command] = JSON.parse(id.slice(5)) as string[];
  return { kind: "hook", event: event ?? "", matcher: matcher ?? "", command: command ?? "" };
}

export function leafLabel(leaf: Leaf): string {
  return leaf.kind === "key"
    ? leaf.path.join(".")
    : `hook ${leaf.event}${leaf.matcher ? ` [${leaf.matcher}]` : ""}: ${leaf.command}`;
}

function checkSettingPath(keys: string[]): void {
  if (keys.some((k) => k === "__proto__" || k === "constructor" || k === "prototype")) {
    throw new Error(`Unsafe setting path: ${keys.join(".")}`);
  }
}

function checkSettingKeys(value: Json, prefix: string[] = []): void {
  if (Array.isArray(value)) {
    for (const item of value) checkSettingKeys(item, prefix);
  } else if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const keys = [...prefix, key];
      checkSettingPath(keys);
      checkSettingKeys(child, keys);
    }
  }
}

function own(obj: Record<string, Json>, key: string): Json | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/** Flatten a fragment into managed leaves and the values they should have. */
export function fragmentLeaves(fragment: Record<string, Json>, agent: AgentDef): Map<string, Json> {
  checkSettingKeys(fragment);
  const out = new Map<string, Json>();
  const walk = (obj: Record<string, Json>, prefix: string[]) => {
    for (const [k, v] of Object.entries(obj)) {
      if (prefix.length === 0 && k === "hooks") {
        if (!agent.managesHooks) {
          throw new Error(
            `${agent.label} hook registrations need a per-machine trust review; keep them out of the vault fragment`,
          );
        }
        for (const [event, groups] of Object.entries(isPlainObject(v) ? v : {})) {
          if (!Array.isArray(groups)) throw new Error(`hooks.${event} must be a list`);
          for (const group of groups) {
            if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
              throw new Error(`hooks.${event} entries need a "hooks" list`);
            }
            const matcher = typeof group.matcher === "string" ? group.matcher : "";
            for (const hook of group.hooks) {
              if (!isPlainObject(hook) || typeof hook.command !== "string") {
                throw new Error(`hooks.${event}: every hook needs a "command"`);
              }
              out.set(leafId({ kind: "hook", event, matcher, command: hook.command }), clone(hook));
            }
          }
        }
        continue;
      }
      if (isPlainObject(v)) walk(v, [...prefix, k]);
      else out.set(leafId({ kind: "key", path: [...prefix, k] }), clone(v));
    }
  };
  walk(fragment, []);
  return out;
}

function getAt(obj: Record<string, Json>, leaf: Leaf): Json | undefined {
  checkSettingPath(leaf.kind === "key" ? leaf.path : ["hooks", leaf.event]);
  if (leaf.kind === "key") {
    let cur: Json | undefined = obj;
    for (const k of leaf.path) {
      if (!isPlainObject(cur)) return undefined;
      cur = own(cur, k);
    }
    return cur;
  }
  const hooks = own(obj, "hooks");
  const groups = isPlainObject(hooks) ? own(hooks, leaf.event) : undefined;
  if (!Array.isArray(groups)) return undefined;
  for (const g of groups) {
    if (!isPlainObject(g)) continue;
    const items = own(g, "hooks");
    const matcher = own(g, "matcher");
    if (!Array.isArray(items) || (typeof matcher === "string" ? matcher : "") !== leaf.matcher)
      continue;
    const hook = items.find((h) => isPlainObject(h) && own(h, "command") === leaf.command);
    if (hook !== undefined) return hook;
  }
  return undefined;
}

function setAt(obj: Record<string, Json>, leaf: Leaf, value: Json): void {
  checkSettingPath(leaf.kind === "key" ? leaf.path : ["hooks", leaf.event]);
  if (leaf.kind === "key") {
    let cur = obj;
    for (const k of leaf.path.slice(0, -1)) {
      if (!isPlainObject(own(cur, k))) cur[k] = {};
      cur = cur[k] as Record<string, Json>;
    }
    cur[leaf.path[leaf.path.length - 1] as string] = value;
    return;
  }
  if (!isPlainObject(own(obj, "hooks"))) obj.hooks = {};
  const hooks = obj.hooks as Record<string, Json>;
  if (!Array.isArray(own(hooks, leaf.event))) hooks[leaf.event] = [];
  const groups = hooks[leaf.event] as Json[];
  for (const g of groups) {
    if (!isPlainObject(g)) continue;
    const items = own(g, "hooks");
    const matcher = own(g, "matcher");
    if (!Array.isArray(items) || (typeof matcher === "string" ? matcher : "") !== leaf.matcher)
      continue;
    const i = items.findIndex((h) => isPlainObject(h) && own(h, "command") === leaf.command);
    if (i >= 0) {
      items[i] = value;
      return;
    }
  }
  const group = groups.find(
    (g) =>
      isPlainObject(g) &&
      Array.isArray(own(g, "hooks")) &&
      (typeof own(g, "matcher") === "string" ? own(g, "matcher") : "") === leaf.matcher,
  );
  if (group && isPlainObject(group) && Array.isArray(group.hooks)) group.hooks.push(value);
  else groups.push(leaf.matcher ? { matcher: leaf.matcher, hooks: [value] } : { hooks: [value] });
}

function deleteAt(obj: Record<string, Json>, leaf: Leaf): void {
  checkSettingPath(leaf.kind === "key" ? leaf.path : ["hooks", leaf.event]);
  if (leaf.kind === "key") {
    let cur: Json | undefined = obj;
    for (const k of leaf.path.slice(0, -1)) {
      if (!isPlainObject(cur)) return;
      cur = own(cur, k);
    }
    if (isPlainObject(cur)) delete cur[leaf.path[leaf.path.length - 1] as string];
    return;
  }
  const value = own(obj, "hooks");
  const hooks = isPlainObject(value) ? value : undefined;
  const groups = hooks ? own(hooks, leaf.event) : undefined;
  if (!hooks || !Array.isArray(groups)) return;
  for (const g of groups) {
    if (!isPlainObject(g)) continue;
    const items = own(g, "hooks");
    const matcher = own(g, "matcher");
    if (!Array.isArray(items) || (typeof matcher === "string" ? matcher : "") !== leaf.matcher)
      continue;
    g.hooks = items.filter((h) => !(isPlainObject(h) && own(h, "command") === leaf.command));
  }
  hooks[leaf.event] = groups.filter(
    (g) =>
      !(
        isPlainObject(g) &&
        Object.hasOwn(g, "hooks") &&
        Array.isArray(g.hooks) &&
        g.hooks.length === 0
      ),
  );
  if ((hooks[leaf.event] as Json[]).length === 0) delete hooks[leaf.event];
}

export type SettingAction =
  | "ok" // already has the vault value
  | "add" // missing here
  | "update" // vault value changed and this machine still has the last applied one
  | "remove" // dropped from the vault and unedited here
  | "conflict" // differs here, was deleted here, or was never set by big-brain
  | "edited-kept" // dropped from the vault but edited here: left alone
  | "forget"; // gone from both the vault and this machine: stop tracking it

export interface SettingPlan {
  id: string;
  leaf: Leaf;
  action: SettingAction;
  current: Json | undefined;
  wanted: Json | undefined;
  /** For a conflict: the value was removed on this machine after big-brain set it. */
  deletedHere?: boolean;
  /** For a conflict: it sits inside an object the vault now sets to a single value. */
  insideConflict?: boolean;
}

/**
 * Decide each managed setting from three values: what the vault wants, what
 * big-brain last applied here, and what the machine has now.
 */
export function planSettings(
  current: Record<string, Json>,
  wanted: Map<string, Json>,
  lastApplied: Record<string, Json>,
  replace: boolean,
): SettingPlan[] {
  const plans: SettingPlan[] = [];
  // A missing child of a scalar is a shape conflict, not an absent setting.
  const ancestors = new Map<string, string[]>();
  for (const id of wanted.keys()) {
    const leaf = parseLeafId(id);
    if (leaf.kind !== "key") continue;
    for (let i = 1; i < leaf.path.length; i++) {
      const keys = leaf.path.slice(0, i);
      const value = getAt(current, { kind: "key", path: keys });
      if (value === undefined) break;
      if (!isPlainObject(value)) {
        ancestors.set(leafId({ kind: "key", path: keys }), keys);
        break;
      }
    }
  }
  // The other way round, an object here where the vault now wants a value is
  // a shape conflict too, and nothing inside the object changes either:
  // removing its children alone would leave an empty object behind.
  const blocked: string[][] = [];
  const ids = [
    ...new Set([
      ...wanted.keys(),
      ...Object.keys(lastApplied),
      ...(replace ? ancestors.keys() : []),
    ]),
  ].sort();
  for (const id of ids) {
    const leaf = parseLeafId(id);
    const cur = getAt(current, leaf);
    const want = wanted.get(id);
    const last = Object.hasOwn(lastApplied, id) ? lastApplied[id] : undefined;
    let action: SettingAction;
    let deletedHere = false;
    if (
      !replace &&
      leaf.kind === "key" &&
      [...ancestors.values()].some((keys) => keys.every((key, i) => leaf.path[i] === key))
    ) {
      action = "conflict";
    } else if (replace && ancestors.has(id)) {
      action = "remove";
    } else if (want !== undefined && leaf.kind === "key" && isPlainObject(cur)) {
      action = replace ? "update" : "conflict";
      if (!replace) blocked.push(leaf.path);
    } else if (want !== undefined) {
      if (cur === undefined) {
        // Never applied here: add it. Applied before and now missing: someone
        // removed it on this machine, so that is a local edit to respect.
        deletedHere = last !== undefined && !replace;
        action = deletedHere ? "conflict" : "add";
      } else if (deepEqual(cur, want)) action = "ok";
      else if (replace || (last !== undefined && deepEqual(cur, last))) action = "update";
      else action = "conflict";
    } else if (cur === undefined) {
      action = "forget";
    } else {
      action = last !== undefined && deepEqual(cur, last) ? "remove" : "edited-kept";
    }
    plans.push({ id, leaf, action, current: cur, wanted: want, deletedHere });
  }
  for (const plan of plans) {
    const { leaf } = plan;
    if (leaf.kind !== "key" || !blocked.some((keys) => isInside(leaf.path, keys))) continue;
    // Even a setting gone from both sides stays recorded: dropping its record
    // now would let a later install add back a value deleted here.
    if (plan.action !== "conflict" && plan.action !== "ok") {
      plan.action = "conflict";
      plan.insideConflict = true;
    }
  }
  return plans;
}

/** Whether path lies strictly inside the setting at prefix. */
function isInside(keys: string[], prefix: string[]): boolean {
  return keys.length > prefix.length && prefix.every((key, i) => keys[i] === key);
}

/** Apply planned setting changes to a parsed settings object (returns a copy). */
export function applySettingPlans(current: Record<string, Json>, plans: SettingPlan[]) {
  const next = clone(current);
  // Removals first: replacing a scalar with an object removes the old value
  // before its new children are added, never after.
  for (const plan of orderedPlans(plans)) {
    if (plan.action === "add" || plan.action === "update") {
      setAt(next, plan.leaf, clone(plan.wanted as Json));
    } else if (plan.action === "remove") deleteAt(next, plan.leaf);
  }
  return next;
}

function orderedPlans(plans: SettingPlan[]): SettingPlan[] {
  return [
    ...plans.filter((p) => p.action === "remove"),
    ...plans.filter((p) => p.action !== "remove"),
  ];
}

// --- TOML text editing ------------------------------------------------------

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

function tomlLine(key: string, value: Json): string {
  return stringifyToml({ [key]: value as never }).trim();
}

interface HeaderSpan {
  start: number; // header line index (-1 = top-level region)
  end: number; // exclusive end of the table body
}

const isTomlHeader = (line: string) => /^\s*\[/.test(line);

/** The dotted name of a `[table]` header line (not `[[array]]`), or null. */
function tomlTableName(line: string): string | null {
  if (/^\s*\[\[/.test(line)) return null;
  const m = /^\s*\[\s*([A-Za-z0-9_\-.\s]+?)\s*\]\s*(#.*)?$/.exec(line);
  return m ? (m[1] ?? "").replace(/\s*\.\s*/g, ".") : null;
}

/** Where a section ends: the next header line, or the end of the file. */
function sectionEnd(lines: string[], header: number): number {
  let end = header + 1;
  while (end < lines.length && !isTomlHeader(lines[end] ?? "")) end++;
  return end;
}

function findTableSpan(lines: string[], table: string[]): HeaderSpan | null {
  if (table.length === 0) {
    const first = lines.findIndex(isTomlHeader);
    return { start: -1, end: first === -1 ? lines.length : first };
  }
  const want = table.join(".");
  const start = lines.findIndex((line) => tomlTableName(line) === want);
  return start === -1 ? null : { start, end: sectionEnd(lines, start) };
}

/** Add `line` at the end of a table's body, creating the table at the end if it is missing. */
function insertTomlLine(lines: string[], table: string[], line: string): void {
  const span = findTableSpan(lines, table);
  if (!span) {
    if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
    lines.push(`[${table.join(".")}]`, line);
    return;
  }
  let at = span.end;
  while (at > span.start + 1 && (lines[at - 1] ?? "").trim() === "") at--;
  lines.splice(at, 0, line);
}

/**
 * The key path a header line opens, `[table]` or `[[array]]`, quoted keys
 * included; null for any other line.
 */
function tomlHeaderPath(line: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = parseToml(line.trim());
  } catch {
    return null;
  }
  const keys: string[] = [];
  let cur = parsed;
  while (isPlainObject(cur) && Object.keys(cur).length === 1) {
    const key = Object.keys(cur)[0] as string;
    keys.push(key);
    const next: Json = cur[key] as Json;
    cur = Array.isArray(next) ? next[0] : next;
  }
  return keys.length > 0 ? keys : null;
}

/**
 * The lines that really open a section: a line starting with `[` counts only
 * when everything before it parses, so a `[` line inside a multi-line string
 * or array is never taken for a header.
 */
function sectionHeaders(lines: string[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isTomlHeader(lines[i] ?? "")) continue;
    try {
      parseToml(`${lines.slice(0, i).join("\n")}\n`);
      out.push(i);
    } catch {
      // inside a value
    }
  }
  return out;
}

/** Remove the sections of a table and of everything below it, arrays of tables included. */
function removeTableSections(lines: string[], table: string[]): void {
  for (;;) {
    const headers = sectionHeaders(lines);
    const n = headers.findIndex((i) => {
      const keys = tomlHeaderPath(lines[i] ?? "");
      return keys !== null && keys.length >= table.length && table.every((k, j) => keys[j] === k);
    });
    if (n === -1) return;
    const start = headers[n] as number;
    const end = headers[n + 1] ?? lines.length;
    const wasLast = end === lines.length;
    lines.splice(start, end - start);
    // A section that ended the file leaves the blank lines that led into it.
    if (wasLast) {
      while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") lines.pop();
    }
  }
}

/**
 * Edit TOML text for the planned changes, touching only the managed keys'
 * lines so comments, ordering, trust entries and hook hashes survive. The
 * result is parsed and must equal the expected object exactly, otherwise the
 * edit is refused (inline tables, multi-line values, quoted keys…).
 */
export function editToml(text: string, plans: SettingPlan[]): string {
  const before = parseToml(text) as Record<string, Json>;
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  // Tables the vault turns into a single value go whole, so the keys inside
  // them need no removal of their own (an array of tables has no key line).
  const replacedTables = plans.flatMap((plan) =>
    plan.action === "update" && plan.leaf.kind === "key" && isPlainObject(getAt(before, plan.leaf))
      ? [plan.leaf.path]
      : [],
  );
  for (const plan of orderedPlans(plans)) {
    if (plan.leaf.kind !== "key") continue;
    if (!["add", "update", "remove"].includes(plan.action)) continue;
    const leafPath = plan.leaf.path;
    if (plan.action === "remove" && replacedTables.some((t) => isInside(leafPath, t))) continue;
    const table = plan.leaf.path.slice(0, -1);
    const key = plan.leaf.path[plan.leaf.path.length - 1] as string;
    if (!plan.leaf.path.every((k) => BARE_KEY.test(k))) {
      throw new Error(
        `Cannot safely edit ${plan.leaf.path.join(".")}: only bare TOML keys are supported`,
      );
    }
    let span = findTableSpan(lines, table);
    if (plan.action === "add") {
      insertTomlLine(lines, table, tomlLine(key, plan.wanted as Json));
      continue;
    }
    const keyRe = new RegExp(`^\\s*${key.replace(/[-]/g, "\\-")}\\s*=`);
    const idx = span
      ? lines.findIndex((l, i) => i > span!.start && i < span!.end && keyRe.test(l))
      : -1;
    if (idx === -1 && plan.action === "update" && isPlainObject(getAt(before, plan.leaf))) {
      // A table becomes a value: drop its sections, then write the value
      // where an added key would go.
      removeTableSections(lines, plan.leaf.path);
      insertTomlLine(lines, table, tomlLine(key, plan.wanted as Json));
      continue;
    }
    if (!span) throw new Error(`Cannot find [${table.join(".")}] to edit ${key}`);
    if (idx === -1) throw new Error(`Cannot find the line for ${plan.leaf.path.join(".")}`);
    if (plan.action === "update") lines[idx] = tomlLine(key, plan.wanted as Json);
    else lines.splice(idx, 1);
    span = null;
  }
  const out = lines.length ? `${lines.join("\n")}\n` : "";
  let after: Record<string, Json>;
  try {
    after = parseToml(out) as Record<string, Json>;
  } catch (err) {
    throw new Error(
      `Editing would produce invalid TOML (${(err as Error).message.split("\n")[0]})`,
    );
  }
  if (!deepEqual(after, applySettingPlans(before, plans))) {
    throw new Error(
      "Editing would change more than the managed keys (inline table, multi-line value, or unusual layout); edit by hand",
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading and writing files safely

export function parseSettings(
  text: string,
  format: SettingsFormat,
  where: string,
): Record<string, Json> {
  if (text.trim() === "") return {};
  try {
    const value = format === "json" ? JSON.parse(text) : parseToml(text);
    if (!isPlainObject(value)) throw new Error("top level is not a table/object");
    return value as Record<string, Json>;
  } catch (err) {
    throw new Error(`Cannot parse ${where}: ${(err as Error).message.split("\n")[0]}`);
  }
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Remove a scratch tree, best effort: make folders writable if needed, never throw. */
function removeTree(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    const unlock = (d: string) => {
      try {
        fs.chmodSync(d, 0o700);
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (e.isDirectory()) unlock(path.join(d, e.name));
        }
      } catch {
        // ignore
      }
    };
    unlock(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // leave it; it is a scratch folder big-brain never reads
    }
  }
}

/** Write via a temp file in the same directory and rename, keeping the mode. */
function atomicWrite(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode: number | undefined;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const tmp = `${file}.big-brain-${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, mode !== undefined ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------
// State: what big-brain applied on this machine

export interface AgentState {
  /** The agent home and vault this record belongs to. */
  home: string;
  vault: string;
  /** Linked entries (relative to the agent home) from the last install. */
  links: string[];
  /** Last applied value of every managed setting, by leaf id. */
  settings: Record<string, Json>;
  /** Content hash of each bundled skill as big-brain last copied it, by entry. */
  bundled: Record<string, string>;
}

/**
 * The record for this home and vault. A record written for another home or
 * vault is ignored, so its baseline can never remove or overwrite settings here.
 */
export function readState(p: AgentPaths): AgentState {
  const empty: AgentState = { home: p.home, vault: p.vault, links: [], settings: {}, bundled: {} };
  const text = readText(p.stateFile);
  if (text === null) return empty;
  const raw = JSON.parse(text) as Partial<AgentState>;
  if (raw.home !== p.home || raw.vault !== p.vault) return empty;
  return {
    ...empty,
    links: raw.links ?? [],
    settings: raw.settings ?? {},
    bundled: raw.bundled ?? {},
  };
}

function writeState(p: AgentPaths, state: AgentState): void {
  atomicWrite(
    p.stateFile,
    `${JSON.stringify({ ...state, home: p.home, vault: p.vault }, null, 2)}\n`,
  );
}

// ---------------------------------------------------------------------------
// Backups (outside every agent home, so a backed-up skill is never discovered)

/**
 * One backup per run: <backupRoot>/<stamp>/files/<rel> holds what was there,
 * and <stamp>/manifest.json (rewritten after every step, so a crash still
 * leaves a record) says where each item came from.
 */
export class Backup {
  readonly dir: string;
  private taken: { from: string; backup: string; mode: "move" | "copy" }[] = [];
  constructor(
    private readonly home: string,
    backupRoot: string,
    now = new Date(),
  ) {
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    let dir = path.join(backupRoot, stamp);
    for (let n = 2; fs.existsSync(dir); n++) dir = path.join(backupRoot, `${stamp}-${n}`);
    this.dir = dir;
  }
  /** Move (or copy, for files we keep using) something into the run's backup folder. */
  take(rel: string, mode: "move" | "copy", from = path.join(this.home, rel)): string {
    const to = path.join(this.dir, "files", rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (mode === "move") {
      // Registered first: a move across devices that fails after copying has
      // already deleted part of the original, and rollback must know.
      this.taken.push({ from, backup: to, mode });
      this.writeManifest();
      moveAcross(from, to);
    } else {
      fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, dereference: true });
      this.taken.push({ from, backup: to, mode });
      this.writeManifest();
    }
    return to;
  }
  /** Put moved items back (after removing the link that replaced them). Best effort. */
  restore(): boolean {
    let complete = true;
    for (const t of [...this.taken].reverse()) {
      if (t.mode !== "move") continue;
      // No backup means the move never happened and the original is untouched.
      if (!fs.lstatSync(t.backup, { throwIfNoEntry: false })) continue;
      const original = t.from;
      try {
        if (fs.lstatSync(original, { throwIfNoEntry: false })?.isSymbolicLink()) {
          fs.unlinkSync(original);
        }
        if (!fs.existsSync(original)) moveAcross(t.backup, original);
        else complete = false;
      } catch {
        complete = false; // left in the backup; the manifest says where it belongs
      }
    }
    return complete;
  }
  private writeManifest(): void {
    const manifest = {
      home: this.home,
      restore: this.taken.map((t) => ({ from: t.backup, to: t.from })),
    };
    atomicWrite(path.join(this.dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  get used(): boolean {
    return this.taken.length > 0;
  }
}

/**
 * Rename, or copy then delete when the two paths are on different filesystems
 * (an agent home on another mount than the backups under XDG_STATE_HOME).
 */
export function moveAcross(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    try {
      fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    } catch (copyErr) {
      fs.rmSync(to, { recursive: true, force: true }); // the original is still whole
      throw copyErr;
    }
    fs.rmSync(from, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Install

export interface InstallOptions {
  dryRun?: boolean;
  /** Back up and replace unmanaged files in the way, and overwrite locally edited settings. */
  replace?: boolean;
  /** Remove links from an earlier install whose vault source is gone. */
  prune?: boolean;
}

export interface InstallReport {
  paths: AgentPaths;
  links: LinkPlan[];
  settings: SettingPlan[];
  /** The agent's settings file, or null when big-brain manages none for it. */
  settingsFile: string | null;
  settingsChanged: boolean;
  stale: string[];
  pruned: string[];
  backupDir: string | null;
  hookChanges: boolean;
  dryRun: boolean;
}

export function planInstall(p: AgentPaths, opts: InstallOptions = {}) {
  const entries = collectEntries(p);
  const state = readState(p);
  const links = entries.map((e) => planLink(p, e, Boolean(opts.replace), state.bundled[e.rel]));
  const settings =
    p.agent.settingsFile && p.settingsFile
      ? planSettingsFile(p, p.agent.settingsFile, p.settingsFile, state, Boolean(opts.replace))
      : {
          settings: [],
          settingsFile: null,
          settingsWrite: null,
          settingsText: "",
          newSettingsText: null,
        };

  const linkedNow = new Set(entries.filter((e) => e.kind !== "bundled-skill").map((e) => e.rel));
  const stale = state.links.filter((rel) => isStaleLink(p, rel, linkedNow));
  return { entries, links, ...settings, stale, state };
}

/** Three-way plan for the agent's settings file against the vault fragment of the same name. */
function planSettingsFile(
  p: AgentPaths,
  rel: string,
  settingsFile: string,
  state: AgentState,
  replace: boolean,
) {
  const fragmentFile = path.join(p.profile, rel);
  if (fs.lstatSync(fragmentFile, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Symlinks are not allowed in an agent profile: ${rel}`);
  }
  const fragmentText = readText(fragmentFile);
  const wanted =
    fragmentText === null
      ? new Map<string, Json>()
      : fragmentLeaves(
          parseSettings(fragmentText, p.agent.format, `vault ${p.agent.name}/${rel}`),
          p.agent,
        );

  // A settings file kept in a dotfiles repo is often a symlink: read and write
  // the file it points to, so the link itself is never replaced.
  const settingsWrite = settingsTarget(settingsFile);
  const settingsText = readText(settingsWrite) ?? "";
  const current = parseSettings(settingsText, p.agent.format, settingsFile);
  const settings = planSettings(current, wanted, state.settings, replace);
  const changes = settings.filter((s) => ["add", "update", "remove"].includes(s.action));
  let newSettingsText: string | null = null;
  if (changes.length > 0) {
    newSettingsText =
      p.agent.format === "json"
        ? `${JSON.stringify(applySettingPlans(current, settings), null, 2)}\n`
        : editToml(settingsText, settings);
  }
  return { settings, settingsFile, settingsWrite, settingsText, newSettingsText };
}

/** A link from an earlier install whose vault source is gone, reachable without leaving the home. */
function isStaleLink(p: AgentPaths, rel: string, linkedNow: Set<string>): boolean {
  if (linkedNow.has(rel) || parentProblem(p.home, rel)) return false;
  const target = readLinkAbs(path.join(p.home, rel));
  return target?.startsWith(`${p.profile}${path.sep}`) ?? false;
}

/** Where to read and write a settings file: through a symlink to its target. */
function settingsTarget(file: string): string {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st?.isSymbolicLink()) return file;
  try {
    return fs.realpathSync(file);
  } catch {
    throw new Error(`${file} is a symlink to a file that does not exist`);
  }
}

export function installAgent(p: AgentPaths, opts: InstallOptions = {}): InstallReport {
  // Plan and validate everything first: a refusal leaves the machine untouched.
  const plan = planInstall(p, opts);
  const hookChanges = plan.settings.some(
    (s) => s.leaf.kind === "hook" && ["add", "update", "remove"].includes(s.action),
  );
  const report: InstallReport = {
    paths: p,
    links: plan.links,
    settings: plan.settings,
    settingsFile: plan.settingsFile,
    settingsChanged: plan.newSettingsText !== null,
    stale: plan.stale,
    pruned: [],
    backupDir: null,
    hookChanges,
    dryRun: Boolean(opts.dryRun),
  };
  if (opts.dryRun) return report;

  // Apply. Each step registers how to undo it; if any step fails, the steps
  // already done are undone in reverse so the machine is not left half-changed.
  const backup = new Backup(p.home, p.backupRoot);
  const undo: (() => void)[] = [];
  // Created on first use with a unique name; only this folder is ever cleaned up.
  let staging: string | null = null;
  let keep = false;
  try {
    for (const lp of plan.links) {
      const dst = path.join(p.home, lp.entry.rel);
      if (lp.action === "none" || lp.action === "keep" || lp.action === "conflict") continue;
      // An update replaces the copy without --replace, so it must still be the
      // unedited copy planned above, not one another process just edited.
      if (lp.action === "update" && !sameHash(dst, plan.state.bundled[lp.entry.rel] ?? "")) {
        throw new Error(`${lp.entry.rel} changed during install; run it again`);
      }
      if (lp.action === "replace" || lp.action === "update") backup.take(lp.entry.rel, "move");
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (lp.entry.kind === "bundled-skill") {
        // Copy into a staging folder (not a skill root), then rename into
        // place: a failed copy never leaves a half-written skill behind.
        if (!staging) {
          fs.mkdirSync(p.home, { recursive: true });
          staging = fs.mkdtempSync(path.join(p.home, ".big-brain-staging-"));
        }
        const staged = path.join(staging, path.basename(dst));
        fs.cpSync(lp.entry.src, staged, {
          recursive: true,
          filter: (src) => !isByproduct(path.basename(src)),
        });
        fs.renameSync(staged, dst);
        undo.push(() => fs.rmSync(dst, { recursive: true, force: true }));
      } else {
        fs.symlinkSync(lp.entry.src, dst);
        undo.push(() => fs.unlinkSync(dst));
      }
    }

    const { settingsWrite, newSettingsText } = plan;
    const settingsRel = p.agent.settingsFile;
    if (settingsRel && p.settingsFile && settingsWrite !== null && newSettingsText !== null) {
      // Refuse if the settings changed while we were planning.
      if ((readText(settingsWrite) ?? "") !== plan.settingsText) {
        throw new Error(`${plan.settingsFile} changed during install; run it again`);
      }
      const existed = fs.existsSync(settingsWrite);
      if (existed) backup.take(settingsRel, "copy", p.settingsFile);
      atomicWrite(settingsWrite, newSettingsText);
      undo.push(() =>
        existed ? atomicWrite(settingsWrite, plan.settingsText) : fs.unlinkSync(settingsWrite),
      );
    }

    if (opts.prune) {
      const linkedNow = new Set(
        plan.links.filter((l) => l.entry.kind !== "bundled-skill").map((l) => l.entry.rel),
      );
      for (const rel of plan.stale) {
        if (!isStaleLink(p, rel, linkedNow)) continue; // re-checked right before deleting
        const dst = path.join(p.home, rel);
        const target = fs.readlinkSync(dst);
        fs.unlinkSync(dst);
        undo.push(() => fs.symlinkSync(target, dst));
        report.pruned.push(rel);
      }
    }

    const settingsState: Record<string, Json> = { ...plan.state.settings };
    for (const s of plan.settings) {
      if (s.action === "ok" || s.action === "add" || s.action === "update") {
        settingsState[s.id] = clone(s.wanted as Json);
      } else if (["remove", "edited-kept", "forget"].includes(s.action)) {
        delete settingsState[s.id];
      }
    }
    const links = plan.links
      .filter((l) => l.entry.kind !== "bundled-skill" && l.action !== "conflict")
      .map((l) => l.entry.rel);
    const keptStale = opts.prune ? [] : plan.stale;
    // Record what each bundled copy holds when big-brain wrote it or it matches
    // the package. A copy left as it was keeps its record, even while a vault
    // skill of the same name waits on --replace; a vault link drops it.
    const bundled: Record<string, string> = { ...plan.state.bundled };
    for (const l of plan.links) {
      const rel = l.entry.rel;
      if (l.entry.kind === "bundled-skill") {
        if (["copy", "update", "replace"].includes(l.action) || l.state === "copied") {
          bundled[rel] = treeHash(l.entry.src);
        }
      } else if (l.action === "link" || l.action === "replace" || l.action === "none") {
        delete bundled[rel];
      }
    }
    writeState(p, {
      ...plan.state,
      links: [...links, ...keptStale].sort(),
      settings: settingsState,
      bundled,
    });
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
      keep = true;
      const where = [staging, backup.used ? backup.dir : null].filter(Boolean).join(" and ");
      throw new Error(
        `Install failed and could not be fully rolled back: ${(err as Error).message}. Nothing was deleted; originals are in ${where}`,
      );
    }
    throw new Error(`Install failed and was rolled back: ${(err as Error).message}`);
  } finally {
    if (staging && !keep) removeTree(staging);
  }
  report.backupDir = backup.used ? backup.dir : null;
  return report;
}

// ---------------------------------------------------------------------------
// Status

export interface StatusReport extends InstallReport {
  overrideActive: string | null;
  localSkills: string[];
}

export function agentStatus(p: AgentPaths): StatusReport {
  const report = installAgent(p, { dryRun: true });
  const override = p.agent.instructionsOverride
    ? path.join(p.home, p.agent.instructionsOverride)
    : null;
  const managed = new Set(report.links.map((l) => l.entry.rel));
  const localSkills: string[] = [];
  const skillRoot = path.join(p.home, p.agent.skillsDir);
  if (fs.existsSync(skillRoot)) {
    for (const entry of fs.readdirSync(skillRoot, { withFileTypes: true })) {
      const rel = `${p.agent.skillsDir}/${entry.name}`;
      if (entry.name.startsWith(".") || managed.has(rel)) continue;
      const abs = path.join(skillRoot, entry.name);
      if (fs.existsSync(path.join(abs, "SKILL.md"))) localSkills.push(entry.name);
    }
  }
  return {
    ...report,
    overrideActive: override && fs.existsSync(override) ? override : null,
    localSkills: localSkills.sort(),
  };
}

// ---------------------------------------------------------------------------
// Save: capture something set up on this machine into the vault

export interface SaveResult {
  saved: { rel: string; vaultPath: string }[];
  settings: { key: string; value: Json }[];
  /** Vault-relative paths written, for the commit. */
  touched: string[];
  backupDir: string | null;
}

function vaultTarget(p: AgentPaths, rel: string, isDir: boolean): string {
  if (rel === p.agent.instructionsFile) return path.join(p.profile, INSTRUCTIONS);
  const skillPrefix = `${p.agent.skillsDir}/`;
  if (rel.startsWith(skillPrefix)) {
    const name = rel.slice(skillPrefix.length);
    if (!isDir || name.includes("/")) {
      throw new Error(`${rel}: save a whole skill folder (${p.agent.skillsDir}/<name>)`);
    }
    return path.join(p.profile, SKILLS, name);
  }
  return path.join(p.profile, FILES, rel);
}

/** Refuse anything inside a directory that should not land in a vault. */
function checkTree(p: AgentPaths, abs: string, rel: string): void {
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink())
    throw new Error(`${rel} is a symlink; save the file it points to instead`);
  checkManageable(p, rel, "save");
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(abs)) {
      if (!isByproduct(name)) checkTree(p, path.join(abs, name), `${rel}/${name}`);
    }
  }
}

/** Every ancestor of target inside the vault must be a real directory (no symlink escapes). */
function checkVaultParents(vaultDir: string, target: string): void {
  const rel = path.relative(vaultDir, target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`${target} is outside the vault; refusing to write there`);
  }
  let dir = path.dirname(target);
  while (dir.startsWith(vaultDir) && dir !== vaultDir) {
    if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) {
      throw new Error(`${dir} is a symlink; refusing to write through it`);
    }
    dir = path.dirname(dir);
  }
}

export function saveToProfile(
  p: AgentPaths,
  _vaultDir: string, // kept for callers; every check uses the canonical p.vault
  rels: string[],
  settingKeys: string[],
  opts: { force?: boolean } = {},
): SaveResult {
  const result: SaveResult = { saved: [], settings: [], touched: [], backupDir: null };

  // Validate everything before changing anything.
  const settingsRel = p.agent.settingsFile;
  if (settingKeys.length > 0 && (!settingsRel || !p.settingsFile)) {
    throw new Error(
      `big-brain manages no settings for ${p.agent.label}, so it can't save a setting`,
    );
  }
  const wanted = [...new Set(rels.map(normalizeRel))].sort();
  for (let i = 0; i < wanted.length; i++) {
    for (let j = i + 1; j < wanted.length; j++) {
      if ((wanted[j] as string).startsWith(`${wanted[i]}/`)) {
        throw new Error(`${wanted[j]} is inside ${wanted[i]}; save one or the other`);
      }
    }
  }
  const jobs = wanted.map((rel) => {
    const parent = parentProblem(p.home, rel);
    if (parent) throw new Error(`${rel}: ${parent}; refusing to read or write through it`);
    const abs = path.join(p.home, rel);
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st) throw new Error(`${rel} does not exist in ${p.home}`);
    if (st.isSymbolicLink()) {
      const target = readLinkAbs(abs);
      if (target?.startsWith(`${p.profile}${path.sep}`)) return null; // already saved
      throw new Error(`${rel} is a symlink to ${target}; save the file it points to instead`);
    }
    checkTree(p, abs, rel);
    if (st.isDirectory() && !rel.startsWith(`${p.agent.skillsDir}/`)) {
      throw new Error(`${rel} is a folder; save its files one by one`);
    }
    if (st.isDirectory() && !fs.existsSync(path.join(abs, "SKILL.md"))) {
      throw new Error(`${rel} has no SKILL.md`);
    }
    const target = vaultTarget(p, rel, st.isDirectory());
    checkVaultParents(p.vault, target);
    if (st.isDirectory()) {
      const source = path.join(path.dirname(p.profile), SKILLS, path.basename(target));
      if (isGeneratedSkill(target) || fs.existsSync(source)) {
        throw new Error(
          `${rel}: the vault renders this skill from ${toRel(path.relative(p.vault, source))}; put the change there and run big-brain agents render`,
        );
      }
    }
    if (fs.existsSync(target) && !opts.force) {
      throw new Error(
        `${toRel(path.relative(p.vault, target))} already exists in the vault (use --force to overwrite)`,
      );
    }
    return { rel, abs, target };
  });

  // Settings: copy each key's current value into the fragment, and record it
  // as applied in exactly the leaf form install uses, so the next install
  // sees it as already in place (never as something to remove).
  let fragmentFile: string | null = null;
  let fragmentText: string | null = null;
  const savedLeaves = new Map<string, Json>();
  const retired = new Set<string>();
  if (settingKeys.length > 0 && settingsRel && p.settingsFile) {
    fragmentFile = path.join(p.profile, settingsRel);
    const current = parseSettings(
      readText(settingsTarget(p.settingsFile)) ?? "",
      p.agent.format,
      p.settingsFile,
    );
    if (fs.lstatSync(fragmentFile, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Symlinks are not allowed in an agent profile: ${settingsRel}`);
    }
    const oldText = readText(fragmentFile) ?? "";
    const fragment = parseSettings(oldText, p.agent.format, `vault ${settingsRel}`);
    const added: Record<string, Json> = {};
    for (const key of settingKeys) {
      const keyPath = key.split(".").filter(Boolean);
      if (keyPath.length === 0) throw new Error(`Empty setting key: ${key}`);
      if (keyPath[0] === "hooks") {
        throw new Error("Hooks are not saved by key; add them to the vault fragment by hand");
      }
      const value = getAt(current, { kind: "key", path: keyPath });
      if (value === undefined) throw new Error(`${key} is not set in ${settingsRel}`);
      setAt(added, { kind: "key", path: keyPath }, clone(value));
      result.settings.push({ key, value });
    }
    for (const [id, value] of fragmentLeaves(added, p.agent)) savedLeaves.set(id, value);
    // A saved key replaces its whole subtree: parts removed on this machine
    // must leave the vault too, and stop being tracked here.
    const prefixes = settingKeys.map((k) => k.split(".").filter(Boolean));
    const under = (id: string) => {
      const leaf = parseLeafId(id);
      return leaf.kind === "key" && prefixes.some((pre) => pre.every((k, i) => leaf.path[i] === k));
    };
    const stale: Record<string, Json> = {};
    for (const [id, value] of fragmentLeaves(fragment, p.agent)) {
      if (under(id) && !savedLeaves.has(id)) stale[id] = value;
    }
    for (const id of Object.keys(readState(p).settings)) {
      if (under(id) && !savedLeaves.has(id)) retired.add(id);
    }
    const plans = planSettings(fragment, savedLeaves, stale, true);
    if (p.agent.format === "json") {
      fragmentText = `${JSON.stringify(applySettingPlans(fragment, plans), null, 2)}\n`;
    } else {
      try {
        fragmentText = editToml(oldText, plans); // keeps the fragment's comments
      } catch {
        fragmentText = stringifyToml(applySettingPlans(fragment, plans) as never);
      }
    }
    const saved = parseSettings(fragmentText, p.agent.format, "new fragment");
    fragmentLeaves(saved, p.agent);
    for (const s of result.settings) {
      const got = getAt(saved, { kind: "key", path: s.key.split(".").filter(Boolean) });
      const emptied = isPlainObject(s.value) && Object.keys(s.value).length === 0;
      if (!(deepEqual(got, s.value) || (emptied && (got === undefined || deepEqual(got, {}))))) {
        throw new Error(
          `Could not save ${s.key} exactly; edit ${settingsRel} in the vault by hand`,
        );
      }
    }
  }

  // Apply, undoing completed steps if one fails.
  const backup = new Backup(p.home, p.backupRoot);
  const undo: (() => void)[] = [];
  const state = readState(p);
  // Created on first use with a unique name; only this folder is ever cleaned up.
  let scratch: string | null = null;
  let keep = false;
  try {
    for (const [n, job] of jobs.entries()) {
      if (!job) continue;
      // Stage the new copy and move any old one aside, both by rename inside
      // the profile's scratch folder (never scanned as skills or files): the
      // vault never holds a half-deleted or half-copied entry.
      if (!scratch) {
        fs.mkdirSync(p.profile, { recursive: true });
        scratch = fs.mkdtempSync(path.join(p.profile, ".big-brain-tmp-"));
      }
      const staged = path.join(scratch, `new-${n}`);
      fs.cpSync(job.abs, staged, {
        recursive: true,
        preserveTimestamps: true,
        filter: (src) => !isByproduct(path.basename(src)), // byproducts stay behind
      });
      if (fs.existsSync(job.target)) {
        const aside = path.join(scratch as string, `old-${n}`);
        fs.renameSync(job.target, aside);
        undo.push(() => {
          fs.rmSync(job.target, { recursive: true, force: true });
          fs.renameSync(aside, job.target);
        });
      }
      fs.mkdirSync(path.dirname(job.target), { recursive: true });
      fs.renameSync(staged, job.target);
      undo.push(() => fs.rmSync(job.target, { recursive: true, force: true }));
      backup.take(job.rel, "move");
      fs.symlinkSync(job.target, job.abs);
      undo.push(() => fs.unlinkSync(job.abs));
      result.saved.push({ rel: job.rel, vaultPath: job.target });
      result.touched.push(toRel(path.relative(p.vault, job.target)));
      if (!state.links.includes(job.rel)) state.links.push(job.rel);
    }
    if (fragmentFile !== null && fragmentText !== null) {
      const file = fragmentFile;
      checkVaultParents(p.vault, file);
      const oldFragment = readText(file);
      atomicWrite(file, fragmentText);
      undo.push(() =>
        oldFragment === null ? fs.unlinkSync(file) : atomicWrite(file, oldFragment),
      );
      result.touched.push(toRel(path.relative(p.vault, file)));
      for (const id of retired) delete state.settings[id];
      for (const [id, value] of savedLeaves) state.settings[id] = clone(value);
    }
    state.links.sort();
    writeState(p, state);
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
      keep = true;
      const where = [scratch, backup.used ? backup.dir : null].filter(Boolean).join(" and ");
      throw new Error(
        `Save failed and could not be fully rolled back: ${(err as Error).message}. Nothing was deleted; originals are in ${where}`,
      );
    }
    throw new Error(`Save failed and was rolled back: ${(err as Error).message}`);
  } finally {
    if (scratch && !keep) removeTree(scratch);
  }
  result.backupDir = backup.used ? backup.dir : null;
  return result;
}
