import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctor } from "../src/core/doctor.js";
import { collectionTag, importMem } from "../src/core/import-mem.js";
import { Vault } from "../src/core/vault.js";
import { createFileExclusive } from "../src/core/write.js";

let root: string;
let dir: string;
let src: string;

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

/** A git vault that auto-commits, plus an empty folder for the export. */
function makeVault(config: Record<string, unknown> = {}): Vault {
  dir = path.join(root, "vault");
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-q"]);
  fs.writeFileSync(
    path.join(dir, "brain.config.json"),
    JSON.stringify({
      name: "Import",
      git: { autoCommit: true, authorName: "Test", authorEmail: "t@example.com" },
      ...config,
    }),
  );
  git(["add", "-A"]);
  git(["-c", "user.name=Seed", "-c", "user.email=s@example.com", "commit", "-q", "-m", "seed"]);
  return new Vault(dir);
}

function write(rel: string, content: string | Buffer): void {
  const file = path.join(src, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

/** An export in Mem's folder layout, covering the link forms the importer rewrites. */
function folderExport(): void {
  write(
    "notes/Trip planning.md",
    [
      "---",
      "title: Trip planning",
      "tags: [travel]",
      "source: https://example.com/clip",
      "---",
      "# Trip planning",
      "",
      "See [the budget](Budget%20sheet.md#Totals) and [[Packing List]].",
      "Map: ![map](../attachments/map%20(old).png)",
      "Elsewhere: [site](https://example.com/a.md) and [gone](Missing.md).",
      "Inline `[code](Budget%20sheet.md)` stays.",
      "```",
      "[fenced](Budget%20sheet.md)",
      "```",
      "",
    ].join("\r\n"),
  );
  write("notes/Budget sheet.md", "# Budget: 2027?\n\n## Totals\n\n$100\n");
  write("notes/packing.md", "# Packing List\n\n- socks\n");
  write("notes/Untitled note.md", "No heading here, links to [[Trip planning]]. [Up](#top)\n");
  write("notes/Same.md", "# Dup\n\nfirst\n");
  write("notes/Same again.md", "# Dup\n\nsecond\n");
  write(
    "collections/Travel Ideas.md",
    "# Travel Ideas\n\n- [Trip](../notes/Trip%20planning.md)\n- [[Packing List]]\n",
  );
  write("collections/2027 plans.md", "# 2027 plans\n\n- [Budget](../notes/Budget%20sheet.md)\n");
  write("attachments/map (old).png", PNG);
  write("export-report.md", "# Export report\n\n1 item could not be exported.\n");
  write(".DS_Store", "junk");
}

function read(rel: string): string {
  return fs.readFileSync(path.join(dir, rel), "utf8");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bb-import-"));
  src = path.join(root, "export");
  fs.mkdirSync(src);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("importMem: folder export", () => {
  it("imports notes, attachments, collections and the report in one commit", () => {
    const vault = makeVault();
    folderExport();
    const before = git(["rev-list", "--count", "HEAD"]).trim();
    const result = importMem(vault, src);
    expect(git(["rev-list", "--count", "HEAD"]).trim()).toBe(String(Number(before) + 1));
    expect(git(["log", "-1", "--format=%s"]).trim()).toBe(
      "big-brain: import 6 notes from Mem into imports/mem",
    );
    expect(git(["status", "--porcelain"]).trim()).toBe("");

    expect(result.notes.map((n) => n.to).sort()).toEqual([
      "imports/mem/Budget 2027.md",
      "imports/mem/Dup 2.md",
      "imports/mem/Dup.md",
      "imports/mem/Mem export report.md",
      "imports/mem/Packing List.md",
      "imports/mem/Trip planning.md",
      "imports/mem/Untitled note.md",
      "imports/mem/collections/2027 plans.md",
      "imports/mem/collections/Travel Ideas.md",
    ]);
    expect(result.notes.every((n) => n.status === "add")).toBe(true);
    expect(result.collections).toEqual(["c-2027-plans", "travel-ideas"]);
    expect(result.unresolvedLinks).toEqual(["notes/Trip planning.md → [gone](Missing.md)"]);
    // The same bytes, at the export's path under the folder.
    expect(fs.readFileSync(path.join(dir, "imports/mem/attachments/map (old).png"))).toEqual(PNG);
    expect(fs.existsSync(path.join(dir, "imports/mem/.DS_Store"))).toBe(false);

    const trip = read("imports/mem/Trip planning.md");
    expect(trip).toContain("See [[Budget 2027#Totals|the budget]] and [[Packing List]].");
    expect(trip).toContain("Map: ![map](attachments/map%20%28old%29.png)");
    expect(trip).toContain("Elsewhere: [site](https://example.com/a.md) and [gone](Missing.md).");
    expect(trip).toContain("Inline `[code](Budget%20sheet.md)` stays.");
    expect(trip).toContain("[fenced](Budget%20sheet.md)");
    expect(trip).not.toContain("\r");

    const note = vault.get("imports/mem/Trip planning.md")!;
    // Existing frontmatter kept (a clip's `source` URL included), collection tag added.
    expect(note.frontmatter.source).toBe("https://example.com/clip");
    expect(note.frontmatter.imported_from).toBe("mem");
    expect(note.frontmatter.mem_file).toBe("notes/Trip planning.md");
    expect(note.tags).toEqual(["travel", "travel-ideas"]);
    expect(vault.get("imports/mem/Packing List.md")!.tags).toEqual(["travel-ideas"]);
    expect(vault.get("imports/mem/Budget 2027.md")!.tags).toEqual(["c-2027-plans"]);
    expect(read("imports/mem/Untitled note.md")).toContain(
      "links to [[Trip planning]]. [Up](#top)",
    );
    expect(read("imports/mem/collections/Travel Ideas.md")).toContain("- [[Trip planning|Trip]]");

    // Every rewritten link resolves in the vault.
    const broken = vault
      .notes(true)
      .flatMap((n) =>
        n.links.filter((l) => !vault.resolveLink(l.target)).map((l) => `${n.path}: ${l.target}`),
      );
    expect(broken).toEqual([]);
  });

  it("writes nothing on a dry run, and a second run adds nothing and commits nothing", () => {
    const vault = makeVault();
    folderExport();
    const head = git(["rev-parse", "HEAD"]).trim();
    const dry = importMem(vault, src, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.notes.filter((n) => n.status === "add")).toHaveLength(9);
    expect(fs.existsSync(path.join(dir, "imports"))).toBe(false);
    expect(git(["rev-parse", "HEAD"]).trim()).toBe(head);

    importMem(vault, src);
    const after = git(["rev-parse", "HEAD"]).trim();
    const again = importMem(new Vault(dir), src);
    expect(again.notes.every((n) => n.status === "exists")).toBe(true);
    expect(again.attachments.every((a) => a.status === "exists")).toBe(true);
    expect(again.notes.map((n) => n.to)).toEqual(
      importMem(new Vault(dir), src, { dryRun: true }).notes.map((n) => n.to),
    );
    expect(git(["rev-parse", "HEAD"]).trim()).toBe(after);
  });

  it("never replaces a note it didn't import, and keeps every name in the vault unique", () => {
    const vault = makeVault();
    vault.createNote({ title: "Trip planning", folder: "imports/mem", body: "mine" });
    vault.createNote({ title: "Packing List", folder: "notes", body: "also mine" });
    vault.createNote({ title: "Lists", folder: "notes", frontmatter: { aliases: ["Dup"] } });
    folderExport();
    const result = importMem(vault, src);
    expect(read("imports/mem/Trip planning.md")).toContain("mine");
    expect(read("notes/Packing List.md")).toContain("also mine");
    const to = (from: string) => result.notes.find((n) => n.from === from)!.to;
    expect(to("notes/Trip planning.md")).toBe("imports/mem/Trip planning (Mem).md");
    expect(to("notes/packing.md")).toBe("imports/mem/Packing List (Mem).md");
    // "Dup" is another note's alias, so both imported Dups are renamed.
    // (in export path order: "Same again.md" sorts before "Same.md")
    expect([to("notes/Same again.md"), to("notes/Same.md")]).toEqual([
      "imports/mem/Dup (Mem).md",
      "imports/mem/Dup (Mem) 2.md",
    ]);
    // Links follow the new names and keep the words the reader saw.
    expect(read("imports/mem/Trip planning (Mem).md")).toContain(
      "[[Packing List (Mem)|Packing List]]",
    );
    expect(read("imports/mem/collections/Travel Ideas.md")).toContain(
      "[[Trip planning (Mem)|Trip]]",
    );
    const fresh = new Vault(dir);
    expect(fresh.get("imports/mem/Dup (Mem) 2.md")!.frontmatter).toMatchObject({
      title: "Dup (Mem) 2",
      mem_title: "Dup",
    });
    expect(fresh.get("imports/mem/Mem export report.md")!.title).toBe("Mem export report");
    expect(runDoctor(fresh).filter((f) => f.rule === "duplicate-name")).toEqual([]);
    expect(fresh.resolveLink("Packing List")!.path).toBe("notes/Packing List.md");
    // A second run finds its own renamed notes and adds nothing.
    const again = importMem(fresh, src);
    expect(again.notes.every((n) => n.status === "exists")).toBe(true);
    expect(again.notes.map((n) => n.to)).toEqual(result.notes.map((n) => n.to));
  });

  it("never follows a symlink out of the export", () => {
    const vault = makeVault();
    folderExport();
    const secret = path.join(root, "secret.txt");
    fs.writeFileSync(secret, "do not copy");
    fs.symlinkSync(secret, path.join(src, "attachments", "key.txt"));
    fs.symlinkSync(secret, path.join(src, "notes", "Linked.md"));
    const result = importMem(vault, src);
    expect(result.skipped.sort()).toEqual(["attachments/key.txt", "notes/Linked.md"]);
    expect(fs.existsSync(path.join(dir, "imports/mem/attachments/key.txt"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "imports/mem/Linked.md"))).toBe(false);
  });

  it("keeps a different attachment already at the target and copies beside it", () => {
    const vault = makeVault();
    folderExport();
    fs.mkdirSync(path.join(dir, "imports/mem/attachments"), { recursive: true });
    fs.writeFileSync(path.join(dir, "imports/mem/attachments/map (old).png"), "other");
    const result = importMem(vault, src);
    expect(result.attachments[0]).toMatchObject({
      to: "imports/mem/attachments/map (old) 2.png",
      status: "add",
    });
    expect(read("imports/mem/attachments/map (old).png")).toBe("other");
    expect(read("imports/mem/Trip planning.md")).toContain(
      "![map](attachments/map%20%28old%29%202.png)",
    );
  });

  it("keeps frontmatter that doesn't parse as text and says so", () => {
    const vault = makeVault();
    write("notes/Bad.md", "---\ntitle: [unclosed\n---\nbody\n");
    const result = importMem(vault, src);
    expect(result.skipped).toEqual(["notes/Bad.md (frontmatter kept as text)"]);
    const raw = read("imports/mem/Bad.md");
    expect(raw).toContain("title: [unclosed");
    expect(raw).toContain("imported_from: mem");
  });
});

describe("importMem: names, links and large exports", () => {
  it("keeps every file name usable: dots, reserved names, case clashes, long names", () => {
    const vault = makeVault();
    write("notes/dotfile.md", "# .zshrc\n\nalias ll='ls -l'\n");
    write("notes/con.md", "# CON\n");
    write("attachments/Chart.png", "upper");
    write("attachments/chart.png", "lower");
    const long = `${"x".repeat(240)}.png`;
    write(`attachments/${long}`, "long");
    write(
      "notes/Uses.md",
      `![a](../attachments/Chart.png) ![b](../attachments/chart.png) ![c](../attachments/${long})\n`,
    );
    // The dry run makes the same checks, and both runs plan the same names.
    const dry = importMem(vault, src, { dryRun: true });
    const result = importMem(vault, src);
    expect(result.notes.map((n) => n.to)).toEqual(dry.notes.map((n) => n.to));
    expect(result.notes.map((n) => n.to).sort()).toEqual([
      "imports/mem/CON note.md",
      "imports/mem/Uses.md",
      "imports/mem/zshrc.md",
    ]);
    const files = result.attachments.map((a) => a.to);
    expect(new Set(files.map((f) => f.toLowerCase())).size).toBe(3);
    for (const f of files)
      expect(Buffer.byteLength(path.posix.basename(f))).toBeLessThanOrEqual(240);
    // Each link keeps its own file, though the two names differ only in case.
    expect(read("imports/mem/Uses.md")).toContain("![a](attachments/Chart.png)");
    expect(read("imports/mem/Uses.md")).toContain("![b](attachments/chart%202.png)");
    expect(fs.readFileSync(path.join(dir, "imports/mem/attachments/chart 2.png"), "utf8")).toBe(
      "lower",
    );
  });

  it("never guesses which of several same-named notes a link means", () => {
    const vault = makeVault();
    write("notes/standup-1.md", "# Weekly Standup\n\none\n");
    write("notes/standup-2.md", "# Weekly Standup\n\ntwo\n");
    write("notes/Index.md", "# Index\n\nSee [[Weekly Standup]].\n");
    write("collections/Meetings.md", "# Meetings\n\n- [[Weekly Standup]]\n");
    const result = importMem(vault, src);
    expect(read("imports/mem/Index.md")).toContain("See [[Weekly Standup]].");
    expect(result.unresolvedLinks).toEqual([
      "collections/Meetings.md → [[Weekly Standup]] (several notes have this name)",
      "notes/Index.md → [[Weekly Standup]] (several notes have this name)",
    ]);
    // Not tagged by a guess either.
    expect(vault.get("imports/mem/Weekly Standup.md")!.tags).toEqual([]);
  });

  it("resolves links that differ in Unicode form, case, query or extension, and other link forms", () => {
    const vault = makeVault();
    write("notes/Cafe\u0301.md", "# Café\n");
    write("notes/sub/Deep.md", "# Deep\n");
    write("attachments/doc.pdf", "pdf");
    write(
      "notes/Links.md",
      [
        "# Links",
        "",
        "[nfc](Caf%C3%A9.md) [nocase](sub/deep) [query](Caf%C3%A9.md?x=1#Top) [[sub/Deep]]",
        '<img src="../attachments/doc.pdf" alt="x">',
        "",
        "[1]: ../attachments/doc.pdf",
        "",
      ].join("\n"),
    );
    importMem(vault, src);
    const out = read("imports/mem/Links.md");
    expect(out).toContain("[[Café|nfc]] [[Deep|nocase]] [[Café#Top|query]] [[Deep|sub/Deep]]");
    expect(out).toContain('<img src="attachments/doc.pdf" alt="x">');
    expect(out).toContain("[1]: attachments/doc.pdf");
  });

  it("finds a note by its Mem id in an export.json link", () => {
    const vault = makeVault();
    const json = path.join(root, "export.json");
    fs.writeFileSync(
      json,
      JSON.stringify([
        { id: "a1", title: "Groceries", markdown: "- eggs\n" },
        { id: "b2", markdown: "# Plan\n\nBuy what [[a1]] says.\n" },
      ]),
    );
    importMem(vault, json);
    expect(read("imports/mem/Plan.md")).toContain("Buy what [[Groceries|a1]] says.");
  });

  it("commits a large import in one commit", () => {
    const vault = makeVault();
    for (let i = 0; i < 260; i++) write(`notes/Note ${i}.md`, `# Note ${i}\n`);
    const before = Number(git(["rev-list", "--count", "HEAD"]).trim());
    const result = importMem(vault, src);
    expect(result.notes).toHaveLength(260);
    expect(Number(git(["rev-list", "--count", "HEAD"]).trim())).toBe(before + 1);
    expect(git(["show", "--stat", "--format=", "HEAD"])).toContain("260 files changed");
    expect(git(["status", "--porcelain"]).trim()).toBe("");
  });
});

describe("importMem: second review", () => {
  it("never replaces a file that appears just before it lands", () => {
    const target = path.join(root, "made-meanwhile.md");
    fs.writeFileSync(target, "an editor's note");
    expect(createFileExclusive(target, { content: "imported" })).toBe(false);
    fs.writeFileSync(path.join(root, "source.bin"), "big attachment");
    expect(createFileExclusive(target, { copyFrom: path.join(root, "source.bin") })).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toBe("an editor's note");
    expect(fs.readdirSync(root).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    const fresh = path.join(root, "fresh.bin");
    expect(createFileExclusive(fresh, { copyFrom: path.join(root, "source.bin") })).toBe(true);
    expect(fs.readFileSync(fresh, "utf8")).toBe("big attachment");
  });

  it("refuses an ignored or symlinked-out folder in a dry run, as the real run does", () => {
    const vault = makeVault({ ignore: ["imports/**"] });
    write("notes/One.md", "# One\n");
    expect(() => importMem(vault, src, { dryRun: true })).toThrow(/ignored by the vault/);
    expect(() => importMem(vault, src)).toThrow(/ignored by the vault/);
    // Refused before anything was written.
    expect(fs.existsSync(path.join(dir, "imports"))).toBe(false);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "bb-outside-"));
    try {
      fs.symlinkSync(outside, path.join(dir, "elsewhere"));
      const fresh = new Vault(dir);
      expect(() => importMem(fresh, src, { folder: "elsewhere/mem", dryRun: true })).toThrow(
        /outside the vault/,
      );
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("imports a read-only attachment as an ordinary file", () => {
    const vault = makeVault();
    write("attachments/locked.pdf", "pdf");
    fs.chmodSync(path.join(src, "attachments/locked.pdf"), 0o444);
    write("notes/Doc.md", "[pdf](../attachments/locked.pdf)\n");
    importMem(vault, src);
    const copy = path.join(dir, "imports/mem/attachments/locked.pdf");
    expect(fs.readFileSync(copy, "utf8")).toBe("pdf");
    expect(fs.statSync(copy).mode & 0o200).toBe(0o200);
  });

  it("keeps an HTML attribute whole when the path holds its quote character", () => {
    const vault = makeVault();
    write("attachments/O'Brien.pdf", "pdf");
    write("notes/Doc.md", "<a href='../attachments/O%27Brien.pdf'>file</a>\n");
    importMem(vault, src);
    expect(read("imports/mem/Doc.md")).toContain("<a href='attachments/O%27Brien.pdf'>file</a>");
  });
});

describe("importMem: inputs and refusals", () => {
  it("reads the older export.json", () => {
    const vault = makeVault();
    const json = path.join(root, "export.json");
    fs.writeFileSync(
      json,
      JSON.stringify([
        { id: "a1", markdown: "# Groceries\n\n- eggs\n", created: "2022-03-04T10:00:00Z" },
        { id: "b2", markdown: "just text" },
        { id: "c3" },
      ]),
    );
    const result = importMem(vault, json);
    expect(result.layout).toBe("json");
    expect(result.notes.map((n) => n.to)).toEqual([
      "imports/mem/Groceries.md",
      "imports/mem/b2.md",
    ]);
    expect(result.skipped).toEqual(["export.json#c3"]);
    const g = vault.get("imports/mem/Groceries.md")!;
    expect(g.frontmatter).toMatchObject({
      mem_id: "a1",
      created: "2022-03-04",
      imported_from: "mem",
    });
  });

  it("asks for a zip to be unzipped first", () => {
    const vault = makeVault();
    const zip = path.join(root, "mem.zip");
    fs.writeFileSync(zip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]));
    expect(() => importMem(vault, zip)).toThrow(/is a zip file\. Unzip it first/);
  });

  it("refuses a folder with no notes, a folder outside the vault, and a read-only vault", () => {
    const vault = makeVault();
    expect(() => importMem(vault, src)).toThrow(/No notes found/);
    folderExport();
    expect(() => importMem(vault, src, { folder: "../out" })).toThrow(
      /plain folder inside the vault/,
    );
    expect(() => importMem(vault, src, { folder: ".hidden" })).toThrow(/hidden from the vault/);
    expect(() => importMem(vault, src, { folder: ".hidden", dryRun: true })).toThrow(
      /hidden from the vault/,
    );
    const readOnly = new Vault(dir, { readOnly: true });
    expect(() => importMem(readOnly, src)).toThrow(/read-only/);
    expect(fs.existsSync(path.join(dir, "imports"))).toBe(false);
  });

  it("undoes the whole batch when the folder is ignored by the vault", () => {
    const vault = makeVault({ ignore: ["imports/**"] });
    folderExport();
    const head = git(["rev-parse", "HEAD"]).trim();
    expect(() => importMem(vault, src)).toThrow(/ignored by the vault/);
    const left = fs.existsSync(path.join(dir, "imports"))
      ? fs
          .readdirSync(path.join(dir, "imports"), { recursive: true, withFileTypes: true })
          .filter((e) => e.isFile())
      : [];
    expect(left).toEqual([]);
    expect(git(["rev-parse", "HEAD"]).trim()).toBe(head);
  });
});

describe("collectionTag", () => {
  it("makes a tag a note can carry", () => {
    expect(collectionTag("Travel Ideas")).toBe("travel-ideas");
    expect(collectionTag("2027 plans")).toBe("c-2027-plans");
    expect(collectionTag("読書 / Books")).toBe("読書/books");
    expect(collectionTag("!!!")).toBe("collection");
  });
});
