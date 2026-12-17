import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noteMatchesFilters } from "./search.js";
import type { EmbeddingsConfig, Note, SearchOptions, SearchResult } from "./types.js";
import { type Vault, warnOnce } from "./vault.js";
import { assertInside, atomicWriteFile, withNoteLock } from "./write.js";

/**
 * Optional local semantic layer for hybrid search.
 *
 * Design constraints (see README design principles):
 * - Files stay the source of truth: the embedding index is DERIVED and
 *   rebuildable, lives at <vault>/.bigbrain/embeddings.json, and is meant to
 *   be gitignored — each machine builds its own.
 * - Deterministic-first: lexical search keeps working with embeddings off;
 *   hybrid fuses the two rankings with Reciprocal Rank Fusion.
 * - Model-agnostic & local: the default provider runs a small model fully
 *   on-device via the opt-in @huggingface/transformers add-on; no API
 *   keys, no note content leaves the machine.
 */

export interface EmbeddingProvider {
  /** Identifier stored in the index; changing it invalidates all vectors. */
  readonly id: string;
  /** Embed texts into unit-normalized vectors (cosine == dot product). */
  embed(texts: string[]): Promise<number[][]>;
}

/** Where the derived index lives, relative to the vault root. */
export const INDEX_DIR = ".bigbrain";
export const INDEX_FILE = "embeddings.json";

const CHUNK_TARGET = 1200; // chars per chunk (markdown-boundary-aware, QMD-style)
const RRF_K = 60;

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

let cachedProvider: EmbeddingProvider | undefined;

const ADDON = "@huggingface/transformers";

/**
 * How to install the add-on, for messages. A source checkout installs it with
 * its lockfile in force (`--no-save` alone keeps package.json and the lockfile
 * unchanged); `--package-lock=false` would re-resolve every other dependency.
 */
export const ADDON_INSTALL =
  "global install: `npm install -g @huggingface/transformers@^3.8.1`; source checkout: `npm install --no-save @huggingface/transformers@^3.8.1`; if installing sharp fails, rerun with `SHARP_IGNORE_GLOBAL_LIBVIPS=1` in front";

/**
 * The semantic layer's add-on isn't installed. Not a failure: search and
 * related notes use their full-text and link signals alone.
 */
export class EmbeddingsAddOnMissing extends Error {}

/** What to tell someone whose semantic search can't run for want of the add-on. */
export const ADDON_MISSING = `Semantic search needs ${ADDON}, which isn't installed, so search uses full-text matching only. Install it alongside big-brain (${ADDON_INSTALL}), or set embeddings.enabled to false.`;

/** Notes to embed at once before search says why it is slow. */
const BUILD_NOTICE_AT = 20;

/** Say once that a first (or large) index build is under way, since it takes a while. */
export function buildNotice(count: number): void {
  if (count < BUILD_NOTICE_AT) return;
  warnOnce(
    `building the semantic index for ${count} notes (one time; later searches embed only what changed, and \`big-brain index\` does it ahead of time)`,
  );
}

/** Whether the add-on can be found from here, without loading it. */
export function embeddingsAddOnInstalled(): boolean {
  try {
    import.meta.resolve(ADDON);
    return true;
  } catch (err) {
    // Only "not found" means missing. Anything else (a malformed
    // package.json) is an install that is there but broken: let the import
    // fail and say why.
    return (err as { code?: unknown }).code !== "ERR_MODULE_NOT_FOUND";
  }
}

/**
 * Structural view of the bits of @huggingface/transformers we use, so the
 * codebase typechecks when the opt-in add-on isn't installed.
 */
interface TransformersModule {
  env: { cacheDir?: string };
  pipeline(
    task: "feature-extraction",
    model: string,
    opts?: Record<string, unknown>,
  ): Promise<
    (text: string, opts?: Record<string, unknown>) => Promise<{ data: Float32Array | number[] }>
  >;
}

/** Create the cached local provider, or explain how to install the add-on. */
export async function createEmbeddingProvider(
  config: EmbeddingsConfig,
): Promise<EmbeddingProvider> {
  if (cachedProvider && cachedProvider.id === config.model) return cachedProvider;
  // Missing is expected and quiet; found but failing to load is a fault.
  if (!embeddingsAddOnInstalled()) throw new EmbeddingsAddOnMissing(ADDON_MISSING);
  let transformers: TransformersModule;
  try {
    // Non-literal specifier: this is an optional runtime add-on, so module
    // resolution must happen at runtime only; a literal import() would fail
    // `tsc` in the default installation.
    const moduleName: string = ADDON;
    transformers = (await import(moduleName)) as unknown as TransformersModule;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${ADDON} is installed but failed to load: ${message}`);
  }
  // Stable model cache that survives reinstalls of big-brain itself.
  transformers.env.cacheDir = path.join(os.homedir(), ".cache", "big-brain", "models");
  if (!fs.existsSync(path.join(transformers.env.cacheDir, config.model))) {
    warnOnce(
      `downloading the semantic search model ${config.model} (one time; ~23 MB for the default)`,
    );
  }
  const extractor = await transformers.pipeline("feature-extraction", config.model, {
    dtype: "q8",
  });
  const provider: EmbeddingProvider = {
    id: config.model,
    async embed(texts: string[]): Promise<number[][]> {
      const out: number[][] = [];
      for (const text of texts) {
        const tensor = await extractor(text, { pooling: "mean", normalize: true });
        out.push(Array.from(tensor.data));
      }
      return out;
    },
  };
  cachedProvider = provider;
  return provider;
}

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

/** Prefer word boundaries, but split oversized tokens without breaking a code point. */
function splitChunk(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const space = rest.slice(0, limit + 1).search(/\s+\S*$/);
    let end = space > 0 ? space : limit;
    const last = rest.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    chunks.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trimStart();
  }
  if (rest !== "") chunks.push(rest);
  return chunks;
}

/** Split a note into embedding chunks along markdown section boundaries. */
export function chunkNote(note: Note): string[] {
  const head = [note.title, note.tags.length > 0 ? `tags: ${note.tags.join(", ")}` : ""]
    .filter(Boolean)
    .join("\n");
  const sections = note.body.split(/\n(?=## )/);
  const chunks: string[] = [];
  for (const section of sections) {
    const text = section.trim();
    if (text === "") continue;
    if (text.length <= CHUNK_TARGET) {
      chunks.push(`${note.title}\n${text}`);
      continue;
    }
    // Long section: split on paragraph boundaries into ~CHUNK_TARGET pieces.
    let buf = "";
    for (const para of text.split(/\n{2,}/).flatMap((p) => splitChunk(p, CHUNK_TARGET))) {
      if (buf.length + para.length > CHUNK_TARGET && buf !== "") {
        chunks.push(`${note.title}\n${buf.trim()}`);
        buf = "";
      }
      buf += `${para}\n\n`;
    }
    if (buf.trim() !== "") chunks.push(`${note.title}\n${buf.trim()}`);
  }
  if (chunks.length === 0) chunks.push(head);
  return chunks.flatMap((c) => splitChunk(c, CHUNK_TARGET * 2));
}

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

interface NoteVectors {
  /** Versioned hash of the note's raw content; mismatch → re-embed. */
  hash: string;
  chunks: number[][];
  /** Unit-normalized mean of chunk vectors, for note↔note similarity. */
  centroid: number[];
}

interface IndexFileShape {
  version: 1;
  model: string;
  notes: Record<string, NoteVectors>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIndexFile(value: unknown): value is IndexFileShape {
  if (!isRecord(value) || value.version !== 1 || typeof value.model !== "string") return false;
  if (!isRecord(value.notes)) return false;
  let dimension: number | undefined;
  const vector = (v: unknown): boolean => {
    if (
      !Array.isArray(v) ||
      v.length === 0 ||
      !v.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      return false;
    }
    dimension ??= v.length;
    return v.length === dimension;
  };
  return Object.values(value.notes).every(
    (note) =>
      isRecord(note) &&
      typeof note.hash === "string" &&
      Array.isArray(note.chunks) &&
      note.chunks.length > 0 &&
      note.chunks.every(vector) &&
      vector(note.centroid),
  );
}

function noteHash(s: string): string {
  // Rebuild legacy vectors that omitted the tails of oversized paragraphs.
  return createHash("sha1").update(`chunks-v2\0${s}`).digest("hex");
}

function dot(a: number[], b: number[]): number {
  let sum = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) sum += a[i]! * b[i]!;
  return sum;
}

function normalize(v: number[]): number[] {
  const norm = Math.sqrt(dot(v, v)) || 1;
  return v.map((x) => x / norm);
}

function meanVector(vectors: number[][]): number[] {
  const dim = vectors[0]?.length ?? 0;
  const mean = new Array<number>(dim).fill(0);
  for (const v of vectors) for (let i = 0; i < dim; i++) mean[i]! += v[i]! / vectors.length;
  return normalize(mean);
}

const round = (x: number) => Math.round(x * 1e6) / 1e6;

/** Lock key for the index file, in the same lock namespace as note writes. */
const INDEX_LOCK_KEY = `${INDEX_DIR}/${INDEX_FILE}`;

/**
 * Tail of the in-flight `ensure` chain per index file. Concurrent searches in
 * one process (stdio or HTTP MCP) run their embed passes one at a time, each
 * starting from what the previous one saved instead of a stale snapshot.
 */
const ensureQueue = new Map<string, Promise<unknown>>();

function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (ensureQueue.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  ensureQueue.set(key, tail);
  void tail.then(() => {
    if (ensureQueue.get(key) === tail) ensureQueue.delete(key);
  });
  return run;
}

/** The derived, rebuildable per-vault embedding index. */
/**
 * Give the cache folder its own `.gitignore`, so a vault made before the
 * template ignored `.bigbrain/` never sees the index as a file to commit.
 */
function keepOutOfGit(vaultDir: string, dir: string): void {
  const file = path.join(dir, ".gitignore");
  try {
    // The folder itself may link elsewhere even when the index file inside
    // it links back into the vault.
    assertInside(vaultDir, file);
    fs.writeFileSync(file, "# big-brain cache, rebuilt per machine\n*\n", { flag: "wx" });
  } catch {
    // already there, outside the vault, or read-only: the vault's own ignore rules apply
  }
}

export class SemanticIndex {
  private data: IndexFileShape;
  private readonly file: string;
  private readonly vaultDir: string;
  private readonly model: string;

  constructor(vaultDir: string, model: string) {
    this.vaultDir = vaultDir;
    this.model = model;
    this.file = path.join(vaultDir, INDEX_DIR, INDEX_FILE);
    this.data = this.read();
  }

  /** Load the index from disk; missing, corrupt, or other-model files yield an empty index. */
  private read(): IndexFileShape {
    const empty: IndexFileShape = { version: 1, model: this.model, notes: {} };
    if (!fs.existsSync(this.file)) return empty;
    try {
      const loaded: unknown = JSON.parse(fs.readFileSync(this.file, "utf8"));
      // A different model invalidates the whole index.
      return isIndexFile(loaded) && loaded.model === this.model ? loaded : empty;
    } catch {
      // Corrupt index: rebuild from scratch. It's derived data.
      return empty;
    }
  }

  /** Notes whose content changed (or are new) since last indexing. */
  stale(notes: Note[]): Note[] {
    return notes.filter((n) => this.data.notes[n.path]?.hash !== noteHash(n.raw));
  }

  /**
   * Bring the index up to date: embed new/changed notes, drop deleted ones,
   * persist. Returns how many notes were (re)embedded.
   *
   * Safe under concurrency: passes are serialized within the process, and the
   * save merges into whatever another process wrote meanwhile, so neither
   * side's freshly embedded notes are lost.
   */
  ensure(
    notes: Note[],
    provider: EmbeddingProvider,
    onStart?: (count: number) => void,
  ): Promise<number> {
    return serialized(this.file, async () => {
      this.data = this.read();
      const stale = this.stale(notes);
      if (stale.length > 0) onStart?.(stale.length);
      const embedded: Record<string, NoteVectors> = {};
      for (const note of stale) {
        const chunks = chunkNote(note);
        const vectors = (await provider.embed(chunks)).map((v) => v.map(round));
        embedded[note.path] = {
          hash: noteHash(note.raw),
          chunks: vectors,
          centroid: meanVector(vectors).map(round),
        };
      }
      const hasDead = Object.keys(this.data.notes).some((p) => this.isDeleted(p));
      if (stale.length > 0 || hasDead || !fs.existsSync(this.file)) this.save(embedded);
      return stale.length;
    });
  }

  /**
   * Disk, not the caller's snapshot, decides deletion: a snapshot can predate
   * a note's creation (dropping live vectors) or its removal (keeping dead ones).
   */
  private isDeleted(notePath: string): boolean {
    return !fs.existsSync(path.join(this.vaultDir, notePath));
  }

  /** Hash of a note file's current contents, or undefined if it's gone. */
  private currentHash(notePath: string): string | undefined {
    try {
      return noteHash(fs.readFileSync(path.join(this.vaultDir, notePath), "utf8"));
    } catch {
      return undefined;
    }
  }

  /** Merge this pass's vectors into the latest file under a lock, then replace it atomically. */
  private save(embedded: Record<string, NoteVectors>): void {
    // The cache folder can be a symlink; never write the index outside the vault.
    assertInside(this.vaultDir, this.file);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    keepOutOfGit(this.vaultDir, path.dirname(this.file));
    withNoteLock(this.vaultDir, INDEX_LOCK_KEY, () => {
      const latest = this.read();
      for (const [p, vectors] of Object.entries(embedded)) {
        // The note changed while this pass was embedding it: these vectors are
        // already outdated, so keep whatever is newer (or let the next pass redo it).
        if (this.currentHash(p) === vectors.hash) latest.notes[p] = vectors;
      }
      for (const p of Object.keys(latest.notes)) {
        if (this.isDeleted(p)) delete latest.notes[p];
      }
      // Atomic rename: a concurrent reader never parses a half-written file
      // (which it would treat as corrupt and rebuild from scratch).
      atomicWriteFile(this.file, JSON.stringify(latest));
      this.data = latest;
    });
  }

  /** Rank note paths by max-chunk cosine similarity to a query vector. */
  query(
    queryVector: number[],
    limit = 50,
    eligible: (notePath: string) => boolean = () => true,
  ): Array<{ path: string; score: number }> {
    const scored: Array<{ path: string; score: number }> = [];
    for (const [p, nv] of Object.entries(this.data.notes)) {
      if (!eligible(p)) continue;
      let best = -1;
      for (const chunk of nv.chunks) best = Math.max(best, dot(queryVector, chunk));
      scored.push({ path: p, score: best });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** Rank other notes by centroid similarity to the given note. */
  similarTo(
    notePath: string,
    limit = 10,
    eligible: (notePath: string) => boolean = () => true,
  ): Array<{ path: string; score: number }> {
    const self = this.data.notes[notePath];
    if (!self) return [];
    const scored: Array<{ path: string; score: number }> = [];
    for (const [p, nv] of Object.entries(this.data.notes)) {
      if (p === notePath || !eligible(p)) continue;
      scored.push({ path: p, score: dot(self.centroid, nv.centroid) });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  status(): { model: string; notes: number; chunks: number; sizeBytes: number } {
    const chunks = Object.values(this.data.notes).reduce((n, v) => n + v.chunks.length, 0);
    const sizeBytes = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
    return {
      model: this.data.model,
      notes: Object.keys(this.data.notes).length,
      chunks,
      sizeBytes,
    };
  }
}

// ---------------------------------------------------------------------------
// Hybrid search (lexical ⊕ semantic via Reciprocal Rank Fusion)
// ---------------------------------------------------------------------------

/** RRF: score(d) = Σ over rankings 1/(k + rank). Order-only, score-scale-free. */
export function rrfFuse(rankings: string[][], k = RRF_K): Map<string, number> {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((id, i) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1));
    });
  }
  return scores;
}

export interface HybridDeps {
  /** Injectable for tests; defaults to the transformers.js provider. */
  provider?: EmbeddingProvider;
  /** Skip the incremental re-embed pass (use the index as-is). */
  skipEnsure?: boolean;
}

/**
 * Hybrid search over a vault. With embeddings disabled this is exactly the
 * lexical search; with them enabled (the default), lexical and semantic
 * rankings are fused with RRF and filters apply to both. Without the add-on
 * it quietly returns the lexical results; when the semantic side fails
 * otherwise (model download failed), it warns once on stderr and returns
 * the lexical results, so an optional layer never takes search down.
 */
export async function hybridSearch(
  vault: Vault,
  query: string,
  opts: SearchOptions = {},
  deps: HybridDeps = {},
): Promise<SearchResult[]> {
  const limit = opts.limit ?? 20;
  if (!vault.config.embeddings.enabled) return vault.search(query, opts);

  const pool = Math.max(limit * 3, 30);
  const lexical = vault.search(query, { ...opts, limit: pool });

  const notes = vault.notes(true);
  const byPath = new Map(notes.map((n) => [n.path, n]));
  let semantic: { path: string; score: number }[];
  try {
    const provider = deps.provider ?? (await createEmbeddingProvider(vault.config.embeddings));
    const index = new SemanticIndex(vault.dir, provider.id);
    if (!deps.skipEnsure) await index.ensure(notes, provider, buildNotice);
    const [queryVector] = await provider.embed([query]);
    semantic = index.query(queryVector!, pool, (p) => {
      const note = byPath.get(p);
      return note !== undefined && noteMatchesFilters(note, opts);
    });
  } catch (err) {
    // No add-on: full-text search is the search, without a warning on every
    // run (semantic search is on by default). Anything else is a fault.
    if (!(err instanceof EmbeddingsAddOnMissing)) {
      const reason = err instanceof Error ? err.message : String(err);
      warnOnce(`semantic search unavailable, using full-text results only: ${reason}`);
    }
    return lexical.slice(0, limit);
  }

  const fused = rrfFuse([lexical.map((r) => r.path), semantic.map((s) => s.path)]);
  const lexicalByPath = new Map(lexical.map((r) => [r.path, r]));
  const semanticPaths = new Set(semantic.map((s) => s.path));

  return [...fused.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([p, score]) => {
      const note = byPath.get(p)!;
      const lex = lexicalByPath.get(p);
      const matches = [...(lex ? lex.matches : []), ...(semanticPaths.has(p) ? ["semantic"] : [])];
      return {
        path: note.path,
        title: note.title,
        type: note.type,
        score,
        tags: note.tags,
        excerpt: note.excerpt,
        matches,
      };
    });
}
