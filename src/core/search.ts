import MiniSearch from "minisearch";
import type { Note, SearchOptions, SearchResult } from "./types.js";

/** A YYYY-MM-DD date as [start, end) in local time, whatever the clock change that day. */
export function localDay(date: string): [number, number] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const y = Number(m?.[1]);
  const mo = Number(m?.[2]);
  const d = Number(m?.[3]);
  // setFullYear, not new Date(y, …): the constructor reads years 0-99 as 19xx.
  const start = new Date(0);
  start.setFullYear(y, mo - 1, d);
  start.setHours(0, 0, 0, 0);
  if (!m || start.getFullYear() !== y || start.getMonth() !== mo - 1 || start.getDate() !== d) {
    throw new Error(`Not a date: ${date} (use YYYY-MM-DD)`);
  }
  // The next day's midnight on its own: a day can start at 01:00 when the
  // clocks change at midnight, and "start + 1 day" would keep that hour.
  const end = new Date(0);
  end.setFullYear(y, mo - 1, d + 1);
  end.setHours(0, 0, 0, 0);
  return [start.getTime(), end.getTime()];
}

/** Shared filter semantics for lexical and semantic search paths. */
export function noteMatchesFilters(note: Note, opts: SearchOptions): boolean {
  const tag = opts.tag?.replace(/^#/, "").toLowerCase();
  const folder = opts.folder ? opts.folder.replace(/\/+$/, "") : undefined;
  if (!opts.includeArchived && note.archived) return false;
  if (opts.type && note.type !== opts.type) return false;
  if (tag && !note.tags.includes(tag)) return false;
  if (folder && !note.path.startsWith(`${folder}/`)) return false;
  if (opts.status && String(note.frontmatter.status ?? "") !== opts.status) return false;
  if (opts.since !== undefined && note.mtimeMs < localDay(opts.since)[0]) return false;
  if (opts.until !== undefined && note.mtimeMs >= localDay(opts.until)[1]) return false;
  return true;
}

interface Doc {
  id: string;
  title: string;
  aliases: string;
  body: string;
  tags: string[];
  type: string;
}

function toDoc(note: Note): Doc {
  return {
    id: note.path,
    title: note.title,
    aliases: note.aliases.join(" "),
    body: note.body,
    tags: note.tags,
    type: note.type,
  };
}

/** Incremental full-text index over the vault's notes. */
export class SearchIndex {
  private mini: MiniSearch<Doc>;
  /** path -> the Note object last indexed; Vault replaces the object whenever it reparses. */
  private indexed = new Map<string, Note>();

  constructor() {
    this.mini = new MiniSearch<Doc>({
      fields: ["title", "aliases", "tags", "body"],
      storeFields: ["title", "type", "tags"],
      searchOptions: {
        boost: { title: 4, aliases: 3, tags: 2 },
        fuzzy: 0.15,
        prefix: true,
      },
    });
  }

  /** Sync the index with the current set of notes (add/replace/remove as needed). */
  sync(notes: Map<string, Note>): void {
    for (const [p, note] of notes) {
      const prev = this.indexed.get(p);
      if (prev === note) continue;
      if (prev !== undefined && this.mini.has(p)) this.mini.discard(p);
      this.mini.add(toDoc(note));
      this.indexed.set(p, note);
    }
    for (const p of [...this.indexed.keys()]) {
      if (!notes.has(p)) {
        if (this.mini.has(p)) this.mini.discard(p);
        this.indexed.delete(p);
      }
    }
  }

  search(query: string, notes: Map<string, Note>, opts: SearchOptions = {}): SearchResult[] {
    const limit = opts.limit ?? 20;
    // A bad date is the caller's mistake: say so once, not "no matches".
    if (opts.since !== undefined) localDay(opts.since);
    if (opts.until !== undefined) localDay(opts.until);

    const filter = (result: { id: string }): boolean => {
      const note = notes.get(result.id);
      return note !== undefined && noteMatchesFilters(note, opts);
    };

    const hits = this.mini.search(query, { filter });
    return hits.slice(0, limit).map((h) => {
      const note = notes.get(String(h.id))!;
      return {
        path: note.path,
        title: note.title,
        type: note.type,
        score: h.score,
        tags: note.tags,
        excerpt: note.excerpt,
        matches: Object.keys(h.match ?? {}),
      };
    });
  }
}
