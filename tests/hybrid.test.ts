import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, loadConfig } from "../src/core/config.js";
import { runDoctor } from "../src/core/doctor.js";
import {
  chunkNote,
  createEmbeddingProvider,
  type EmbeddingProvider,
  EmbeddingsAddOnMissing,
  embeddingsAddOnInstalled,
  hybridSearch,
  rrfFuse,
  SemanticIndex,
} from "../src/core/embeddings.js";
import { relatedNotes } from "../src/core/related.js";
import { initVault } from "../src/core/scaffold.js";
import { localDay } from "../src/core/search.js";
import { Vault } from "../src/core/vault.js";
import { buildServer } from "../src/mcp/server.js";

/**
 * Deterministic fake embedder: hashed character-trigram bag, unit-normalized.
 * Similar texts → similar vectors; no model download, fully reproducible.
 */
const DIM = 64;
function embedText(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  const s = text.toLowerCase().replace(/\s+/g, " ");
  for (let i = 0; i < s.length - 2; i++) {
    const tri = s.slice(i, i + 3);
    let h = 0;
    for (const c of tri) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % DIM]! += 1;
  }
  const norm = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

const fakeProvider: EmbeddingProvider = {
  id: "fake-trigram-v1",
  async embed(texts) {
    return texts.map(embedText);
  },
};

let dir: string;
let vault: Vault;

function enableEmbeddings(): void {
  // Only here: tests that turn semantic search on bring a fake model.
  delete process.env.BIG_BRAIN_SEMANTIC;
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "brain.config.json"), "utf8"));
  cfg.embeddings = { enabled: true, model: "fake-trigram-v1" };
  fs.writeFileSync(path.join(dir, "brain.config.json"), JSON.stringify(cfg));
  vault = new Vault(dir); // reload config
}

let semanticSwitch: string | undefined;

beforeEach(() => {
  semanticSwitch = process.env.BIG_BRAIN_SEMANTIC;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-hybrid-"));
  initVault(dir, { name: "Hybrid Test" });
  vault = new Vault(dir);
});

afterEach(() => {
  if (semanticSwitch === undefined) delete process.env.BIG_BRAIN_SEMANTIC;
  else process.env.BIG_BRAIN_SEMANTIC = semanticSwitch;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("rrfFuse", () => {
  it("ranks items high on both lists above single-list items", () => {
    const fused = rrfFuse([
      ["a", "b", "c"],
      ["b", "d", "a"],
    ]);
    const order = [...fused.entries()].sort((x, y) => y[1] - x[1]).map(([id]) => id);
    expect(order[0]).toBe("b"); // rank2+rank1 beats rank1+rank3
    expect(order[1]).toBe("a");
    expect(fused.get("c")).toBeLessThan(fused.get("d")!);
  });
});

describe("chunkNote", () => {
  it("preserves every word of an oversized paragraph in bounded chunks", () => {
    const words = Array.from({ length: 900 }, (_, i) => `word${i}`);
    const note = vault.createNote({ title: "Long paragraph", body: words.join(" ") });
    const chunks = chunkNote(note);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 2400)).toBe(true);
    expect(
      chunks
        .map((c) => c.slice(note.title.length + 1))
        .join(" ")
        .split(/\s+/),
    ).toEqual(words);
  });

  it("preserves an oversized unbroken Unicode token without splitting surrogate pairs", () => {
    const body = "🌱".repeat(2500);
    const note = vault.createNote({ title: "Token", body });
    const chunks = chunkNote(note);
    expect(chunks.every((c) => c.length <= 2400 && c.isWellFormed())).toBe(true);
    expect(chunks.map((c) => c.slice(note.title.length + 1)).join("")).toBe(body);
  });

  it("splits on H2 sections and prefixes the title", () => {
    vault.createNote({
      title: "Chunky",
      body: "intro text\n\n## One\n\nalpha\n\n## Two\n\nbeta",
    });
    const chunks = chunkNote(vault.get("Chunky")!);
    expect(chunks.length).toBe(3);
    for (const c of chunks) expect(c.startsWith("Chunky\n")).toBe(true);
    expect(chunks[1]).toContain("alpha");
  });
});

describe("SemanticIndex", () => {
  it("re-embeds legacy chunks so previously truncated paragraph tails become searchable", async () => {
    const note = vault.createNote({ title: "Legacy", body: `${"intro ".repeat(700)}tail-marker` });
    const vector = embedText("old truncated input");
    const file = path.join(dir, ".bigbrain", "embeddings.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        model: fakeProvider.id,
        notes: {
          [note.path]: {
            hash: createHash("sha1").update(note.raw).digest("hex"),
            chunks: [vector],
            centroid: vector,
          },
        },
      }),
    );
    const embed = vi.fn(fakeProvider.embed);
    const index = new SemanticIndex(dir, fakeProvider.id);
    expect(await index.ensure([note], { id: fakeProvider.id, embed })).toBe(1);
    expect(embed.mock.calls.flat(2).join(" ")).toContain("tail-marker");
    expect(await index.ensure([note], { id: fakeProvider.id, embed })).toBe(0);
  });

  it.each([
    ["missing notes", undefined],
    ["array notes", []],
    ["null entry", { "notes/One.md": null }],
    ["missing hash", { "notes/One.md": { chunks: [[1]], centroid: [1] } }],
    ["non-string hash", { "notes/One.md": { hash: 1, chunks: [[1]], centroid: [1] } }],
    ["missing chunks", { "notes/One.md": { hash: "x", centroid: [1] } }],
    ["empty chunks", { "notes/One.md": { hash: "x", chunks: [], centroid: [1] } }],
    ["empty vector", { "notes/One.md": { hash: "x", chunks: [[]], centroid: [] } }],
    ["non-numeric vector", { "notes/One.md": { hash: "x", chunks: [["1"]], centroid: [1] } }],
    ["non-finite vector", { "notes/One.md": { hash: "x", chunks: [[null]], centroid: [1] } }],
    ["missing centroid", { "notes/One.md": { hash: "x", chunks: [[1]] } }],
    ["centroid dimension", { "notes/One.md": { hash: "x", chunks: [[1]], centroid: [1, 0] } }],
    ["chunk dimensions", { "notes/One.md": { hash: "x", chunks: [[1], [1, 0]], centroid: [1] } }],
    [
      "note dimensions",
      {
        "notes/One.md": { hash: "x", chunks: [[1]], centroid: [1] },
        "notes/Two.md": { hash: "y", chunks: [[1, 0]], centroid: [1, 0] },
      },
    ],
  ])("rebuilds an index with %s", async (_label, notes) => {
    vault.createNote({ title: "One", body: "recoverable derived data" });
    const file = path.join(dir, ".bigbrain", "embeddings.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, model: fakeProvider.id, notes }));
    const index = new SemanticIndex(dir, fakeProvider.id);
    expect(index.status().notes).toBe(0);
    expect(await index.ensure(vault.notes(true), fakeProvider)).toBe(vault.notes(true).length);
    expect(new SemanticIndex(dir, fakeProvider.id).status().notes).toBe(vault.notes(true).length);
  });

  it("embeds incrementally, drops deleted notes, and invalidates on model change", async () => {
    vault.createNote({ title: "One", body: "kubernetes cluster networking" });
    vault.createNote({ title: "Two", body: "sourdough bread hydration" });
    const index = new SemanticIndex(dir, fakeProvider.id);
    expect(await index.ensure(vault.notes(true), fakeProvider)).toBeGreaterThanOrEqual(2);
    expect(await index.ensure(vault.notes(true), fakeProvider)).toBe(0); // no changes

    vault.appendToNote("One", "pods and services");
    vault.refresh();
    expect(await index.ensure(vault.notes(true), fakeProvider)).toBe(1); // only One

    fs.rmSync(path.join(dir, "notes", "Two.md"));
    vault.refresh();
    await index.ensure(vault.notes(true), fakeProvider);
    const [qv] = await fakeProvider.embed(["sourdough bread"]);
    expect(index.query(qv!).some((r) => r.path === "notes/Two.md")).toBe(false);

    // Different model id → fresh index.
    const other = new SemanticIndex(dir, "other-model");
    expect(other.status().notes).toBe(0);
  });

  it("keeps notes embedded by a concurrent pass in the same process", async () => {
    vault.createNote({ title: "Early", body: "first note" });
    const before = vault.notes(true); // a search that started before Late existed
    vault.createNote({ title: "Late", body: "second note" });
    const after = vault.notes(true);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: EmbeddingProvider = {
      id: fakeProvider.id,
      async embed(texts) {
        await gate;
        return texts.map(embedText);
      },
    };

    // Both instances load the same (empty) index; the older view finishes last.
    const older = new SemanticIndex(dir, fakeProvider.id).ensure(before, slow);
    const newer = new SemanticIndex(dir, fakeProvider.id).ensure(after, fakeProvider);
    release();
    await Promise.all([older, newer]);

    const status = new SemanticIndex(dir, fakeProvider.id).status();
    expect(status.notes).toBe(after.length);
  });

  it("merges with vectors another process saved mid-pass", async () => {
    vault.createNote({ title: "Mine", body: "embedded here" });
    const file = path.join(dir, ".bigbrain", "embeddings.json");
    const foreign = {
      hash: "x",
      chunks: [embedText("other process")],
      centroid: embedText("other process"),
    };
    const meddling: EmbeddingProvider = {
      id: fakeProvider.id,
      async embed(texts) {
        // Simulate another process saving a note this pass doesn't know about.
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          path.join(dir, "notes", "Theirs.md"),
          "---\ntype: note\n---\n\nother process\n",
        );
        fs.writeFileSync(
          file,
          JSON.stringify({
            version: 1,
            model: fakeProvider.id,
            notes: { "notes/Theirs.md": foreign },
          }),
        );
        return texts.map(embedText);
      },
    };

    await new SemanticIndex(dir, fakeProvider.id).ensure(vault.notes(true), meddling);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(Object.keys(saved.notes)).toContain("notes/Theirs.md");
    expect(Object.keys(saved.notes)).toContain("notes/Mine.md");
  });

  it("drops vectors for a note that changed or vanished mid-pass", async () => {
    const edited = vault.createNote({ title: "Edited", body: "version one" });
    const removed = vault.createNote({ title: "Removed", body: "short lived" });
    const notes = vault.notes(true);
    const racing: EmbeddingProvider = {
      id: fakeProvider.id,
      async embed(texts) {
        // Another writer edits one note and deletes another while we embed.
        fs.appendFileSync(edited.absPath, "version two\n");
        fs.rmSync(removed.absPath, { force: true });
        return texts.map(embedText);
      },
    };

    await new SemanticIndex(dir, fakeProvider.id).ensure(notes, racing);
    const saved = JSON.parse(
      fs.readFileSync(path.join(dir, ".bigbrain", "embeddings.json"), "utf8"),
    );
    expect(Object.keys(saved.notes)).not.toContain(edited.path); // re-embedded next pass
    expect(Object.keys(saved.notes)).not.toContain(removed.path);
  });

  it("query ranks semantically (trigram) similar notes first", async () => {
    vault.createNote({ title: "Networking", body: "kubernetes cluster networking pods services" });
    vault.createNote({ title: "Baking", body: "sourdough bread hydration starter levain" });
    const index = new SemanticIndex(dir, fakeProvider.id);
    await index.ensure(vault.notes(true), fakeProvider);
    const [qv] = await fakeProvider.embed(["kubernetes networking pods"]);
    const top = index.query(qv!)[0];
    expect(top!.path).toBe("notes/Networking.md");
  });
});

describe("hybridSearch", () => {
  it.each(["archive", "tag"])(
    "filters %s eligibility before capping semantic candidates",
    async (filter) => {
      enableEmbeddings();
      const folder = filter === "archive" ? "archive" : "notes";
      for (let i = 0; i < 65; i++) {
        fs.writeFileSync(path.join(dir, folder, `Excluded ${i}.md`), "closer but excluded");
      }
      const target = vault.createNote({
        title: "Eligible",
        tags: ["wanted"],
        body: "distant match",
      });
      const provider: EmbeddingProvider = {
        id: "filter-test",
        async embed(texts) {
          return texts.map((text) =>
            text.includes("Eligible")
              ? [0.8, 0.6]
              : text.includes("Excluded") || text === "zzzxxyy"
                ? [1, 0]
                : [0, 1],
          );
        },
      };
      const results = await hybridSearch(
        vault,
        "zzzxxyy",
        {
          limit: 1,
          ...(filter === "tag" ? { tag: "wanted" } : {}),
        },
        { provider },
      );
      expect(results.map((r) => r.path)).toEqual([target.path]);
      expect(results[0]!.matches).toContain("semantic");
    },
  );

  it("never writes the index through a cache folder that links outside the vault", async () => {
    enableEmbeddings();
    vault.createNote({ title: "Solo", body: "quantum flux capacitor" });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "bb-outside-cache-"));
    try {
      fs.writeFileSync(path.join(outside, "embeddings.json"), "unrelated file");
      fs.rmSync(path.join(dir, ".bigbrain"), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(dir, ".bigbrain"));
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const results = await hybridSearch(vault, "quantum", {}, { provider: fakeProvider });
      expect(results.map((r) => r.path)).toEqual(["notes/Solo.md"]);
      expect(fs.readFileSync(path.join(outside, "embeddings.json"), "utf8")).toBe("unrelated file");
      expect(error.mock.calls.flat().join("\n")).toContain("outside the vault");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  const transformersInstalled = (() => {
    try {
      createRequire(import.meta.url).resolve("@huggingface/transformers");
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(transformersInstalled)(
    "falls back to full-text results when the embedding add-on isn't installed",
    async () => {
      enableEmbeddings();
      vault.createNote({ title: "Solo", body: "quantum flux capacitor" });
      vi.spyOn(console, "error").mockImplementation(() => {});
      const results = await hybridSearch(vault, "quantum", {});
      expect(results.map((r) => r.path)).toEqual(["notes/Solo.md"]);
    },
  );

  it("falls back to full-text results when the semantic side fails", async () => {
    enableEmbeddings();
    vault.createNote({ title: "Solo", body: "quantum flux capacitor" });
    vault.createNote({ title: "Duo", body: "quantum entanglement" });
    const broken: EmbeddingProvider = {
      id: "broken",
      async embed() {
        throw new Error("@huggingface/transformers is not installed");
      },
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const results = await hybridSearch(vault, "quantum", { limit: 1 }, { provider: broken });
      const again = await hybridSearch(vault, "quantum", {}, { provider: broken });
      expect(results.map((r) => r.path)).toEqual(
        vault.search("quantum", { limit: 1 }).map((r) => r.path),
      );
      expect(again).toHaveLength(2);
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0]![0])).toContain("semantic search unavailable");
    } finally {
      error.mockRestore();
    }
  });

  it("is exactly lexical when embeddings are disabled", async () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, "brain.config.json"), "utf8"));
    cfg.embeddings = { enabled: false };
    fs.writeFileSync(path.join(dir, "brain.config.json"), JSON.stringify(cfg));
    vault = new Vault(dir);
    vault.createNote({ title: "Solo", body: "quantum flux capacitor" });
    const hybrid = await hybridSearch(vault, "quantum", {});
    const lexical = vault.search("quantum", {});
    expect(hybrid.map((r) => r.path)).toEqual(lexical.map((r) => r.path));
  });

  it("fuses semantic hits and respects filters", async () => {
    enableEmbeddings();
    vault.createNote({
      title: "K8s Ops",
      tags: ["infra"],
      body: "kubernetes cluster networking pods",
    });
    vault.createNote({ title: "Bread", tags: ["cooking"], body: "sourdough bread hydration" });
    const results = await hybridSearch(
      vault,
      "kubernetes networking",
      { tag: "infra" },
      { provider: fakeProvider },
    );
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.tags.includes("infra"))).toBe(true);
    expect(results[0]!.matches).toContain("semantic");
  });
});

describe("semantic search on by default", () => {
  it("is on in the defaults and in new vaults, and BIG_BRAIN_SEMANTIC=off turns it off", () => {
    delete process.env.BIG_BRAIN_SEMANTIC;
    expect(DEFAULT_CONFIG.embeddings.enabled).toBe(true);
    expect(loadConfig(dir).embeddings.enabled).toBe(true);
    for (const off of ["off", "OFF", "0", "false", "no"]) {
      process.env.BIG_BRAIN_SEMANTIC = off;
      expect(loadConfig(dir).embeddings.enabled).toBe(false);
    }
    // Also in a vault with no config file at all.
    fs.rmSync(path.join(dir, "brain.config.json"));
    expect(loadConfig(dir).embeddings.enabled).toBe(false);
    delete process.env.BIG_BRAIN_SEMANTIC;
    expect(loadConfig(dir).embeddings.enabled).toBe(true);
  });

  it.skipIf(embeddingsAddOnInstalled())(
    "uses full-text search quietly when the add-on isn't installed",
    async () => {
      delete process.env.BIG_BRAIN_SEMANTIC;
      vault = new Vault(dir);
      vault.createNote({ title: "Solo", body: "quantum flux capacitor" });
      vault.createNote({ title: "Duo", body: "quantum entanglement, see [[Solo]]" });
      await expect(createEmbeddingProvider(vault.config.embeddings)).rejects.toBeInstanceOf(
        EmbeddingsAddOnMissing,
      );
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const results = await hybridSearch(vault, "quantum", {});
        expect(results.map((r) => r.path)).toEqual(vault.search("quantum", {}).map((r) => r.path));
        const related = await relatedNotes(vault, "Solo");
        expect(related.map((r) => r.title)).toContain("Duo");
        expect(error).not.toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
      const notes = runDoctor(vault).filter((f) => f.rule === "semantic-search-off");
      expect(notes).toHaveLength(1);
      expect(notes[0]!.severity).toBe("info");
      // The source-checkout advice keeps the lockfile in force.
      expect(notes[0]!.message).toContain(
        "`npm install --no-save @huggingface/transformers@^3.8.1`",
      );
      expect(notes[0]!.message).not.toContain("--package-lock=false");
      expect(notes[0]!.message).toContain("SHARP_IGNORE_GLOBAL_LIBVIPS=1");
      process.env.BIG_BRAIN_SEMANTIC = "off";
      expect(runDoctor(new Vault(dir)).some((f) => f.rule === "semantic-search-off")).toBe(false);
    },
  );

  it("never writes its .gitignore outside the vault through a linked cache folder", async () => {
    enableEmbeddings();
    vault = new Vault(dir);
    vault.createNote({ title: "Solo", body: "quantum" });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "bb-outside-cache-"));
    try {
      // The index file links back into the vault, so its own check passes.
      fs.writeFileSync(path.join(dir, "notes", "inside.json"), "{}");
      fs.symlinkSync(path.join(dir, "notes", "inside.json"), path.join(outside, "embeddings.json"));
      fs.rmSync(path.join(dir, ".bigbrain"), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(dir, ".bigbrain"));
      vi.spyOn(console, "error").mockImplementation(() => {});
      await hybridSearch(vault, "quantum", {}, { provider: fakeProvider });
      expect(fs.existsSync(path.join(outside, ".gitignore"))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("says once when it builds the index for many notes", async () => {
    enableEmbeddings();
    vault = new Vault(dir);
    for (let i = 0; i < 25; i++) vault.createNote({ title: `Note ${i}`, body: `quantum ${i}` });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await hybridSearch(vault, "quantum", {}, { provider: fakeProvider });
      vault.createNote({ title: "One more", body: "quantum" });
      await hybridSearch(vault, "quantum", {}, { provider: fakeProvider });
      const notices = error.mock.calls
        .flat()
        .filter((m) => String(m).includes("building the semantic index"));
      expect(notices).toHaveLength(1);
    } finally {
      error.mockRestore();
    }
  });

  it("warns once when related notes can't use a broken add-on", async () => {
    enableEmbeddings();
    vault = new Vault(dir);
    vault.createNote({ title: "Solo", body: "quantum" });
    const broken: EmbeddingProvider = {
      id: "broken-related",
      async embed() {
        throw new Error("native binding missing");
      },
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await relatedNotes(vault, "Solo", { provider: broken });
      expect(error.mock.calls.flat().join("\n")).toContain("native binding missing");
    } finally {
      error.mockRestore();
    }
  });

  it("keeps its cache out of git with its own .gitignore", async () => {
    enableEmbeddings();
    vault = new Vault(dir);
    vault.createNote({ title: "Solo", body: "quantum" });
    await new SemanticIndex(dir, fakeProvider.id).ensure(vault.notes(true), fakeProvider);
    expect(fs.readFileSync(path.join(dir, ".bigbrain", ".gitignore"), "utf8")).toContain("*");
  });
});

describe("search by when a note changed", () => {
  function aged(title: string, date: string): void {
    const note = vault.createNote({ title, body: "quarterly planning notes" });
    const [y, m, d] = date.split("-").map(Number);
    const when = new Date(y!, m! - 1, d!, 12);
    fs.utimesSync(note.absPath, when, when);
  }

  it("filters full-text and fused results by since and until, whole local days", async () => {
    aged("Old", "2026-11-01");
    aged("Mid", "2026-11-15");
    aged("New", "2026-12-01");
    vault.refresh();
    const titles = (rs: { title: string }[]) => rs.map((r) => r.title).sort();
    expect(titles(vault.search("quarterly", { since: "2026-11-15" }))).toEqual(["Mid", "New"]);
    expect(titles(vault.search("quarterly", { until: "2026-11-15" }))).toEqual(["Mid", "Old"]);
    expect(titles(vault.search("quarterly", { since: "2026-11-02", until: "2026-11-30" }))).toEqual(
      ["Mid"],
    );
    enableEmbeddings();
    vault = new Vault(dir);
    const fused = await hybridSearch(
      vault,
      "quarterly",
      // until too: the vault's template notes were all written today
      { since: "2026-11-15", until: "2026-12-01" },
      { provider: fakeProvider },
    );
    expect(titles(fused)).toEqual(["Mid", "New"]);
    expect(() => vault.search("quarterly", { since: "2026-02-30" })).toThrow(/Not a date/);
    expect(titles(vault.search("quarterly", { since: "0001-01-01", until: "0099-12-31" }))).toEqual(
      [],
    );
  });

  it("ends a day at the next midnight even when the clocks change at midnight", () => {
    const tz = process.env.TZ;
    // Sao Paulo's clocks went from 00:00 to 01:00 on 2018-11-04.
    process.env.TZ = "America/Sao_Paulo";
    try {
      const [start, end] = localDay("2018-11-04");
      expect(new Date(start).getHours()).toBe(1);
      expect(end).toBe(new Date(2018, 10, 5).getTime());
      expect(new Date(end).getHours()).toBe(0);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it("takes since and until over MCP, and refuses another date format", async () => {
    aged("Old", "2026-11-01");
    aged("New", "2026-12-01");
    vault.refresh();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildServer(vault).connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
    const found = await client.callTool({
      name: "search_notes",
      arguments: { query: "quarterly", since: "2026-11-20" },
    });
    const text = (found.content as Array<{ text: string }>)[0]!.text;
    expect(text).toContain("New");
    expect(text).not.toContain("Old");
    const bad = await client.callTool({
      name: "search_notes",
      arguments: { query: "quarterly", since: "12/01/2026" },
    });
    expect(bad.isError).toBe(true);
    await client.close();
  });
});

describe("index CLI", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock("../src/core/embeddings.js");
    vi.resetModules();
  });

  /** Run `big-brain index`, with a fake model and the add-on present unless `installed` is false. */
  async function indexCommand(
    args: string[],
    provider: ReturnType<typeof vi.fn>,
    installed = true,
  ) {
    vi.resetModules();
    vi.doMock("../src/core/embeddings.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/core/embeddings.js")>()),
      createEmbeddingProvider: provider,
      embeddingsAddOnInstalled: () => installed,
    }));
    const { Command } = await import("commander");
    const parse = vi.spyOn(Command.prototype, "parseAsync").mockImplementation(async function () {
      return this;
    });
    await import("../src/cli/index.js");
    const program = parse.mock.instances[0]!;
    parse.mockRestore();
    return program.parseAsync(["node", "big-brain", "--vault", dir, "index", ...args]);
  }

  it("reports index status without loading the embedding provider", async () => {
    enableEmbeddings();
    await new SemanticIndex(dir, fakeProvider.id).ensure(vault.notes(true), fakeProvider);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("CLI exited");
    });
    const provider = vi.fn().mockRejectedValue(new Error("model unavailable"));
    await indexCommand(["--status"], provider);
    expect(provider).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`model ${fakeProvider.id}`));
  });

  it("explains the missing add-on instead of failing, for index and its status", async () => {
    enableEmbeddings();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("CLI exited");
    });
    const provider = vi.fn().mockResolvedValue(fakeProvider);
    await indexCommand([], provider, false);
    await indexCommand(["--status"], provider, false);
    expect(exit).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
    const out = log.mock.calls.flat().join("\n");
    expect(out.match(/needs @huggingface\/transformers/g)).toHaveLength(2);
  });

  it("refuses to rebuild through a cache folder that links outside the vault", async () => {
    enableEmbeddings();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "bb-outside-cache-"));
    try {
      fs.writeFileSync(path.join(outside, "embeddings.json"), "unrelated file");
      fs.rmSync(path.join(dir, ".bigbrain"), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(dir, ".bigbrain"));
      vi.spyOn(console, "log").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("CLI exited");
      });
      const provider = vi.fn().mockResolvedValue(fakeProvider);
      await expect(indexCommand(["--rebuild"], provider)).rejects.toThrow("CLI exited");
      expect(error.mock.calls.flat().join("\n")).toContain("outside the vault");
      expect(fs.readFileSync(path.join(outside, "embeddings.json"), "utf8")).toBe("unrelated file");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("rejects status with rebuild before loading a model or removing the index", async () => {
    enableEmbeddings();
    await new SemanticIndex(dir, fakeProvider.id).ensure(vault.notes(true), fakeProvider);
    const file = path.join(dir, ".bigbrain", "embeddings.json");
    const before = fs.readFileSync(file, "utf8");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("CLI exited");
    });
    const provider = vi.fn().mockResolvedValue(fakeProvider);
    await expect(indexCommand(["--status", "--rebuild"], provider)).rejects.toThrow("CLI exited");
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/--status.*--rebuild/));
    expect(provider).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
});

describe("relatedNotes", () => {
  it("filters archived neighbors before capping semantic candidates", async () => {
    enableEmbeddings();
    const source = vault.createNote({ title: "S", body: "source" });
    const target = vault.createNote({ title: "T", body: "eligible neighbor" });
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(path.join(dir, "archive", `Excluded ${i}.md`), "excluded neighbor");
    }
    vault.refresh();
    const provider: EmbeddingProvider = {
      id: "related-filter-test",
      async embed(texts) {
        return texts.map((text) =>
          text.includes("eligible neighbor")
            ? [0.8, 0.6]
            : text.includes("source") || text.includes("excluded neighbor")
              ? [1, 0]
              : [0, 1],
        );
      },
    };

    const results = await relatedNotes(vault, source.path, { limit: 1, provider });
    expect(results.map((r) => r.path)).toEqual([target.path]);
    expect(results[0]!.reasons).toContain("semantically similar (0.80)");
  });

  it("scores links, shared tags, co-citation, and mentions with reasons", async () => {
    vault.createNote({ title: "Hub", tags: ["adtech"], body: "central" });
    vault.createNote({ title: "Alpha", tags: ["adtech", "rare-tag"], body: "See [[Hub]]." });
    vault.createNote({
      title: "Beta",
      tags: ["rare-tag"],
      body: "Also [[Hub]] and mentions Alpha here.",
    });
    vault.createNote({ title: "Loner", body: "unrelated content" });

    const related = await relatedNotes(vault, "Alpha");
    const paths = related.map((r) => r.path);
    expect(paths).toContain("notes/Hub.md"); // direct link
    expect(paths).toContain("notes/Beta.md"); // co-citation + shared rare tag + mention
    expect(paths).not.toContain("notes/Loner.md");

    const beta = related.find((r) => r.path === "notes/Beta.md")!;
    expect(beta.reasons.join(" ")).toMatch(/shared link/);
    expect(beta.reasons.join(" ")).toMatch(/rare-tag/);
    expect(beta.reasons.join(" ")).toMatch(/mentions/);
  });

  it("finds title mentions in both directions, as whole phrases, without double-counting links", async () => {
    vault.createNote({
      title: "Source",
      body: "We should revisit Kafka Migration soon. Shipping v2.",
    });
    vault.createNote({ title: "Kafka Migration", body: "plan" });
    vault.createNote({ title: "Shipp", body: "unrelated" }); // only a substring of "Shipping"
    vault.createNote({ title: "Linked Note", body: "x" });
    vault.createNote({ title: "Linker", body: "See [[Source]]; Source is great." });

    const related = await relatedNotes(vault, "Source");
    const kafka = related.find((r) => r.title === "Kafka Migration");
    expect(kafka?.reasons).toContain("mentioned in this note");
    expect(related.some((r) => r.title === "Shipp")).toBe(false);

    vault.createNote({ title: "Caf\u00e9 Noir", body: "x" });
    vault.appendToNote("Source", "Dinner at Cafe\u0301 Noir."); // decomposed accent
    const again = await relatedNotes(vault, "Source");
    expect(again.find((r) => r.title === "Caf\u00e9 Noir")?.reasons).toContain(
      "mentioned in this note",
    );

    const linker = related.find((r) => r.title === "Linker")!;
    expect(linker.reasons).toContain("links here");
    expect(linker.reasons).not.toContain("mentions this note's title");
  });

  it("adds semantic neighbors when embeddings are on", async () => {
    enableEmbeddings();
    vault.createNote({
      title: "K8s Ops",
      body: "kubernetes cluster networking pods services deployment",
    });
    vault.createNote({
      title: "K8s Security",
      body: "kubernetes cluster networking pods security policies",
    });
    vault.createNote({ title: "Bread", body: "sourdough hydration starter levain crumb" });
    const related = await relatedNotes(vault, "K8s Ops", { provider: fakeProvider });
    const sec = related.find((r) => r.path === "notes/K8s Security.md");
    expect(sec).toBeDefined();
    expect(sec!.reasons.join(" ")).toMatch(/semantically similar/);
  });
});

describe("doctor consolidation rules", () => {
  it("flags bloated notes and near-duplicates", () => {
    vault.createNote({ title: "Big", body: `## S\n\n${"long paragraph of text ".repeat(500)}` });
    const dupBody =
      "identical content about programmatic advertising deals curation segments exchange bidding auctions ".repeat(
        10,
      );
    vault.createNote({ title: "Dup One", body: dupBody });
    vault.createNote({ title: "Dup Two", body: `${dupBody} tiny difference` });
    const rules = runDoctor(vault).map((f) => f.rule);
    expect(rules).toContain("bloated-note");
    expect(rules).toContain("possible-duplicate");
  });
});
