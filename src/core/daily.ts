import { randomUUID } from "node:crypto";
import { parseFrontmatter } from "./frontmatter.js";
import type { Note } from "./types.js";
import { isCalendarDate, nowStamp, todayISO } from "./util.js";
import type { Vault } from "./vault.js";

const DAILY_TEMPLATE = `## Focus

## Log

## Tasks

## Notes
`;

/** Render {{date}} / {{title}} placeholders in a template body. */
export function renderTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key: string) => vars[key] ?? m);
}

/**
 * Split a rendered template into its own frontmatter and body, so an
 * Obsidian-style template's `---` block becomes note metadata instead of a
 * second YAML block in the body. The note's own fields (type, created) win;
 * template tags are merged with the note's. A template whose frontmatter
 * doesn't parse is used whole as the body, as before.
 */
export function templateParts(rendered: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  try {
    const { data, content } = parseFrontmatter(rendered);
    const { type: _type, created: _created, ...frontmatter } = data;
    return { frontmatter, body: content };
  } catch {
    return { frontmatter: {}, body: rendered };
  }
}

/**
 * Render a note template into frontmatter and body. Placeholders become plain
 * tokens before the YAML is parsed and the values go back into the parsed
 * strings, so a title with quotes, a colon or a `#` can't break the YAML (and
 * silently drop the template's metadata) or change what it means.
 */
export function renderTemplateParts(
  tpl: string,
  vars: Record<string, string>,
): { frontmatter: Record<string, unknown>; body: string } {
  const nonce = randomUUID().replaceAll("-", "");
  const values = new Map<string, string>();
  const tokenized = tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key: string) => {
    const value = vars[key];
    if (value === undefined) return m;
    const token = `bbtpl${nonce}n${values.size}e`;
    values.set(token, value);
    return token;
  });
  const fill = (text: string): string =>
    values.size === 0
      ? text
      : text.replace(new RegExp(`bbtpl${nonce}n\\d+e`, "g"), (t) => values.get(t) ?? t);
  // YAML anchors can share a value or make it refer to itself; fill each
  // object once and keep those references, as js-yaml wrote them.
  const filled = new Map<object, unknown>();
  const deepFill = (v: unknown): unknown => {
    if (typeof v === "string") return fill(v);
    if (!v || typeof v !== "object") return v;
    const done = filled.get(v);
    if (done !== undefined) return done;
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      filled.set(v, out);
      for (const item of v) out.push(deepFill(item));
      return out;
    }
    const out: Record<string, unknown> = {};
    filled.set(v, out);
    for (const [k, x] of Object.entries(v)) out[fill(k)] = deepFill(x);
    return out;
  };
  const { frontmatter, body } = templateParts(tokenized);
  return { frontmatter: deepFill(frontmatter) as Record<string, unknown>, body: fill(body) };
}

/** Get (or create) the daily note for a date (default today). */
export function getDailyNote(vault: Vault, date?: string): Note {
  const day = date ?? todayISO();
  if (!isCalendarDate(day)) {
    throw new Error(`Invalid date (want YYYY-MM-DD): ${date}`);
  }
  const folder = vault.config.folders.daily;
  const rel = folder === "" ? `${day}.md` : `${folder}/${day}.md`;
  // Exact path only: `get` falls back to note names, which would hand back an
  // unrelated note called `2026-12-09` from another folder.
  const atPath = (): Note | undefined => {
    const note = vault.get(rel);
    return note?.path === rel ? note : undefined;
  };
  const existing = atPath();
  if (existing) return existing;
  const tpl = vault.template("daily");
  const { frontmatter, body } = tpl
    ? renderTemplateParts(tpl, { date: day, title: day })
    : { frontmatter: {}, body: DAILY_TEMPLATE };
  try {
    return vault.createNote({
      title: day,
      type: "daily",
      folder: vault.config.folders.daily,
      frontmatter,
      body,
    });
  } catch (error) {
    // Another process may have created this day's note after our initial read.
    vault.refresh();
    const raced = atPath();
    if (raced) return raced;
    throw error;
  }
}

/** Append a timestamped entry to today's Log section. */
export function logToDaily(vault: Vault, text: string, date?: string): Note {
  const note = getDailyNote(vault, date);
  return vault.appendToNote(note.path, `- ${nowStamp()} — ${text.trim()}`, "Log");
}
