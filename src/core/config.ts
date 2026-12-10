import fs from "node:fs";
import path from "node:path";
import type { BrainConfig, EmbeddingsConfig } from "./types.js";

export const CONFIG_FILENAME = "brain.config.json";

export const DEFAULT_CONFIG: BrainConfig = {
  name: "Brain",
  folders: {
    inbox: "inbox",
    daily: "daily",
    projects: "projects",
    areas: "areas",
    notes: "notes",
    people: "people",
    reference: "reference",
    archive: "archive",
    templates: "templates",
    agents: "agents",
  },
  ignore: [],
  staleProjectDays: 21,
  git: { autoCommit: false, autoPush: false },
  embeddings: { enabled: true, model: "Xenova/all-MiniLM-L6-v2" },
  context: { maxChars: 4000, paths: [] },
  scopes: {},
};

/** A scope name: it becomes part of a URL path (`/mcp/<name>`). */
export const SCOPE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function loadConfig(vaultDir: string): BrainConfig {
  const file = path.join(vaultDir, CONFIG_FILENAME);
  if (!fs.existsSync(file)) {
    return {
      ...DEFAULT_CONFIG,
      folders: { ...DEFAULT_CONFIG.folders },
      embeddings: semanticSwitch({ ...DEFAULT_CONFIG.embeddings }),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const raw = validateConfig(parsed, file);
  const folders = { ...DEFAULT_CONFIG.folders, ...(raw.folders ?? {}) };
  // Known folders only: unknown keys are kept as written for extensions.
  for (const key of Object.keys(DEFAULT_CONFIG.folders) as Array<keyof typeof folders>) {
    folders[key] = normalizeFolder(folders[key], `${file}: folders.${key}`);
  }
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    folders,
    ignore: raw.ignore ?? [],
    git: { ...DEFAULT_CONFIG.git, ...(raw.git ?? {}) },
    embeddings: semanticSwitch({ ...DEFAULT_CONFIG.embeddings, ...(raw.embeddings ?? {}) }),
    context: { ...DEFAULT_CONFIG.context, ...(raw.context ?? {}) },
    scopes: Object.fromEntries(
      Object.entries(raw.scopes ?? {}).map(([name, scope]) => [
        name,
        {
          ...scope,
          include: scope.include.map((entry, i) => {
            const field = `${file}: scopes.${name}.include[${i}]`;
            const folder = normalizeFolder(entry, field);
            if (folder === "") throw new Error(`${field} must name a folder or file: ${entry}`);
            return folder;
          }),
        },
      ]),
    ),
  };
}

/**
 * `BIG_BRAIN_SEMANTIC=off` (or 0, false, no) turns semantic search off for
 * this process, whatever the vault says: for a quick run, CI, or tests that
 * must not load the add-on's model.
 */
function semanticSwitch(embeddings: EmbeddingsConfig): EmbeddingsConfig {
  const off = /^(off|0|false|no)$/i.test(process.env.BIG_BRAIN_SEMANTIC?.trim() ?? "");
  return off ? { ...embeddings, enabled: false } : embeddings;
}

/**
 * One spelling per folder, so `daily/`, `./daily`, and `daily` name the same
 * place in lookups, archive checks, and type inference as in writes.
 */
function normalizeFolder(folder: string, field: string): string {
  // Checked before normalizing, which would otherwise quietly turn
  // `/archive` into `archive`.
  if (/^([\\/]|[A-Za-z]:)/.test(folder.trim())) {
    throw new Error(`${field} must be relative to the vault: ${folder}`);
  }
  const segments = folder
    .trim()
    .split(/[\\/]+/)
    .filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) throw new Error(`${field} must stay inside the vault: ${folder}`);
  return segments.join("/");
}

const typeName = (v: unknown): string => typeof v;

/**
 * Check the shape of brain.config.json before defaults are merged in. Types
 * are not coerced: `"autoPush": "false"` is a string, and a truthy one, so it
 * would turn on the very feature it was meant to turn off.
 */
function validateConfig(value: unknown, file: string): Partial<BrainConfig> {
  const fail = (field: string, want: string): never => {
    throw new Error(`${file}: ${field} must be ${want}`);
  };
  const isObject = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObject(value)) fail("the top level", "a JSON object");
  const raw = value as Record<string, unknown>;
  const check = (obj: Record<string, unknown>, prefix: string, types: Record<string, string>) => {
    for (const [key, type] of Object.entries(types)) {
      if (obj[key] !== undefined && typeName(obj[key]) !== type) {
        fail(`${prefix}${key}`, type === "boolean" ? "true or false" : `a ${type}`);
      }
    }
  };
  check(raw, "", { name: "string", staleProjectDays: "number" });
  for (const [section, types] of [
    ["folders", Object.fromEntries(Object.keys(DEFAULT_CONFIG.folders).map((k) => [k, "string"]))],
    [
      "git",
      { autoCommit: "boolean", autoPush: "boolean", authorName: "string", authorEmail: "string" },
    ],
    ["embeddings", { enabled: "boolean", model: "string" }],
    ["context", { maxChars: "number" }],
  ] as const) {
    const sub = raw[section];
    if (sub === undefined) continue;
    if (!isObject(sub)) fail(section, "an object");
    check(sub as Record<string, unknown>, `${section}.`, types);
  }
  const paths = isObject(raw.context) ? raw.context.paths : undefined;
  if (paths !== undefined) {
    if (!Array.isArray(paths)) fail("context.paths", "a list of rules");
    for (const [i, rule] of (paths as unknown[]).entries()) {
      const at = `context.paths[${i}]`;
      if (!isObject(rule)) fail(at, "an object");
      const r = rule as Record<string, unknown>;
      // Relative paths would resolve against wherever the hook happens to
      // run, so a rule could match every directory.
      if (
        typeof r.path !== "string" ||
        !(r.path === "~" || r.path.startsWith("~/") || path.isAbsolute(r.path))
      ) {
        fail(`${at}.path`, 'an absolute path or one starting with "~/"');
      }
      if (r.projects !== undefined && typeof r.projects !== "string") {
        fail(`${at}.projects`, "a string");
      }
      if (
        r.notes !== undefined &&
        (!Array.isArray(r.notes) || !r.notes.every((n) => typeof n === "string"))
      ) {
        fail(`${at}.notes`, "a list of note paths or titles");
      }
    }
  }
  const maxChars = isObject(raw.context) ? raw.context.maxChars : undefined;
  if (maxChars !== undefined && !validMaxChars(maxChars)) {
    fail("context.maxChars", `a whole number from ${MIN_CONTEXT_CHARS} to ${MAX_CONTEXT_CHARS}`);
  }
  if (raw.scopes !== undefined) {
    if (!isObject(raw.scopes)) fail("scopes", "an object of named scopes");
    for (const [name, scope] of Object.entries(raw.scopes as Record<string, unknown>)) {
      const at = `scopes.${name}`;
      if (!SCOPE_NAME.test(name)) {
        fail(`${at}`, "named with lowercase letters, digits, - or _ (at most 32)");
      }
      if (!isObject(scope)) fail(at, "an object");
      const s = scope as Record<string, unknown>;
      if (
        !Array.isArray(s.include) ||
        s.include.length === 0 ||
        !s.include.every((e) => typeof e === "string" && e.trim().replace(/^\.\/?$/, "") !== "")
      ) {
        fail(`${at}.include`, "a list of the folders and files it may see, at least one");
      }
      if (s.readOnly !== undefined && typeof s.readOnly !== "boolean") {
        fail(`${at}.readOnly`, "true or false");
      }
      // A misspelled limit ("read_only") must not quietly leave a scope open.
      for (const key of Object.keys(s)) {
        if (key !== "include" && key !== "readOnly") {
          fail(`${at}.${key}`, "not set: a scope takes only include and readOnly");
        }
      }
    }
  }
  if (raw.ignore !== undefined) {
    if (!Array.isArray(raw.ignore) || !raw.ignore.every((g) => typeof g === "string")) {
      fail("ignore", "a list of glob strings");
    }
  }
  return raw as Partial<BrainConfig>;
}

export const MIN_CONTEXT_CHARS = 500;
export const MAX_CONTEXT_CHARS = 100_000;

/** A context size cap that leaves room for the footer and still caps something. */
export function validMaxChars(n: unknown): n is number {
  return (
    Number.isInteger(n) && (n as number) >= MIN_CONTEXT_CHARS && (n as number) <= MAX_CONTEXT_CHARS
  );
}

/**
 * Resolve the vault directory: explicit arg > BIG_BRAIN_VAULT env > walk up
 * from cwd looking for brain.config.json. Throws with guidance if none found.
 */
export function resolveVault(explicit?: string): string {
  if (explicit) {
    const dir = path.resolve(explicit);
    if (!fs.existsSync(dir)) throw new Error(`Vault directory does not exist: ${dir}`);
    return dir;
  }
  const env = process.env.BIG_BRAIN_VAULT;
  if (env && env.trim() !== "") {
    const dir = path.resolve(env);
    if (!fs.existsSync(dir))
      throw new Error(`BIG_BRAIN_VAULT points to a missing directory: ${dir}`);
    return dir;
  }
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, CONFIG_FILENAME))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `No vault found. Pass --vault <dir>, set BIG_BRAIN_VAULT, or run inside a directory containing ${CONFIG_FILENAME} (create one with \`big-brain init\`).`,
  );
}

/** Map top-level folder names to default note types. */
export function folderTypeMap(config: BrainConfig): Record<string, string> {
  const f = config.folders;
  return {
    [f.inbox]: "inbox",
    [f.daily]: "daily",
    [f.projects]: "project",
    [f.areas]: "area",
    [f.notes]: "note",
    [f.people]: "person",
    [f.reference]: "reference",
  };
}
