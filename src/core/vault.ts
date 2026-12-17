import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { globSync } from "tinyglobby";
import { folderTypeMap, loadConfig } from "./config.js";
import { stringifyNote } from "./frontmatter.js";
import { autoCommit } from "./git.js";
import { type NoteVersion, noteState, type RevertSource, versionText } from "./history.js";
import { noteWritten } from "./note-writes.js";
import { parseNote } from "./parse.js";
import { SearchIndex } from "./search.js";
import type { BrainConfig, Note, NoteLink, SearchOptions, SearchResult } from "./types.js";
import { nameKey, openFence, safeFilename, todayISO, toLF, toPosix } from "./util.js";
import {
  assertInside,
  atomicWriteFile,
  canonicalNotePath,
  createFileExclusive,
  errorCode,
  realNotePath,
  withNoteLock,
} from "./write.js";

export interface VaultOptions {
  /** Refuse every note write (creating, changing, moving, reverting). */
  readOnly?: boolean;
  /**
   * Vault-relative folders and files this vault is limited to: notes
   * anywhere else are never read and can't be written.
   */
  include?: string[];
  /** The brain.config.json scope these limits came from, for messages. */
  scope?: string;
}

/** Whether anything, a dangling symlink included, is at this path. */
function pathTaken(abs: string): boolean {
  try {
    fs.lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

export interface CreateNoteInput {
  title: string;
  /** Note type; also decides the default folder. */
  type?: string;
  /** Explicit vault-relative folder, overrides the type default. */
  folder?: string;
  tags?: string[];
  body?: string;
  frontmatter?: Record<string, unknown>;
  /** Overwrite if a note with this path already exists (default false). */
  overwrite?: boolean;
  /**
   * On a filename collision, add a numeric suffix (`Title 2.md`) instead of
   * failing. Ignored when `overwrite` is set. Used by capture, which must
   * never lose a thought to a duplicate title.
   */
  unique?: boolean;
}

export class Vault {
  readonly dir: string;
  readonly config: BrainConfig;
  /** Every note write is refused. */
  readonly readOnly: boolean;
  /** The folders and files this vault is limited to; undefined for the whole vault. */
  readonly include: readonly string[] | undefined;
  /** The named scope this vault was opened with, if any. */
  readonly scope: string | undefined;
  private notesByPath = new Map<string, Note>();
  /** name key (title, alias, filename stem) -> matches, best first; rebuilt lazily. */
  private nameIndex: Map<string, NameMatch[]> | undefined;
  /** Per-path stat signature used to decide whether a file needs reparsing. */
  private signatures = new Map<string, string>();
  private index = new SearchIndex();
  private folderTypes: Record<string, string>;

  constructor(dir: string, options: VaultOptions = {}) {
    this.dir = path.resolve(dir);
    this.config = loadConfig(this.dir);
    this.readOnly = options.readOnly === true;
    this.include = options.include?.map((entry) => {
      const folder = this.vaultFolder(entry);
      if (folder === "") throw new Error("A scope must name a folder or file, not the whole vault");
      return folder;
    });
    this.scope = options.scope;
    this.folderTypes = folderTypeMap(this.config);
    this.refresh();
  }

  /**
   * Open a vault, optionally limited to a scope named in brain.config.json
   * `scopes`. `readOnly` adds to the scope's own setting; it never lifts it.
   */
  static open(dir: string, opts: { scope?: string; readOnly?: boolean } = {}): Vault {
    if (opts.scope === undefined) return new Vault(dir, { readOnly: opts.readOnly });
    const whole = loadConfig(path.resolve(dir));
    const scope = Object.hasOwn(whole.scopes, opts.scope) ? whole.scopes[opts.scope] : undefined;
    if (!scope) {
      const known = Object.keys(whole.scopes);
      throw new Error(
        `No scope named ${opts.scope} in brain.config.json${known.length > 0 ? ` (scopes: ${known.join(", ")})` : ""}`,
      );
    }
    return new Vault(dir, {
      include: scope.include,
      readOnly: opts.readOnly === true || scope.readOnly === true,
      scope: opts.scope,
    });
  }

  /**
   * Whether a vault-relative path is inside this vault's scope, by its path
   * and by where it really lives, so a symlink inside an included folder
   * can't reach a folder outside it, or outside the vault.
   */
  inScope(rel: string): boolean {
    const include = this.include;
    if (include === undefined) return true;
    const covered = (p: string) =>
      include.some((entry) => p === entry || p.startsWith(`${entry}/`));
    if (!covered(rel)) return false;
    // Where it really is must be covered too; somewhere outside the vault, or
    // a path that can't be resolved, is not.
    const real = realNotePath(this.dir, rel);
    return real !== undefined && covered(real);
  }

  /** Parse a file's text as the note at `rel`, whether or not the vault lists it. */
  private parseFile(rel: string, abs: string, raw: string): Note {
    return parseNote({
      relPath: rel,
      absPath: abs,
      raw,
      mtimeMs: 0,
      folderTypes: this.folderTypes,
      archiveFolder: this.config.folders.archive,
    });
  }

  /** Refuse a write in read-only mode or outside the scope, before anything changes. */
  private assertWritable(rel: string): void {
    if (this.readOnly) {
      throw new Error(
        `This vault is open read-only${this.scope ? ` (scope ${this.scope})` : ""}: ${rel} was not changed`,
      );
    }
    if (!this.inScope(rel)) {
      throw new Error(
        `${rel} is outside the folders this connection can use (${(this.include ?? []).join(", ")})`,
      );
    }
  }

  /** Which files a scan skips: tooling folders, templates, agents, and `ignore` globs. */
  private scanOptions() {
    return {
      ignore: [
        "node_modules/**",
        ".git/**",
        ".obsidian/**",
        ".trash/**",
        `${this.config.folders.templates}/**`,
        `${this.config.folders.agents}/**`,
        ...this.config.ignore,
      ],
      dot: false,
    };
  }

  /**
   * The notes among `rels` a scan would skip, found before anything is
   * written: the same glob runs over empty stand-ins in a temporary folder.
   */
  private hiddenFromScan(rels: string[]): string[] {
    const notes = rels.filter((rel) => rel.toLowerCase().endsWith(".md"));
    if (notes.length === 0) return [];
    const mirror = fs.mkdtempSync(path.join(os.tmpdir(), "big-brain-scan-"));
    try {
      for (const rel of notes) {
        fs.mkdirSync(path.join(mirror, path.dirname(rel)), { recursive: true });
        fs.writeFileSync(path.join(mirror, rel), "");
      }
      const seen = new Set(
        globSync("**/*.md", { cwd: mirror, ...this.scanOptions() }).map((p) => toPosix(p)),
      );
      return notes.filter((rel) => !seen.has(rel));
    } finally {
      fs.rmSync(mirror, { recursive: true, force: true });
    }
  }

  /** Rescan the vault, reparsing only files whose stat signature changed. */
  refresh(): void {
    const files = globSync("**/*.md", { cwd: this.dir, ...this.scanOptions() });
    const seen = new Set<string>();
    for (const rel of files) {
      const posix = toPosix(rel);
      if (!this.inScope(posix)) continue;
      seen.add(posix);
      const abs = path.join(this.dir, rel);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(abs);
      } catch {
        continue; // deleted between glob and stat
      }
      // mtime alone misses edits from tools that preserve it (rsync -t, some
      // sync clients); ctime can't be set from userland and size is free.
      const signature = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
      if (this.notesByPath.has(posix) && this.signatures.get(posix) === signature) continue;
      let raw: string;
      try {
        raw = fs.readFileSync(abs, "utf8");
      } catch (err) {
        // Deleted or moved since the stat (another process archiving it), or
        // unreadable: one file must not take every vault operation down.
        if (errorCode(err) !== "ENOENT") warnOnce(`skipping unreadable note ${posix}: ${err}`);
        seen.delete(posix);
        continue;
      }
      this.nameIndex = undefined;
      this.notesByPath.set(
        posix,
        parseNote({
          relPath: posix,
          absPath: abs,
          raw,
          mtimeMs: stat.mtimeMs,
          folderTypes: this.folderTypes,
          archiveFolder: this.config.folders.archive,
        }),
      );
      this.signatures.set(posix, signature);
    }
    for (const p of [...this.notesByPath.keys()]) {
      if (!seen.has(p)) {
        this.notesByPath.delete(p);
        this.signatures.delete(p);
        this.nameIndex = undefined;
      }
    }
    this.index.sync(this.notesByPath);
  }

  /** All notes, optionally including archived ones. */
  notes(includeArchived = false): Note[] {
    const all = [...this.notesByPath.values()];
    return includeArchived ? all : all.filter((n) => !n.archived);
  }

  /**
   * Resolve a reference to a note: exact vault-relative path, then title,
   * alias, or filename stem (case-insensitive). Returns undefined if absent.
   * Ambiguous name matches prefer a title or alias over a bare filename stem,
   * then non-archived, then the shortest path.
   */
  get(ref: string): Note | undefined {
    return this.byPath(ref) ?? this.nameCandidates(ref)[0]?.note;
  }

  /**
   * The name matches for a reference, best first; empty when the reference
   * is an exact path (paths never tie) or names nothing. Lets callers such as
   * doctor tell a clear match from a tie.
   */
  nameCandidates(ref: string): NameMatch[] {
    if (this.byPath(ref)) return [];
    return [...(this.names().get(refNameKey(ref)) ?? [])];
  }

  /** Notes whose title or an alias is this name (case-insensitive), archived ones included. */
  notesNamed(name: string): Note[] {
    return (this.names().get(nameKey(name)) ?? [])
      .filter((m) => m.by === "name")
      .map((m) => m.note);
  }

  private byPath(ref: string): Note | undefined {
    const cleaned = cleanRef(ref);
    return (
      this.notesByPath.get(cleaned) ?? this.notesByPath.get(`${cleaned.replace(/\.md$/, "")}.md`)
    );
  }

  /**
   * Name lookup table. get() runs inside link-resolution loops (backlinks,
   * doctor, related), so a linear scan per call made those quadratic or worse.
   */
  private names(): Map<string, NameMatch[]> {
    if (this.nameIndex) return this.nameIndex;
    const index = new Map<string, NameMatch[]>();
    const add = (key: string, match: NameMatch) =>
      index.set(key, [...(index.get(key) ?? []), match]);
    for (const note of this.notesByPath.values()) {
      const named = new Set([nameKey(note.title), ...note.aliases.map(nameKey)]);
      for (const key of named) add(key, { note, by: "name" });
      // A filename stem only counts when it isn't also the note's title or
      // alias, so `brag/fleet.md` titled "Fleet brag sheet" can't take
      // [[Fleet]] from `projects/Fleet.md` just by having the shorter path.
      const stem = nameKey(path.basename(note.path, ".md"));
      if (!named.has(stem)) add(stem, { note, by: "stem" });
    }
    for (const matches of index.values()) matches.sort(compareMatches);
    this.nameIndex = index;
    return index;
  }

  /** Resolve a wikilink target to a note, if it exists. */
  resolveLink(link: NoteLink | string): Note | undefined {
    return this.get(typeof link === "string" ? link : link.target);
  }

  /** Notes that link to the given note. */
  backlinks(ref: string): Note[] {
    const target = this.get(ref);
    if (!target) return [];
    const result: Note[] = [];
    for (const note of this.notesByPath.values()) {
      if (note.path === target.path) continue;
      if (note.links.some((l) => this.resolveLink(l)?.path === target.path)) result.push(note);
    }
    return result;
  }

  search(query: string, opts: SearchOptions = {}): SearchResult[] {
    return this.index.search(query, this.notesByPath, opts);
  }

  /** All tags with usage counts, most-used first. */
  tags(): Array<{ tag: string; count: number }> {
    const counts = new Map<string, number>();
    for (const note of this.notes()) {
      for (const t of note.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }

  /** Default folder for a note type. */
  folderForType(type: string): string {
    const f = this.config.folders;
    const map: Record<string, string> = {
      note: f.notes,
      project: f.projects,
      area: f.areas,
      person: f.people,
      reference: f.reference,
      inbox: f.inbox,
      daily: f.daily,
    };
    // Own keys only: `type` is caller-supplied, and "constructor" or
    // "__proto__" would otherwise pick up an inherited Object property.
    return Object.hasOwn(map, type) ? map[type]! : f.notes;
  }

  createNote(input: CreateNoteInput): Note {
    const type = input.type ?? "note";
    // Validate configured defaults too: brain.config.json is user-editable.
    const folder = this.vaultFolder(input.folder ?? this.folderForType(type));
    const stem = safeFilename(input.title);
    if (stem === "" || /^\.+$/.test(stem)) {
      throw new Error(`Note title has no usable filename characters: ${input.title}`);
    }
    const fm: Record<string, unknown> = {
      type,
      created: todayISO(),
      ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
      ...(input.frontmatter ?? {}),
    };
    const body = input.body ?? "";
    const content = stringifyNote(body === "" ? "" : `\n${body.replace(/^\n+/, "")}`, fm);
    const unique = input.unique === true && input.overwrite !== true;
    let note: Note | undefined;
    for (let n = 1; note === undefined; n++) {
      const filename = n === 1 ? `${stem}.md` : `${stem} ${n}.md`;
      const rel = folder === "" ? filename : `${folder}/${filename}`;
      const abs = path.join(this.dir, rel);
      this.assertVisible(rel);
      this.assertWritable(rel);
      note = withNoteLock(this.dir, rel, () => {
        this.assertInsideVault(abs);
        this.assertWritable(rel);
        const exists = fs.existsSync(abs);
        if (exists && !input.overwrite) {
          if (unique) return undefined;
          throw new Error(`Note already exists: ${rel} (pass overwrite to replace it)`);
        }
        const previous = exists ? fs.readFileSync(abs, "utf8") : undefined;
        const replaced = previous === undefined ? undefined : this.parseFile(rel, abs, previous);
        // The file itself, not the vault's view of it: one the vault doesn't
        // list (an ignored folder, another letter case) may still be locked.
        if (replaced !== undefined) assertUnlocked(replaced);
        atomicWriteFile(abs, content);
        const created = this.reloadPath(rel);
        if (!created) {
          // Hidden by a brain.config.json `ignore` glob: the vault would never
          // see the file, so undo the write rather than leave an invisible
          // note, unless something else has written there since.
          if (fs.readFileSync(abs, "utf8") === content) {
            if (previous === undefined) fs.rmSync(abs, { force: true });
            else atomicWriteFile(abs, previous);
          }
          throw new Error(`${rel} is ignored by the vault; choose another title or folder`);
        }
        noteWritten(this, replaced, created);
        return created;
      });
    }
    this.commit(`big-brain: create ${note.path}`, [note.path]);
    return note;
  }

  /**
   * Low-level note mutation primitive used by domain operations. The latest
   * file is re-read while holding a cross-process lock, then replaced atomically.
   */
  mutateNote(ref: string, operation: string, mutate: (note: Note) => string): Note {
    this.refresh();
    const initial = this.get(ref);
    if (!initial) throw new Error(`Note not found: ${ref}`);
    const notePath = initial.path;
    this.assertWritable(notePath);
    const updated = withNoteLock(this.dir, notePath, () => {
      const note = this.reloadPath(notePath);
      if (!note) throw new Error(`Note changed or moved before it could be written: ${notePath}`);
      this.assertWritable(notePath);
      assertUnlocked(note);
      // Mutations always work on LF text (even a minority of CRLF lines would
      // break line-based edits); the result is written back with the file's
      // dominant line ending, so editing a CRLF note never flips it to LF. (A
      // file mixing both is normalized to whichever it mostly uses.)
      const crlf = usesCRLF(note.raw);
      const next = toLF(mutate({ ...note, raw: toLF(note.raw) }));
      // Checked under the lock, right before writing, so a folder swapped for
      // a symlink while this waited can't redirect the write.
      this.assertInsideVault(note.absPath);
      atomicWriteFile(note.absPath, crlf ? next.replace(/\n/g, "\r\n") : next);
      const reloaded = this.reloadPath(notePath);
      if (!reloaded) throw new Error(`Failed to read back updated note: ${notePath}`);
      noteWritten(this, note, reloaded);
      return reloaded;
    });
    this.commit(`big-brain: ${operation} ${updated.path}`, [updated.path]);
    return updated;
  }

  /**
   * Append markdown to a note. With `heading`, inserts at the end of that
   * section (before the next heading of the same or shallower depth);
   * otherwise appends to the end of the file.
   */
  appendToNote(ref: string, text: string, heading?: string): Note {
    return this.appendBlock(ref, text, heading).note;
  }

  /** appendToNote, also returning the 0-based file line where the block starts. */
  appendBlock(ref: string, text: string, heading?: string): { note: Note; line: number } {
    const block = text.replace(/\s+$/, "");
    let line = -1;
    const note = this.mutateNote(ref, "append", (note) => {
      let raw = note.raw;
      const target = heading
        ? note.headings.find((h) => nameKey(h.text) === nameKey(heading))
        : undefined;
      if (target) {
        const lines = raw.split("\n");
        // Heading lines count from the start of the body; this is where it starts in the file.
        const startLine = note.bodyLine + target.line;
        let endLine = lines.length;
        for (const h of note.headings) {
          if (h.line > target.line && h.depth <= target.depth) {
            endLine = note.bodyLine + h.line;
            break;
          }
        }
        // Trim trailing blank lines inside the section, insert, keep one blank line after.
        let insertAt = endLine;
        while (insertAt > startLine + 1 && (lines[insertAt - 1] ?? "").trim() === "") {
          insertAt--;
        }
        // A fence left open runs to the end of the note, so text inserted
        // there would become code: close it first.
        const fence = openFence(lines.slice(note.bodyLine, insertAt));
        lines.splice(insertAt, 0, ...(fence ? [fence, block] : [block]));
        raw = lines.join("\n");
        line = fence ? insertAt + 1 : insertAt;
      } else {
        const trimmed = raw.replace(/\s+$/, "");
        const fence = openFence(trimmed.split("\n").slice(note.bodyLine));
        const prefix = `${trimmed}${fence ? `\n${fence}` : ""}\n\n${heading ? `## ${heading}\n\n` : ""}`;
        raw = `${prefix}${block}\n`;
        line = prefix.split("\n").length - 1;
      }
      return raw.endsWith("\n") ? raw : `${raw}\n`;
    });
    return { note, line };
  }

  /** Merge keys into a note's frontmatter (set a key to null to delete it). */
  updateFrontmatter(ref: string, updates: Record<string, unknown>): Note {
    return this.mutateNote(ref, "update frontmatter", (note) => {
      assertFrontmatterReadable(note);
      const fm = { ...note.frontmatter };
      for (const [k, v] of Object.entries(updates)) {
        if (v === null) delete fm[k];
        else fm[k] = v;
      }
      return stringifyNote(note.body, fm);
    });
  }

  /**
   * Replace an exact passage of a note's body, leaving the rest of the file as
   * it was (a file mixing CRLF and LF still gets its line endings normalized,
   * as every write does). `oldText` must occur exactly once, overlapping
   * occurrences included, unless `replaceAll` is set, so a stale or ambiguous
   * edit fails instead of landing in the wrong place. The frontmatter block is
   * never touched (use updateFrontmatter), which also keeps this working on a
   * note whose YAML doesn't parse.
   */
  editNote(
    ref: string,
    oldText: string,
    newText: string,
    replaceAll = false,
  ): { note: Note; replacements: number } {
    const target = toLF(oldText);
    const replacement = toLF(newText);
    if (target === "") throw new Error("old_text is empty: copy the exact passage to replace");
    if (target === replacement) throw new Error("old_text and new_text are the same");
    let replacements = 0;
    const note = this.mutateNote(ref, "edit", (note) => {
      // parseNote reads the file through toLF once, as mutateNote does, so the
      // parsed body is a suffix of `raw`: splitting there never puts any of the
      // frontmatter block (even a closing `---` with no newline) in `body`.
      const body = note.body;
      if (!note.raw.endsWith(body)) throw new Error(`Could not locate the body of ${note.path}`);
      const head = note.raw.slice(0, note.raw.length - body.length);
      const parts = body.split(target);
      let count = 0;
      for (let at = body.indexOf(target); at !== -1; at = body.indexOf(target, at + 1)) count++;
      if (count === 0) {
        throw new Error(
          `old_text not found in the body of ${note.path}; read the note and copy the passage exactly (frontmatter is edited with update_frontmatter)`,
        );
      }
      if (count > 1 && !replaceAll) {
        throw new Error(
          `old_text occurs ${count} times in ${note.path}; include more surrounding text so it matches once, or set replace_all`,
        );
      }
      replacements = replaceAll ? parts.length - 1 : 1;
      const edited = replaceAll
        ? parts.join(replacement)
        : `${parts[0]}${replacement}${parts.slice(1).join(target)}`;
      return `${head}${edited}`;
    });
    return { note, replacements };
  }

  /** Replace a note's body (frontmatter preserved). */
  replaceBody(ref: string, body: string): Note {
    return this.mutateNote(ref, "rewrite", (note) => {
      assertFrontmatterReadable(note);
      return stringifyNote(`\n${body.replace(/^\n+/, "")}`, note.frontmatter);
    });
  }

  /**
   * Put a note back exactly as it was right after `commit` (a hash from its
   * history), byte for byte, as a new commit: history is never rewritten, so
   * a revert can itself be reverted. Refused unless the note on disk and in
   * the index is exactly its last commit, since anything else would be lost.
   * `committed` says whether the revert was committed (auto-commit may be
   * off, or the commit may have failed).
   */
  revertNote(
    ref: string,
    commit: string,
  ): { note: Note; version: NoteVersion; committed: boolean } {
    this.refresh();
    const current = this.get(ref);
    if (!current) throw new Error(`Note not found: ${ref}`);
    const notePath = current.path;
    this.assertWritable(notePath);
    assertUnlocked(current);
    let source: RevertSource | undefined;
    const updated = withNoteLock(this.dir, notePath, () => {
      const note = this.reloadPath(notePath);
      if (!note) throw new Error(`Note changed or moved before it could be reverted: ${notePath}`);
      this.assertWritable(notePath);
      assertUnlocked(note);
      // Chosen under the lock, from the note that is here now: one archived
      // and replaced meanwhile has a history of its own.
      source = versionText(this, note, commit);
      const state = noteState(this, note);
      if (state.head === undefined || state.staged !== state.head || state.file !== state.head) {
        throw new Error(
          `${note.path} has changes that were never committed; commit or undo them before reverting`,
        );
      }
      if (state.file === source.blob) {
        throw new Error(`${note.path} already matches ${source.version.commit.slice(0, 7)}`);
      }
      // Checked under the lock, right before writing, as mutateNote does.
      this.assertInsideVault(note.absPath);
      atomicWriteFile(note.absPath, source.bytes);
      const reloaded = this.reloadPath(notePath);
      if (!reloaded) throw new Error(`Failed to read back reverted note: ${notePath}`);
      noteWritten(this, note, reloaded);
      return reloaded;
    });
    const { version, blob } = source!;
    this.commit(`big-brain: revert ${notePath} to ${version.commit.slice(0, 7)}`, [notePath]);
    let committed = false;
    try {
      committed = noteState(this, updated).head === blob;
    } catch {
      // best effort: report it as not committed
    }
    return { note: updated, version, committed };
  }

  /** Move a note into the archive folder (non-destructive delete). */
  archiveNote(ref: string): Note {
    this.refresh();
    const note = this.get(ref);
    if (!note) throw new Error(`Note not found: ${ref}`);
    if (note.archived) return note;
    const sourcePath = note.path;
    const archiveFolder = this.vaultFolder(this.config.folders.archive);
    if (archiveFolder === "")
      throw new Error("folders.archive in brain.config.json must name a folder");
    const destRel = `${archiveFolder}/${sourcePath}`;
    this.assertVisible(destRel);
    this.assertWritable(sourcePath);
    this.assertWritable(destRel);
    const archived = withNoteLock(this.dir, sourcePath, () =>
      withNoteLock(this.dir, destRel, () => {
        const current = this.reloadPath(sourcePath);
        if (!current)
          throw new Error(`Note changed or moved before it could be archived: ${sourcePath}`);
        this.assertWritable(sourcePath);
        this.assertWritable(destRel);
        assertUnlocked(current);
        const destAbs = path.join(this.dir, destRel);
        // The folder holding the entry, not only the file it may link to: a
        // rename moves the entry itself, so one reached through a symlinked
        // folder would be taken from outside the vault.
        this.assertInsideVault(path.dirname(current.absPath));
        this.assertInsideVault(current.absPath);
        this.assertInsideVault(destAbs);
        fs.mkdirSync(path.dirname(destAbs), { recursive: true });
        if (fs.existsSync(destAbs)) {
          throw new Error(`Archive destination already exists: ${destRel}`);
        }
        fs.renameSync(current.absPath, destAbs);
        this.notesByPath.delete(sourcePath);
        this.nameIndex = undefined;
        const result = this.reloadPath(toPosix(destRel));
        if (!result) {
          // Hidden by an `ignore` glob: move it back, unless a note has
          // reappeared at the source meanwhile (never overwrite it).
          if (fs.existsSync(current.absPath)) {
            throw new Error(
              `Archive folder ${archiveFolder} is ignored by the vault; the note is at ${destRel}`,
            );
          }
          fs.renameSync(destAbs, current.absPath);
          this.reloadPath(sourcePath);
          throw new Error(
            `Archive folder ${archiveFolder} is ignored by the vault; note left in place`,
          );
        }
        return result;
      }),
    );
    this.commit(`big-brain: archive ${note.path}`, [sourcePath, archived.path]);
    return archived;
  }

  /**
   * Commit (and optionally push) the vault, if auto-commit is enabled in config.
   * Best-effort: never throws, so a git problem can't break a save. Public so
   * write paths outside this class (e.g. task completion) can trigger it too.
   */
  commit(message: string, touchedPaths: string[], timeoutMs?: number): void {
    // A write through a symlink changes the file it points to; stage that too.
    const real = touchedPaths.map((p) => canonicalNotePath(this.dir, p));
    autoCommit(
      this.dir,
      message,
      this.config.git,
      [...new Set([...touchedPaths, ...real])],
      timeoutMs,
    );
  }

  /**
   * Add new files in one batch, such as the notes and attachments of an
   * import. A path that already exists is skipped, never replaced, so the
   * batch can run again. Each file gets a single note's checks (read-only,
   * scope, visible, inside the vault); one commit covers them all. On an
   * error, the files this batch added are removed and nothing is committed.
   * `copyFrom` copies a file from disk without reading it into memory.
   * `dryRun` runs every check and reports what would be added, writing nothing.
   */
  addFiles(
    files: Array<
      { path: string; content: string | Uint8Array } | { path: string; copyFrom: string }
    >,
    message: string,
    opts: { dryRun?: boolean; onProgress?: (done: number, total: number) => void } = {},
  ): { added: string[]; skipped: string[] } {
    const planned = files.map((file) => {
      const rel = this.vaultFolder(file.path);
      if (rel === "" || rel !== toPosix(file.path).replace(/^\.\//, "")) {
        throw new Error(`Not a plain vault-relative file path: ${file.path}`);
      }
      // Not only notes: an attachment in a dot-folder or the agents folder
      // would be just as invisible.
      this.assertVisible(rel);
      this.assertWritable(rel);
      const abs = path.join(this.dir, rel);
      // A symlinked folder on the way would carry the file out of the vault.
      this.assertInsideVault(abs);
      return { ...file, rel, abs };
    });
    // Checked before writing, so a dry run refuses exactly what a real run would.
    const hidden = this.hiddenFromScan(planned.map((f) => f.rel));
    if (hidden.length > 0) {
      throw new Error(
        `${hidden[0]} is ignored by the vault (brain.config.json ignore); choose another folder`,
      );
    }
    if (opts.dryRun) {
      const skipped = planned.filter((f) => pathTaken(f.abs)).map((f) => f.rel);
      const taken = new Set(skipped);
      return { added: planned.map((f) => f.rel).filter((rel) => !taken.has(rel)), skipped };
    }
    const added: Array<{ rel: string; abs: string; written: fs.Stats }> = [];
    const skipped: string[] = [];
    let bytes = 0;
    try {
      for (const [i, file] of planned.entries()) {
        const written = withNoteLock(this.dir, file.rel, () => {
          this.assertInsideVault(file.abs);
          this.assertWritable(file.rel);
          if (pathTaken(file.abs)) return undefined;
          // Created only if still absent: never replaces a file another
          // program made since the check.
          const created = createFileExclusive(
            file.abs,
            "copyFrom" in file ? { copyFrom: file.copyFrom } : { content: file.content },
          );
          return created ? fs.lstatSync(file.abs) : undefined;
        });
        if (written) {
          added.push({ rel: file.rel, abs: file.abs, written });
          bytes += written.size;
        } else skipped.push(file.rel);
        opts.onProgress?.(i + 1, planned.length);
      }
      this.refresh();
      const hidden = added.filter(
        (f) => f.rel.toLowerCase().endsWith(".md") && !this.notesByPath.has(f.rel),
      );
      if (hidden.length > 0) {
        throw new Error(
          `${hidden[0]!.rel} is ignored by the vault (brain.config.json ignore); choose another folder`,
        );
      }
    } catch (err) {
      // Undo only what this batch wrote and nobody has replaced since.
      for (const file of added) {
        try {
          const now = fs.lstatSync(file.abs);
          if (
            now.ino === file.written.ino &&
            now.size === file.written.size &&
            now.mtimeMs === file.written.mtimeMs
          ) {
            fs.rmSync(file.abs);
          }
        } catch {
          // already gone
        }
      }
      this.refresh();
      throw err;
    }
    for (const file of added) {
      const note = this.notesByPath.get(toPosix(file.rel));
      if (note) noteWritten(this, undefined, note);
    }
    if (added.length > 0) {
      // git hashes every byte it stages: allow 10 s, plus a second per 50 MB
      // and per 500 files.
      const timeoutMs =
        10_000 + Math.ceil(bytes / 50_000_000) * 1000 + Math.ceil(added.length / 500) * 1000;
      this.commit(
        message,
        added.map((f) => f.rel),
        timeoutMs,
      );
    }
    return { added: added.map((f) => f.rel), skipped };
  }

  /** Read a template file's content, if it exists. */
  template(name: string): string | undefined {
    const file = path.join(this.dir, this.config.folders.templates, `${name}.md`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  }

  /**
   * Normalize a caller-supplied folder to a vault-relative posix path, refusing
   * anything that could resolve outside the vault (absolute paths, `..`).
   */
  private vaultFolder(folder: string): string {
    const posix = toPosix(folder.trim());
    if (path.isAbsolute(posix) || /^[A-Za-z]:/.test(posix)) {
      throw new Error(`Folder must be relative to the vault: ${folder}`);
    }
    const segments = posix.split("/").filter((s) => s !== "" && s !== ".");
    if (segments.includes("..")) {
      throw new Error(`Folder must stay inside the vault: ${folder}`);
    }
    return segments.join("/");
  }

  /**
   * Refuse a path the vault scan always skips (a dot-file or dot-folder, or a
   * built-in ignored folder) before anything is written. Paths hidden only by
   * brain.config.json `ignore` globs are caught after the write and undone.
   */
  private assertVisible(rel: string): void {
    const segments = rel.split("/");
    const skipped = ["node_modules", this.config.folders.templates, this.config.folders.agents];
    if (
      segments.some((s) => s.startsWith(".")) ||
      skipped.some((folder) => rel.startsWith(`${folder}/`))
    ) {
      throw new Error(
        `${rel} would be hidden from the vault (dot-file or ignored folder); choose another title or folder`,
      );
    }
  }

  /**
   * Refuse a write whose real location is outside the vault: a symlinked
   * folder or note inside the vault would otherwise carry writes elsewhere.
   * Reads still follow such links; only writes are confined.
   */
  private assertInsideVault(abs: string): void {
    assertInside(this.dir, abs);
  }

  /** Force one path to be reparsed even on filesystems with coarse mtimes. */
  private reloadPath(rel: string): Note | undefined {
    const posix = toPosix(rel);
    this.notesByPath.delete(posix);
    this.signatures.delete(posix);
    this.nameIndex = undefined;
    this.refresh();
    return this.notesByPath.get(posix);
  }
}

/** How a name reference matched a note: its title or an alias, or only its filename stem. */
export interface NameMatch {
  note: Note;
  by: "name" | "stem";
}

/** Title or alias first, then non-archived, then shortest path, then path order (stable). */
function compareMatches(a: NameMatch, b: NameMatch): number {
  return (
    Number(a.by === "stem") - Number(b.by === "stem") ||
    Number(a.note.archived) - Number(b.note.archived) ||
    a.note.path.length - b.note.path.length ||
    (a.note.path < b.note.path ? -1 : a.note.path > b.note.path ? 1 : 0)
  );
}

/** Same match rank: the reference can't tell these notes apart. */
export function sameRank(a: NameMatch, b: NameMatch): boolean {
  return a.by === b.by && a.note.archived === b.note.archived;
}

function cleanRef(ref: string): string {
  return toPosix(ref.trim()).replace(/^\.\//, "");
}

/** The name a reference looks up (`./Fleet.md` and `fleet` both look up "fleet"). */
export function refNameKey(ref: string): string {
  return nameKey(cleanRef(ref).replace(/\.md$/, ""));
}

const warned = new Set<string>();

/** stderr only (stdout is the MCP transport), and once per message per process. */
export function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.error(`big-brain: ${message}`);
}

/** True when most of the file's line breaks are CRLF. */
function usesCRLF(raw: string): boolean {
  const crlf = raw.match(/\r\n/g)?.length ?? 0;
  const all = raw.match(/\n/g)?.length ?? 0;
  return crlf > 0 && crlf * 2 >= all;
}

/**
 * Whether a note is locked against every big-brain write: `locked: true` in
 * its frontmatter. A block that didn't parse can't hide the flag: the line
 * itself is looked for.
 */
export function isLocked(note: Note): boolean {
  if (note.frontmatter.locked === true) return true;
  if (note.frontmatterError === undefined) return false;
  const head = toLF(note.raw).split("\n").slice(0, note.bodyLine).join("\n");
  // Any YAML spelling of `locked: true` (quoted key, space before the
  // colon, True or TRUE): with the block unreadable, fail closed.
  return /^(?:locked|"locked"|'locked')[ \t]*:[ \t]*(?:true|True|TRUE)[ \t]*(?:#.*)?$/m.test(head);
}

function assertUnlocked(note: Note): void {
  if (isLocked(note)) {
    throw new Error(
      `${note.path} is locked (locked: true in its frontmatter), so big-brain won't change it; edit it by hand, or remove that line first`,
    );
  }
}

/** Writes that re-serialize frontmatter would drop a block that didn't parse. */
function assertFrontmatterReadable(note: Note): void {
  if (note.frontmatterError !== undefined) {
    throw new Error(
      `${note.path} has malformed frontmatter (${note.frontmatterError}); fix the YAML before changing its frontmatter or body`,
    );
  }
}
