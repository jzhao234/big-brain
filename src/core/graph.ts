import path from "node:path";
import yaml from "js-yaml";
import type { Note } from "./types.js";
import type { Vault } from "./vault.js";

/** One note in the vault graph. */
export interface GraphNode {
  /** Vault-relative posix path; the node's identity. */
  id: string;
  title: string;
  type: string;
  /** Containing folder ("" at the vault root). */
  folder: string;
  /** Frontmatter `area`, when it is a string. */
  area?: string;
  /** Frontmatter `status`, when it is a string. */
  status?: string;
  tags: string[];
  archived: boolean;
  /** Wikilinks in this note that resolve to no note. */
  unresolved: number;
}

/** A resolved wikilink between two different notes, one per ordered pair. */
export interface GraphLink {
  source: string;
  target: string;
}

export interface VaultGraph {
  name: string;
  nodes: GraphNode[];
  links: GraphLink[];
}

/** A link from a note's body, resolved where possible. */
export interface NoteLinkView {
  /** The target as written in the wikilink. */
  target: string;
  /** Path of the note it resolves to; absent for a broken link. */
  path?: string;
  title?: string;
}

/** A frontmatter field the panel lists, with its value as display text. */
export interface NoteProperty {
  key: string;
  value: string;
}

/** Everything the note panel shows for one note. */
export interface NoteView {
  path: string;
  title: string;
  type: string;
  status?: string;
  area?: string;
  tags: string[];
  aliases: string[];
  archived: boolean;
  /** Frontmatter fields other than the ones shown above, as display text. */
  properties: NoteProperty[];
  body: string;
  modified: string;
  links: NoteLinkView[];
  backlinks: Array<{ path: string; title: string }>;
}

/** Fields the panel shows as the title or as chips, so not as properties. */
const SHOWN_FIELDS = new Set(["title", "type", "status", "area", "tags", "aliases"]);
const MAX_PROPERTY_CHARS = 500;

/**
 * A frontmatter value as display text. Nested values are written as one-line
 * YAML that keeps anchors as references, so a value built from YAML aliases
 * (or one that refers to itself) stays as small as the file it came from.
 */
function displayValue(value: unknown): string {
  let text: string;
  if (value === null || value === undefined) text = "";
  else if (typeof value !== "object") text = String(value);
  else if (Array.isArray(value) && value.every((v) => v === null || typeof v !== "object")) {
    text = value.map((v) => (v === null || v === undefined ? "" : String(v))).join(", ");
  } else {
    text = yaml.dump(value, { flowLevel: 0, lineWidth: -1 }).trim();
  }
  return text.length > MAX_PROPERTY_CHARS ? `${text.slice(0, MAX_PROPERTY_CHARS - 1)}…` : text;
}

function stringField(note: Note, key: string): string | undefined {
  const value = note.frontmatter[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Every note (archived ones included, flagged) and the resolved wikilinks between them. */
export function buildGraph(vault: Vault): VaultGraph {
  const notes = vault.notes(true);
  const nodes: GraphNode[] = [];
  const links: GraphLink[] = [];
  const seen = new Set<string>();

  for (const note of notes) {
    let unresolved = 0;
    for (const link of note.links) {
      const target = vault.resolveLink(link);
      if (!target) {
        unresolved++;
        continue;
      }
      if (target.path === note.path) continue;
      const key = `${note.path}\u0000${target.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({ source: note.path, target: target.path });
    }
    const folder = path.posix.dirname(note.path);
    nodes.push({
      id: note.path,
      title: note.title,
      type: note.type,
      folder: folder === "." ? "" : folder,
      area: stringField(note, "area"),
      status: stringField(note, "status"),
      tags: note.tags,
      archived: note.archived,
      unresolved,
    });
  }
  nodes.sort((a, b) => a.id.localeCompare(b.id));
  return { name: vault.config.name, nodes, links };
}

/**
 * The note at exactly this vault-relative path (no title or alias lookup, and
 * no trimming, so a request can only name a note the graph listed), or
 * undefined.
 */
export function noteView(vault: Vault, notePath: string): NoteView | undefined {
  const note = vault.notes(true).find((n) => n.path === notePath);
  if (!note) return undefined;

  const links: NoteLinkView[] = [];
  const targets = new Set<string>();
  for (const link of note.links) {
    if (targets.has(link.target)) continue;
    targets.add(link.target);
    const target = vault.resolveLink(link);
    links.push(
      target
        ? { target: link.target, path: target.path, title: target.title }
        : { target: link.target },
    );
  }
  // Matched by exact path, like the note itself (Vault.backlinks looks the
  // note up by name first, which trims the path).
  const backlinks = vault
    .notes(true)
    .filter(
      (n) => n.path !== note.path && n.links.some((l) => vault.resolveLink(l)?.path === note.path),
    )
    .map((n) => ({ path: n.path, title: n.title }))
    .sort((a, b) => a.title.localeCompare(b.title));

  return {
    path: note.path,
    title: note.title,
    type: note.type,
    status: stringField(note, "status"),
    area: stringField(note, "area"),
    tags: note.tags,
    aliases: note.aliases,
    archived: note.archived,
    properties: Object.entries(note.frontmatter)
      .filter(([key]) => !SHOWN_FIELDS.has(key))
      .map(([key, value]) => ({ key, value: displayValue(value) })),
    body: note.body,
    modified: new Date(note.mtimeMs).toISOString(),
    links,
    backlinks,
  };
}
