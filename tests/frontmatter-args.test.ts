import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFrontmatterAssignments, parseFrontmatterValue } from "../src/core/frontmatter.js";
import { initVault } from "../src/core/scaffold.js";
import { Vault } from "../src/core/vault.js";

describe("parseFrontmatterValue", () => {
  it("reads scalars the way the vault reads frontmatter", () => {
    expect(parseFrontmatterValue("dropped")).toBe("dropped");
    expect(parseFrontmatterValue("5")).toBe(5);
    expect(parseFrontmatterValue("true")).toBe(true);
    expect(parseFrontmatterValue("yes")).toBe("yes");
    expect(parseFrontmatterValue('"123"')).toBe("123");
  });

  it("keeps dates as the strings the user typed", () => {
    expect(parseFrontmatterValue("2026-11-01")).toBe("2026-11-01");
  });

  it("reads flow lists and maps", () => {
    expect(parseFrontmatterValue("[work, llm]")).toEqual(["work", "llm"]);
    expect(parseFrontmatterValue("{owner: me, n: 2}")).toEqual({ owner: "me", n: 2 });
  });

  it("treats YAML's null spellings and nothing as null (which deletes the key)", () => {
    expect(parseFrontmatterValue("null")).toBeNull();
    expect(parseFrontmatterValue("Null")).toBeNull();
    expect(parseFrontmatterValue("NULL")).toBeNull();
    expect(parseFrontmatterValue("~")).toBeNull();
    expect(parseFrontmatterValue("")).toBeNull();
  });

  it("keeps other casings of null as text, as YAML does", () => {
    expect(parseFrontmatterValue("nUlL")).toBe("nUlL");
  });

  it("keeps text that YAML would silently reinterpret", () => {
    expect(parseFrontmatterValue("Note: see X")).toBe("Note: see X");
    expect(parseFrontmatterValue("- a")).toBe("- a");
    expect(parseFrontmatterValue("#work")).toBe("#work");
    expect(parseFrontmatterValue("[unclosed")).toBe("[unclosed");
    expect(parseFrontmatterValue("a: b: c")).toBe("a: b: c");
  });
});

describe("parseFrontmatterAssignments", () => {
  it("splits at the first = so values may contain =", () => {
    expect(
      parseFrontmatterAssignments(["status=paused", "url=https://x.test/?a=b", "due="]),
    ).toEqual({ status: "paused", url: "https://x.test/?a=b", due: null });
  });

  it("rejects arguments without a key", () => {
    expect(() => parseFrontmatterAssignments(["status"])).toThrow(/want key=value/);
    expect(() => parseFrontmatterAssignments(["=paused"])).toThrow(/want key=value/);
  });

  it("stores __proto__ as a key instead of replacing the prototype", () => {
    expect(Object.entries(parseFrontmatterAssignments(["__proto__=null"]))).toEqual([
      ["__proto__", null],
    ]);
  });
});

describe("frontmatter assignments applied to a note", () => {
  let dir: string;
  let vault: Vault;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-fm-args-"));
    initVault(dir, { name: "Test Brain" });
    vault = new Vault(dir);
    vault.createNote({ title: "Doc", type: "project", body: "Body." });
    vault.updateFrontmatter("Doc", { area: "work", status: "active" });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sets, types, and removes keys, and survives a re-read", () => {
    vault.updateFrontmatter(
      "Doc",
      parseFrontmatterAssignments([
        "status=dropped",
        "tags=[work, llm]",
        "due=2026-11-01",
        "owner=nUlL",
        "area=null",
      ]),
    );
    const fm = new Vault(dir).get("Doc")?.frontmatter ?? {};
    expect(fm.status).toBe("dropped");
    expect(fm.tags).toEqual(["work", "llm"]);
    expect(fm.due).toBe("2026-11-01");
    expect(fm.owner).toBe("nUlL");
    expect(fm).not.toHaveProperty("area");
  });
});

describe("frontmatter on js-yaml 5 reads and writes as on js-yaml 4", () => {
  let dir: string;
  let vault: Vault;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-yaml5-"));
    initVault(dir, { name: "YAML" });
    vault = new Vault(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const note = (body: string) => {
    fs.writeFileSync(path.join(dir, "notes", "Y.md"), body);
    vault.refresh();
    return vault.get("notes/Y.md")!;
  };

  it("reads an empty or comment-only block as no keys, and can still write it", () => {
    for (const block of ["", "\n", "# just a comment\n"]) {
      const y = note(`---\n${block}---\n# Y\n`);
      expect(y.frontmatterError).toBeUndefined();
      expect(y.frontmatter).toEqual({});
    }
    vault.updateFrontmatter("notes/Y.md", { status: "active" });
    expect(vault.get("notes/Y.md")!.frontmatter).toEqual({ status: "active" });
  });

  it("keeps js-yaml 4's numbers and mapping keys", () => {
    const y = note(
      "---\naliases: [0b10]\nhex: +0x1F\nhalf: -.5\nlookup: {? [a, b]: value}\nday: 2026-01-05\n---\n",
    );
    expect(y.frontmatterError).toBeUndefined();
    expect(y.frontmatter).toEqual({
      aliases: [2],
      hex: 31,
      half: "-.5",
      lookup: { "a,b": "value" },
      day: "2026-01-05",
    });
  });

  it("keeps a long sequence key whole and reads -0 as 0", () => {
    const items = Array.from({ length: 21 }, (_, i) => i + 1);
    const y = note(`---\nlookup: {? [${items.join(", ")}]: value}\nzero: -0\n---\n`);
    expect(y.frontmatter).toEqual({ lookup: { [items.join(",")]: "value" }, zero: 0 });
    expect(Object.is(y.frontmatter.zero, -0)).toBe(false);
  });

  it("keeps quotes js-yaml 4 wrote when another key changes", () => {
    const block = "answer: 'no'\nat: '12:30'\nnote: '-tbd'\nday: 2026-01-05\n";
    note(`---\n${block}---\n# Y\n`);
    vault.updateFrontmatter("notes/Y.md", { status: "active" });
    const raw = fs.readFileSync(path.join(dir, "notes", "Y.md"), "utf8");
    expect(raw).toBe(`---\n${block}status: active\n---\n# Y\n`);
  });
});
