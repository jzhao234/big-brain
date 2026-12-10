/**
 * Import a Mem (mem.ai) export into the vault.
 *
 * Mem's current export is a folder: `notes/` (one markdown file per note),
 * `collections/` (an index per collection, linking to its notes),
 * `attachments/` (files the notes link to, relatively) and, when something
 * couldn't be exported, `export-report.md`. Older exports were a single
 * `export.json`: an array of `{ id, markdown }`. Mem doesn't document file
 * naming, frontmatter or link syntax, so anything this doesn't recognize is
 * kept as written rather than guessed at.
 *
 * Notes land flat in one folder (default `imports/mem`), named by title.
 * Relative links between notes become wikilinks, links to attachments are
 * repointed at the copied files, and each collection becomes a tag on its
 * notes. Every write goes through the vault's batch writer: existing files
 * are skipped, never replaced, and the whole import is one commit.
 */

import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter, stringifyNote } from "./frontmatter.js";
import { asStringArray, fencedLines, nameKey, safeFilename, toLF, toPosix } from "./util.js";
import type { Vault } from "./vault.js";

export const MEM_DEFAULT_FOLDER = "imports/mem";

/** One planned file and whether it is new. */
export interface MemImportItem {
  /** Where it came from, relative to the export (`notes/Idea.md`, `export.json#id`). */
  from: string;
  /** Where it goes, relative to the vault. */
  to: string;
  status: "add" | "exists";
}

export interface MemImportResult {
  layout: "folder" | "json";
  folder: string;
  notes: MemImportItem[];
  attachments: MemImportItem[];
  /** Tags made from collections. */
  collections: string[];
  /** Notes named apart from their title to keep names unique (" (Mem)", " 2"). */
  renamed: number;
  /** Where Mem's own report of what it couldn't export went, if there was one. */
  report?: string;
  /** Relative links whose target isn't in the export, left as written: `from → target`. */
  unresolvedLinks: string[];
  /** Export entries not imported: links, special files, unreadable or unparsable ones. */
  skipped: string[];
  dryRun: boolean;
}

interface MemDoc {
  /** Export-relative posix path, or `export.json#<id>`. */
  from: string;
  /** Folder links in it are relative to (export-relative posix). */
  dir: string;
  /** File stem or id, the title of last resort. */
  stem: string;
  data: Record<string, unknown>;
  body: string;
  /** Frontmatter that didn't parse is kept in the body instead. */
  badFrontmatter?: boolean;
  extra?: Record<string, unknown>;
}

interface MemExport {
  layout: "folder" | "json";
  notes: MemDoc[];
  collections: MemDoc[];
  report?: MemDoc;
  /** Export-relative posix path → absolute file. */
  files: Map<string, string>;
  skipped: string[];
}

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/** Read a Mem export folder or export.json into memory (attachments by path only). */
export function readMemExport(source: string): MemExport {
  const stat = fs.statSync(source);
  if (stat.isFile()) {
    const head = Buffer.alloc(4);
    const fd = fs.openSync(source, "r");
    try {
      fs.readSync(fd, head, 0, 4, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (head.equals(ZIP_MAGIC)) {
      throw new Error(
        `${source} is a zip file. Unzip it first (for example \`unzip "${path.basename(source)}" -d mem-export\`), then import the folder.`,
      );
    }
    return readJsonExport(source);
  }
  if (!stat.isDirectory()) throw new Error(`Not a file or folder: ${source}`);
  const hasNotesFolder = isRealDir(path.join(source, "notes"));
  if (!hasNotesFolder && isRealFile(path.join(source, "export.json"))) {
    return readJsonExport(path.join(source, "export.json"));
  }
  const exp: MemExport = {
    layout: "folder",
    notes: [],
    collections: [],
    files: new Map(),
    skipped: [],
  };
  walk(source, "", exp);
  const markdown = [...exp.files.keys()].filter((rel) => rel.toLowerCase().endsWith(".md")).sort();
  if (markdown.length === 0) {
    throw new Error(
      `No notes found in ${source}: expected Mem's export folder (with notes/) or its export.json`,
    );
  }
  for (const rel of markdown) {
    const abs = exp.files.get(rel)!;
    exp.files.delete(rel);
    let raw: string;
    try {
      raw = fs.readFileSync(abs, "utf8");
    } catch {
      exp.skipped.push(rel);
      continue;
    }
    const doc = markdownDoc(rel, raw);
    if (rel === "export-report.md") exp.report = doc;
    else if (rel.startsWith("collections/")) exp.collections.push(doc);
    else exp.notes.push(doc);
  }
  return exp;
}

function isRealDir(p: string): boolean {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isRealFile(p: string): boolean {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Collect regular files only. A symlink in an export is never followed: it
 * could pull a file from anywhere on this machine into the vault.
 */
function walk(root: string, rel: string, exp: MemExport): void {
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
    // Dot-files (.DS_Store) and macOS zip debris carry nothing of the user's.
    if (entry.name.startsWith(".") || entry.name === "__MACOSX") continue;
    if (entry.isDirectory()) walk(root, childRel, exp);
    else if (entry.isFile()) exp.files.set(childRel, path.join(root, childRel));
    else exp.skipped.push(childRel);
  }
}

function markdownDoc(rel: string, raw: string): MemDoc {
  const text = toLF(raw).replace(/^﻿/, "");
  const dir = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel);
  const stem = path.posix.basename(rel).replace(/\.md$/i, "");
  try {
    const { data, content } = parseFrontmatter(text);
    const plain = data !== null && typeof data === "object" && !Array.isArray(data);
    return { from: rel, dir, stem, data: plain ? data : {}, body: content };
  } catch {
    return { from: rel, dir, stem, data: {}, body: text, badFrontmatter: true };
  }
}

/** Mem's older export: a JSON array of `{ id, markdown }` (or `{ notes: [...] }`). */
function readJsonExport(file: string): MemExport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not a Mem export (${err instanceof Error ? err.message : err})`);
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === "object"
      ? ((parsed as Record<string, unknown>).notes ?? (parsed as Record<string, unknown>).mems)
      : undefined;
  if (!Array.isArray(list)) {
    throw new Error(`${file} is not a Mem export: expected a list of notes`);
  }
  const exp: MemExport = {
    layout: "json",
    notes: [],
    collections: [],
    files: new Map(),
    skipped: [],
  };
  list.forEach((item, i) => {
    const rec = item !== null && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const id =
      typeof rec.id === "string" || typeof rec.id === "number" ? String(rec.id) : `#${i + 1}`;
    const text = typeof rec.markdown === "string" ? rec.markdown : rec.content;
    if (typeof text !== "string") {
      exp.skipped.push(`export.json#${id}`);
      return;
    }
    const doc = markdownDoc(`export.json#${id}`, text);
    doc.dir = "";
    doc.stem = typeof rec.title === "string" && rec.title.trim() !== "" ? rec.title : id;
    const created = isoDay(rec.created ?? rec.createdAt ?? rec.created_at);
    doc.extra = { mem_id: id, ...(created && doc.data.created === undefined ? { created } : {}) };
    exp.notes.push(doc);
  });
  return exp;
}

function isoDay(v: unknown): string | undefined {
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
}

/** A note's title: frontmatter `title`, else its first `# ` heading, else its file name. */
function titleOf(doc: MemDoc): string {
  if (typeof doc.data.title === "string" && doc.data.title.trim() !== "")
    return doc.data.title.trim();
  const lines = doc.body.split("\n");
  const fenced = fencedLines(lines);
  for (let i = 0; i < lines.length; i++) {
    const m = !fenced[i] ? /^#\s+(.+?)\s*#*\s*$/.exec(lines[i]!) : null;
    if (m) return m[1]!;
  }
  return doc.stem;
}

/** A collection's name as a tag: lower case, words joined by `-`. */
export function collectionTag(name: string): string {
  const tag = name
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_/-]+/gu, "-")
    .replace(/-*\/[-/]*/g, "/")
    .replace(/^[-/]+|[-/]+$/g, "");
  return tag === "" ? "collection" : /^\p{L}/u.test(tag) ? tag : `c-${tag}`;
}

interface Planned {
  doc: MemDoc;
  to: string;
  /** How a wikilink names it: its file name, unique in the vault. */
  link: string;
  title: string;
  tags: string[];
  /** Named apart from its title to stay unique. */
  renamed: boolean;
}

/** A title or file name as a file name the vault will see on every system. */
function fileStem(name: string): string {
  // A leading dot would hide the note from the vault (and from Obsidian).
  const stem = safeFilename(name).replace(/^[.\s]+/, "");
  // Windows reserves these names whatever the extension.
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem) ? `${stem} note` : stem;
}

/** `base` with " n" added before `ext`, its last segment kept under the 255-byte name limit. */
function numbered(base: string, n: number, ext: string): string {
  const suffix = n === 1 ? "" : ` ${n}`;
  const slash = base.lastIndexOf("/");
  const dir = base.slice(0, slash + 1);
  let name = base.slice(slash + 1);
  while (name !== "" && Buffer.byteLength(name + suffix + ext) > 240)
    name = [...name].slice(0, -1).join("");
  return `${dir}${name}${suffix}${ext}`;
}

/** NFC and lower case: macOS can hand back file names in NFD, and links may differ in case. */
function pathKey(p: string): string {
  return p.normalize("NFC").toLowerCase();
}

/**
 * Paths looked up exactly (after NFC) first, then ignoring letter case only
 * when that names a single entry: Chart.png and chart.png stay apart.
 */
function pathIndex<T>(entries: Array<[string, T]>): (p: string) => T | undefined {
  const exact = new Map<string, T>();
  const folded = new Map<string, T[]>();
  for (const [p, value] of entries) {
    exact.set(p.normalize("NFC"), value);
    folded.set(pathKey(p), [...(folded.get(pathKey(p)) ?? []), value]);
  }
  return (p) => {
    const hit = exact.get(p.normalize("NFC"));
    if (hit !== undefined) return hit;
    const loose = folded.get(pathKey(p));
    return loose?.length === 1 ? loose[0] : undefined;
  };
}

/**
 * Plan an import, then write it unless `dryRun`. Nothing in the vault is
 * replaced: a planned file that already exists is reported and skipped.
 * A dry run makes the same checks as a real one.
 */
export function importMem(
  vault: Vault,
  source: string,
  opts: {
    folder?: string;
    dryRun?: boolean;
    onProgress?: (done: number, total: number) => void;
  } = {},
): MemImportResult {
  const folder = toPosix(opts.folder ?? MEM_DEFAULT_FOLDER).replace(/^\/+|\/+$/g, "");
  if (folder === "" || folder.split("/").some((s) => s === ".." || s === "." || s === "")) {
    throw new Error(`Import folder must be a plain folder inside the vault: ${opts.folder}`);
  }
  const exp = readMemExport(source);
  // A collection's links are read twice (for tags, then rewritten): report each once.
  const unresolved = new Set<string>();
  const taken = (rel: string) => {
    try {
      fs.lstatSync(path.join(vault.dir, rel));
      return true;
    } catch {
      return false;
    }
  };
  // What an earlier import put where: running the same export again finds
  // its own notes by their `mem_file` stamp and skips them.
  const froms = new Set(
    [...exp.notes, ...exp.collections, ...(exp.report ? [exp.report] : [])].map((d) => d.from),
  );
  const stamped = new Map<string, unknown>();
  // Every name a link can resolve to (file name, title, alias), except this
  // export's own earlier import: an imported note must not share one, or
  // the vault's existing [[links]] would become ambiguous.
  const reserved = new Set<string>();
  for (const n of vault.notes(true)) {
    stamped.set(nameKey(n.path), n.frontmatter.mem_file);
    const mine = typeof n.frontmatter.mem_file === "string" && froms.has(n.frontmatter.mem_file);
    if (mine) continue;
    for (const name of [path.posix.basename(n.path, ".md"), n.title, ...n.aliases]) {
      reserved.add(nameKey(name));
    }
  }

  // Names: one file per note, flat, by title, each name used once. A name
  // the vault already has gets " (Mem)"; a clash within the import, or with
  // a file that isn't this note's earlier import, gets " 2", " 3".
  const used = new Set<string>();
  const place = (doc: MemDoc, dir: string, title: string): Planned => {
    const natural = fileStem(title) || fileStem(doc.stem) || "Untitled";
    let base = natural;
    if (reserved.has(nameKey(base)) || reserved.has(nameKey(title))) base = `${base} (Mem)`;
    const free = (stem: string) => {
      const rel = `${dir}/${stem}.md`;
      if (used.has(nameKey(stem)) || reserved.has(nameKey(stem))) return false;
      return !taken(rel) || stamped.get(nameKey(rel)) === doc.from;
    };
    let stem = numbered(base, 1, "");
    for (let n = 2; !free(stem); n++) stem = numbered(base, n, "");
    used.add(nameKey(stem));
    // Renamed to stay unique: the title follows, so links by title stay unambiguous.
    return { doc, to: `${dir}/${stem}.md`, link: stem, title, tags: [], renamed: stem !== natural };
  };
  const notes = exp.notes.map((doc) => place(doc, folder, titleOf(doc)));
  const collections = exp.collections.map((doc) =>
    place(doc, `${folder}/collections`, titleOf(doc)),
  );
  const report = exp.report ? place(exp.report, folder, "Mem export report") : undefined;
  // Its own heading ("Export report") would otherwise be its title.
  if (report) report.renamed = true;
  const all = [...notes, ...collections, ...(report ? [report] : [])];
  const noteSet = new Set(notes);

  const byFrom = pathIndex(all.map((p) => [p.doc.from, p]));
  // Every name a [[link]] in the export may use for a note: its title, file
  // name, Mem id, and path inside the export. A name several notes share
  // (fifty "Weekly Standup" meetings) is ambiguous and never guessed at.
  const byName = new Map<string, Set<Planned>>();
  for (const p of notes) {
    const inExport = p.doc.from.replace(/\.md$/i, "");
    const names = [p.title, p.doc.stem, inExport, inExport.replace(/^notes\//, "")];
    if (typeof p.doc.extra?.mem_id === "string") names.push(p.doc.extra.mem_id);
    for (const name of names) {
      const key = nameKey(name.normalize("NFC"));
      byName.set(key, (byName.get(key) ?? new Set()).add(p));
    }
  }
  const named = (name: string): Planned | "ambiguous" | undefined => {
    const hits = byName.get(nameKey(name.normalize("NFC")));
    if (!hits) return undefined;
    return hits.size === 1 ? [...hits][0] : "ambiguous";
  };

  // Attachments and any other non-note file keep their export path under
  // the folder. A different file already there, or one differing only in
  // letter case (the same file on macOS and Windows), gets " 2", " 3".
  const attachments = new Map<string, string>();
  const attachedKeys = new Set<string>();
  for (const rel of [...exp.files.keys()].sort()) {
    const ext = path.posix.extname(rel);
    const base = `${folder}/${rel.slice(0, rel.length - ext.length)}`;
    const clash = (to: string) =>
      attachedKeys.has(pathKey(to)) ||
      (taken(to) && !sameFile(path.join(vault.dir, to), exp.files.get(rel)!));
    let to = numbered(base, 1, ext);
    for (let n = 2; clash(to); n++) to = numbered(base, n, ext);
    attachedKeys.add(pathKey(to));
    attachments.set(rel, to);
  }
  const byAttachment = pathIndex([...attachments]);

  const resolveTarget = (fromDir: string, target: string): Planned | string | undefined => {
    const resolved = path.posix.normalize(path.posix.join(fromDir, target));
    if (resolved.startsWith("../") || resolved === "..") return undefined;
    return byFrom(resolved) ?? byFrom(`${resolved}.md`) ?? byAttachment(resolved);
  };

  // Collections → tags on the notes they link to.
  const collectionTags: string[] = [];
  for (const c of collections) {
    const tag = collectionTag(c.title);
    if (!collectionTags.includes(tag)) collectionTags.push(tag);
    c.tags.push(tag);
    forEachLink(c.doc.body, (link) => {
      let member: Planned | "ambiguous" | string | undefined;
      if (link.kind === "wiki") member = named(link.target);
      else if (link.relative !== undefined) member = resolveTarget(c.doc.dir, link.relative);
      if (member === "ambiguous") {
        unresolved.add(`${c.doc.from} → ${link.raw} (several notes have this name)`);
      } else if (typeof member === "object" && noteSet.has(member) && !member.tags.includes(tag)) {
        member.tags.push(tag);
      }
      return undefined;
    });
  }

  const render = (p: Planned): string => {
    const relativeHref = (hit: Planned | string) => {
      const to = typeof hit === "object" ? hit.to : hit;
      const rel = path.posix.relative(path.posix.dirname(p.to), to);
      return rel.split("/").map(encodePathSegment).join("/");
    };
    const body = forEachLink(p.doc.body, (link) => {
      if (link.kind === "wiki") {
        const target = named(link.target);
        if (target === "ambiguous") {
          unresolved.add(`${p.doc.from} → ${link.raw} (several notes have this name)`);
          return undefined;
        }
        if (!target || target.link === link.target) return undefined;
        // Keep the words the reader saw.
        const alias = link.alias ?? `|${link.target}`;
        return `${link.embed ? "!" : ""}[[${target.link}${link.heading ?? ""}${alias}]]`;
      }
      if (link.relative === undefined) return undefined;
      const hit = resolveTarget(p.doc.dir, link.relative);
      if (hit === undefined) {
        unresolved.add(`${p.doc.from} → ${link.raw}`);
        return undefined;
      }
      const fragment = link.fragment !== undefined ? `#${link.fragment}` : "";
      if (link.kind !== "markdown") {
        // These forms need a path, not a wikilink.
        return link.rebuild(`${relativeHref(hit)}${fragment}`);
      }
      if (typeof hit === "object") {
        const alias =
          link.text !== "" && link.text !== hit.link ? `|${link.text.replace(/\|/g, "-")}` : "";
        return `${link.embed ? "!" : ""}[[${hit.link}${fragment}${alias}]]`;
      }
      return `${link.embed ? "!" : ""}[${link.text}](${relativeHref(hit)}${fragment}${link.title})`;
    });
    const existing = asStringArray(p.doc.data.tags).map((t) => t.replace(/^#/, ""));
    const existingKeys = new Set(existing.map(nameKey));
    const tags = [...existing, ...p.tags.filter((t) => !existingKeys.has(t))];
    const data: Record<string, unknown> = {
      ...p.doc.data,
      // A renamed note's title follows its file name, keeping Mem's in mem_title.
      ...(p.renamed
        ? { title: p.link, ...(p.title !== p.link ? { mem_title: p.title } : {}) }
        : {}),
      ...(tags.length > existing.length ? { tags } : {}),
      ...(p.doc.extra ?? {}),
      imported_from: "mem",
      mem_file: p.doc.from,
    };
    return stringifyNote(body, data);
  };

  const rendered = all.map((p) => ({ plan: p, content: render(p) }));
  for (const p of all) {
    if (p.doc.badFrontmatter) exp.skipped.push(`${p.doc.from} (frontmatter kept as text)`);
  }

  const count = notes.length;
  const written = vault.addFiles(
    [
      ...rendered.map(({ plan, content }) => ({ path: plan.to, content })),
      ...[...attachments].map(([from, to]) => ({ path: to, copyFrom: exp.files.get(from)! })),
    ],
    `big-brain: import ${count} note${count === 1 ? "" : "s"} from Mem into ${folder}`,
    { dryRun: opts.dryRun, onProgress: opts.onProgress },
  );
  const added = new Set(written.added);
  const status = (to: string): MemImportItem["status"] => (added.has(to) ? "add" : "exists");
  return {
    layout: exp.layout,
    folder,
    notes: rendered.map(({ plan }) => ({
      from: plan.doc.from,
      to: plan.to,
      status: status(plan.to),
    })),
    attachments: [...attachments].map(([from, to]) => ({ from, to, status: status(to) })),
    collections: collectionTags,
    renamed: all.filter((p) => p.renamed && p !== report).length,
    report: report?.to,
    unresolvedLinks: [...unresolved],
    skipped: exp.skipped,
    dryRun: opts.dryRun === true,
  };
}

/**
 * Same bytes in both files, compared a block at a time so a large file is
 * never read whole (a symlink in the vault never counts as the same).
 */
function sameFile(inVault: string, inExport: string): boolean {
  let a: number | undefined;
  let b: number | undefined;
  try {
    const stat = fs.lstatSync(inVault);
    if (!stat.isFile() || stat.size !== fs.statSync(inExport).size) return false;
    a = fs.openSync(inVault, "r");
    b = fs.openSync(inExport, "r");
    const bufA = Buffer.alloc(1 << 16);
    const bufB = Buffer.alloc(1 << 16);
    for (;;) {
      const n = fs.readSync(a, bufA, 0, bufA.length, null);
      const m = fs.readSync(b, bufB, 0, bufB.length, null);
      if (n !== m || !bufA.subarray(0, n).equals(bufB.subarray(0, m))) return false;
      if (n === 0) return true;
    }
  } catch {
    return false;
  } finally {
    if (a !== undefined) fs.closeSync(a);
    if (b !== undefined) fs.closeSync(b);
  }
}

/** A path segment for a link: also ( ) for markdown, and ' for an HTML attribute. */
function encodePathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[()']/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Where a link points, split up: the decoded relative path (if it is one) and the #fragment. */
interface Href {
  /** The path, decoded, when it is relative (no scheme, not `/` or `#`); any ?query dropped. */
  relative?: string;
  fragment?: string;
}

type Link =
  | {
      kind: "wiki";
      raw: string;
      embed: boolean;
      target: string;
      heading?: string;
      alias?: string;
    }
  | (Href & {
      kind: "markdown";
      raw: string;
      embed: boolean;
      text: string;
      /** A link title, with its leading space, as written. */
      title: string;
    })
  | (Href & {
      /** `[label]: path` (a reference definition) or an HTML `src`/`href` attribute. */
      kind: "reference" | "html";
      raw: string;
      /** The same text pointing at `href` instead. */
      rebuild: (href: string) => string;
    });

function parseHref(written: string): Href {
  const href = written.replace(/^<|>$/g, "");
  const hash = href.indexOf("#");
  const pathPart = (hash === -1 ? href : href.slice(0, hash)).replace(/\?.*$/, "");
  const fragment = hash === -1 ? undefined : href.slice(hash + 1);
  const relative =
    pathPart === "" || /^[a-z][a-z0-9+.-]*:/i.test(pathPart) || pathPart.startsWith("/")
      ? undefined
      : decodeSafe(pathPart);
  return { relative, fragment };
}

// A code span, a wikilink, an inline markdown link (target in <>, or without
// spaces and with balanced parentheses, as CommonMark allows), or an HTML
// src/href attribute.
const LINK_RE =
  /(`+)[^`]*?\1|(!?)\[\[([^\]|#\n]+?)(#[^\]|\n]*)?(\|[^\]\n]*)?\]\]|(!?)\[((?:[^\]\n\\]|\\.)*)\]\(\s*(<[^>\n]*>|(?:[^\s()<>]|\([^\s()<>]*\))+)((?:\s+(?:"[^"\n]*"|'[^'\n]*'))?)\s*\)|\b(src|href)=(["'])([^"'\n<>]*)\11/g;

// `[label]: target "title"`, a reference definition on its own line.
const REFERENCE_RE = /^(\s{0,3}\[[^\]\n]+\]:\s*)(<[^>\n]*>|\S+)(.*)$/;

/**
 * Visit every link outside code and replace it with what `fn` returns
 * (`undefined` keeps it as written).
 */
function forEachLink(body: string, fn: (link: Link) => string | undefined): string {
  const lines = body.split("\n");
  const fenced = fencedLines(lines);
  return lines
    .map((line, i) => {
      if (fenced[i]) return line;
      const ref = REFERENCE_RE.exec(line);
      if (ref) {
        const [, lead, target, rest] = ref as unknown as [string, string, string, string];
        const angled = target.startsWith("<");
        return (
          fn({
            kind: "reference",
            raw: line.trim(),
            ...parseHref(target),
            rebuild: (href) => `${lead}${angled ? `<${href}>` : href}${rest}`,
          }) ?? line
        );
      }
      return line.replace(
        LINK_RE,
        (
          raw,
          tick,
          wEmbed,
          wTarget,
          wHeading,
          wAlias,
          mEmbed,
          mText,
          mTarget,
          mTitle,
          attr,
          quote,
          value,
        ) => {
          if (tick !== undefined) return raw;
          if (wTarget !== undefined) {
            return (
              fn({
                kind: "wiki",
                raw,
                embed: wEmbed === "!",
                target: wTarget.trim(),
                heading: wHeading,
                alias: wAlias,
              }) ?? raw
            );
          }
          if (attr !== undefined) {
            return (
              fn({
                kind: "html",
                raw,
                ...parseHref(value as string),
                rebuild: (href) => `${attr}=${quote}${href}${quote}`,
              }) ?? raw
            );
          }
          return (
            fn({
              kind: "markdown",
              raw,
              embed: mEmbed === "!",
              text: mText as string,
              ...parseHref(mTarget as string),
              title: mTitle as string,
            }) ?? raw
          );
        },
      );
    })
    .join("\n");
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
