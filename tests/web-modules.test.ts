import { describe, expect, it } from "vitest";
import { Simulation } from "../web/layout.js";
import { parseInline, parseMarkdown, plainText, splitRow } from "../web/markdown.js";

describe("markdown reader", () => {
  it("reads headings, nested lists and tasks", () => {
    const blocks = parseMarkdown(
      "# Title\n\n- [ ] open\n- [x] done\n  - child\n- [-] dropped\n\n1. first\n2. second",
    );
    expect(blocks[0]).toMatchObject({ kind: "heading", depth: 1 });
    const list = blocks[1];
    expect(list).toMatchObject({ kind: "list", ordered: false });
    if (list?.kind !== "list") throw new Error("expected a list");
    expect(list.items.map((i) => i.task)).toEqual(["open", "done", "cancelled"]);
    expect(list.items[1]?.children[0]).toMatchObject({ kind: "list" });
    expect(blocks[2]).toMatchObject({ kind: "list", ordered: true });
  });

  it("splits table rows but keeps escaped pipes inside their cell", () => {
    expect(splitRow("| [[A\\|alias]] | b |")).toEqual(["[[A\\|alias]]", "b"]);
    const [table] = parseMarkdown("| a | b |\n| --- | --- |\n| [[X\\|y]] | 2 |");
    expect(table).toMatchObject({ kind: "table" });
    if (table?.kind !== "table") throw new Error("expected a table");
    expect(table.rows[0]?.[0]).toEqual([{ kind: "wikilink", target: "X", label: "y" }]);
  });

  it("follows only http, https and mailto links", () => {
    expect(parseInline("[ok](https://example.com)")[0]).toMatchObject({ kind: "link" });
    expect(parseInline("[bad](javascript:alert(1))").some((t) => t.kind === "link")).toBe(false);
    expect(parseInline("[bad](data:text/html,x)").some((t) => t.kind === "link")).toBe(false);
  });

  it("reads wikilinks with a heading and an alias", () => {
    expect(parseInline("[[Note#Part|shown]]")).toEqual([
      { kind: "wikilink", target: "Note", heading: "Part", label: "shown" },
    ]);
    expect(parseInline("[[#Local]]")).toEqual([
      { kind: "wikilink", target: "", heading: "Local", label: "Local" },
    ]);
  });

  it("treats code spans as code, pairing backtick runs as CommonMark does", () => {
    expect(parseInline("`` a `[[x]]` b ``")).toEqual([{ kind: "code", text: "a `[[x]]` b" }]);
    expect(parseInline("``[[Real]]`").some((t) => t.kind === "wikilink")).toBe(true);
  });

  it("closes a fence only on a matching line, keeping other lines as code", () => {
    const [code, after] = parseMarkdown("~~~\n~~~ not a close\n    ~~~\nstill code\n~~~\n# after");
    expect(code).toEqual({
      kind: "code",
      lang: "",
      text: "~~~ not a close\n    ~~~\nstill code",
    });
    expect(after).toMatchObject({ kind: "heading" });
  });

  it("reads ```code``` on one line as inline code, not as a fence opening", () => {
    const blocks = parseMarkdown("Run ```make``` first\n\n# Important\n\nText");
    expect(blocks.map((b) => b.kind)).toEqual(["paragraph", "heading", "paragraph"]);
    const line = parseMarkdown("```inline```\n\n# Important");
    expect(line.map((b) => b.kind)).toEqual(["paragraph", "heading"]);
    // A tilde fence may still carry backticks in its info string.
    expect(parseMarkdown("~~~ a`b\ncode\n~~~")[0]).toMatchObject({ kind: "code" });
  });

  it("survives absurdly deep quotes and lists without overflowing the stack", () => {
    expect(() => parseMarkdown(`${"> ".repeat(100_000)}text`)).not.toThrow();
    const deepList = Array.from({ length: 5_000 }, (_, i) => `${" ".repeat(i)}- item ${i}`).join(
      "\n",
    );
    expect(() => parseMarkdown(deepList)).not.toThrow();
  });

  it("gives the plain text of inline markup", () => {
    expect(plainText(parseInline("**Bold** [[A|alias]] `code` #tag"))).toBe("Bold alias code #tag");
  });

  it("marks as tags only what the vault's tag rule counts, so a clicked tag finds its notes", () => {
    const tags = (text: string) =>
      parseInline(text).flatMap((t) => (t.kind === "tag" ? [t.tag] : []));
    expect(tags("Read #infra/deploy and (#ops_2), not a#b")).toEqual(["infra/deploy", "ops_2"]);
    // The core parser (src/core/parse.ts) takes ASCII tags that start with a letter.
    expect(tags("#研究 #_draft #2026")).toEqual([]);
  });
});

describe("graph layout", () => {
  /** @param {number} n */
  const make = (n: number, links: [number, number][]) => {
    const nodes = Array.from({ length: n }, () => ({ x: Number.NaN, y: Number.NaN, vx: 0, vy: 0 }));
    const sim = new Simulation(
      nodes,
      links.map(([source, target]) => ({ source, target })),
    );
    for (let i = 0; i < 300 && sim.running; i++) sim.tick();
    return nodes;
  };

  it("settles to finite positions, with linked notes closer than unlinked ones", () => {
    const links: [number, number][] = [];
    for (let i = 0; i < 20; i++) links.push([i, (i + 1) % 20]);
    for (let i = 20; i < 40; i++) links.push([i, 20 + ((i + 1) % 20)]);
    const nodes = make(40, links);
    expect(nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
    const dist = (a: number, b: number) =>
      Math.hypot((nodes[a]?.x ?? 0) - (nodes[b]?.x ?? 0), (nodes[a]?.y ?? 0) - (nodes[b]?.y ?? 0));
    const linked = links.reduce((sum, [a, b]) => sum + dist(a, b), 0) / links.length;
    let unlinked = 0;
    for (let i = 0; i < 20; i++) unlinked += dist(i, 20 + i);
    expect(linked).toBeLessThan(unlinked / 20);
  });

  it("pushes coincident notes apart", () => {
    const nodes = Array.from({ length: 5 }, () => ({ x: 0, y: 0, vx: 0, vy: 0 }));
    const sim = new Simulation(nodes, []);
    for (let i = 0; i < 50; i++) sim.tick();
    const spots = new Set(nodes.map((n) => `${n.x.toFixed(3)},${n.y.toFixed(3)}`));
    expect(spots.size).toBe(5);
  });
});
