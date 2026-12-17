import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteFindings, runDoctor, writeWarnings } from "../src/core/doctor.js";
import { recordNoteWrites } from "../src/core/note-writes.js";
import { initVault } from "../src/core/scaffold.js";
import { Vault } from "../src/core/vault.js";
import { buildServer } from "../src/mcp/server.js";

let dir: string;
let vault: Vault;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-write-warnings-"));
  initVault(dir, { name: "Write warnings" });
  vault = new Vault(dir);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(rel: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

async function connect() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await buildServer(vault).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

/** A tool result's text blocks: the write's own result first, then any warnings. */
async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const blocks = (result.content as Array<{ type: string; text: string }>).map((c) => c.text);
  return { blocks, isError: result.isError === true };
}

describe("MCP write warnings", () => {
  it("tells the agent about a link it just wrote that resolves to nothing", async () => {
    write("projects/Factory.md", "# Factory\n\n## Log\n");
    const client = await connect();
    const { blocks } = await call(client, "append_note", {
      ref: "Factory",
      heading: "Log",
      text: "- 2026-12-15: a [[repos]] env entry can give runs a database",
    });
    expect(blocks[0]).toBe("Appended to projects/Factory.md under 'Log'");
    expect(blocks).toHaveLength(2);
    expect(blocks[1]).toContain("broken-link in projects/Factory.md: [[repos]] does not resolve");
    expect(blocks[1]).toContain("`backticks`");
  });

  it("says nothing about problems the note already had", async () => {
    write("projects/Factory.md", "# Factory\n\nSee [[Nowhere]].\n\n## Log\n");
    const client = await connect();
    const { blocks } = await call(client, "append_note", {
      ref: "Factory",
      heading: "Log",
      text: "- 2026-12-15: linked [[How this vault works]] and [[Nowhere]] again",
    });
    expect(blocks).toEqual(["Appended to projects/Factory.md under 'Log'"]);
  });

  it("says nothing when a fresh vault logs to a new daily note", async () => {
    const client = await connect();
    const { blocks } = await call(client, "daily_log", { text: "started the day" });
    expect(blocks).toHaveLength(1);
  });

  it("flags a created note whose title another note already has", async () => {
    write("projects/Fleet.md", "# Fleet\n");
    const client = await connect();
    const { blocks } = await call(client, "create_note", { title: "Fleet", type: "reference" });
    expect(blocks[0]).toBe("Created reference/Fleet.md");
    expect(blocks[1]).toContain("duplicate-name");
    expect(blocks[1]).toContain("projects/Fleet.md");
  });

  it("flags a second heading that appends would never reach", async () => {
    write("projects/Factory.md", "# Factory\n\n## Log\n\n- 2026-12-01: start\n");
    const client = await connect();
    const { blocks } = await call(client, "append_note", {
      ref: "Factory",
      text: "## Log\n\n- 2026-12-15: more",
    });
    expect(blocks[1]).toContain(
      'duplicate-heading in projects/Factory.md: Heading "Log" appears 2',
    );
  });

  it("flags a repository another note already owns", async () => {
    write("projects/A.md", "---\nrepos: [me/app]\n---\n# A\n");
    write("projects/B.md", "# B\n");
    const client = await connect();
    const { blocks } = await call(client, "update_frontmatter", {
      ref: "B",
      updates: { repos: ["me/app"] },
    });
    expect(blocks[1]).toContain("shared-repo in projects/B.md: me/app is listed under repos: by 2");
  });

  it("flags links elsewhere that a removed alias leaves pointing at nothing", async () => {
    write("projects/Fleet.md", "---\naliases: [Agents]\n---\n# Fleet\n");
    write("notes/Plan.md", "# Plan\n\nRuns on [[Agents]] and [[Fleet]].\n");
    const client = await connect();
    const { blocks } = await call(client, "update_frontmatter", {
      ref: "Fleet",
      updates: { aliases: null },
    });
    expect(blocks).toHaveLength(2);
    expect(blocks[1]).toContain("broken-link in notes/Plan.md: [[Agents]] does not resolve");
    expect(blocks[1]).not.toContain("[[Fleet]]");
  });

  it("leaves failed writes and reads alone", async () => {
    write("projects/Factory.md", "# Factory\n\nSee [[Nowhere]].\n");
    const client = await connect();
    const failed = await call(client, "edit_note", {
      ref: "Factory",
      old_text: "not in the note",
      new_text: "[[Also nowhere]]",
    });
    expect(failed.isError).toBe(true);
    expect(failed.blocks).toHaveLength(1);
    const read = await call(client, "read_note", { ref: "Factory" });
    expect(read.blocks).toHaveLength(1);
  });

  it("lists at most ten problems", async () => {
    write("projects/Factory.md", "# Factory\n");
    const client = await connect();
    const links = Array.from({ length: 12 }, (_, i) => `[[Missing ${i}]]`).join(" ");
    const { blocks } = await call(client, "append_note", { ref: "Factory", text: links });
    expect(blocks[1]).toContain("12 problems");
    expect(blocks[1]).toContain("…and 2 more");
    expect(blocks[1]!.split("\n").filter((l) => l.startsWith("- broken-link"))).toHaveLength(10);
  });
});

describe("recording writes", () => {
  it("keeps concurrent calls' writes apart", async () => {
    write("notes/A.md", "# A\n");
    write("notes/B.md", "# B\n");
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const [a, b] = await Promise.all([
      recordNoteWrites(async () => {
        await tick();
        vault.appendToNote("A", "[[Gone A]]");
        await tick();
      }),
      recordNoteWrites(async () => {
        vault.appendToNote("B", "[[Gone B]]");
        await tick();
      }),
    ]);
    expect(a.writes.map((w) => w.after.path)).toEqual(["notes/A.md"]);
    expect(b.writes.map((w) => w.after.path)).toEqual(["notes/B.md"]);
    expect(writeWarnings(a.writes).map((f) => f.message)).toEqual([
      "[[Gone A]] does not resolve to any note",
    ]);
  });

  it("compares a note written twice in one call from its first state to its last", async () => {
    write("notes/A.md", "# A\n\n[[Gone]]\n");
    const { writes } = await recordNoteWrites(() => {
      vault.replaceBody("A", "# A\n");
      vault.appendToNote("A", "[[Gone]]");
    });
    expect(writes).toHaveLength(2);
    expect(writeWarnings(writes)).toEqual([]);
  });
});

describe("noteFindings", () => {
  it("matches a full doctor run for the note", () => {
    write("projects/Fleet.md", "---\nrepos: [me/app]\naliases: [Ships]\n---\n# Fleet\n");
    write(
      "notes/Mixed.md",
      "---\nrepos: [me/app]\naliases: [Ships]\n---\n# Mixed\n\n[[Nowhere]] [[fleet]]\n\n## Log\n\n## Log\n",
    );
    write("notes/Bad.md", "---\ntype: [unclosed\n---\n# Bad\n");
    vault.refresh();
    const perNote = ["broken-link", "ambiguous-link", "bad-frontmatter", "duplicate-heading"];
    for (const rel of ["notes/Mixed.md", "notes/Bad.md"]) {
      const note = vault.get(rel)!;
      const full = runDoctor(vault).filter((f) => f.path === rel && perNote.includes(f.rule));
      const own = noteFindings(vault, note).filter((f) => perNote.includes(f.rule));
      expect(own).toEqual(full);
    }
    const mixed = noteFindings(vault, vault.get("notes/Mixed.md")!).map((f) => f.rule);
    expect(mixed).toEqual(expect.arrayContaining(["duplicate-name", "shared-repo"]));
    const doctorRules = runDoctor(vault).map((f) => f.rule);
    expect(doctorRules).toEqual(expect.arrayContaining(["duplicate-name", "shared-repo"]));
  });

  it("finds nothing in an archived note, as doctor does", () => {
    write("archive/notes/Old.md", "# Old\n\n[[Nowhere]]\n");
    vault.refresh();
    expect(noteFindings(vault, vault.get("archive/notes/Old.md")!)).toEqual([]);
  });
});

describe("CLI write warnings", () => {
  async function cli(args: string[]) {
    vi.resetModules();
    const { Command } = await import("commander");
    const parse = vi.spyOn(Command.prototype, "parseAsync").mockImplementation(async function (
      this: InstanceType<typeof Command>,
    ) {
      return this;
    });
    await import("../src/cli/index.js");
    const program = parse.mock.instances[0] as unknown as InstanceType<typeof Command>;
    parse.mockRestore();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await program.parseAsync(["node", "big-brain", "--vault", dir, ...args]);
    return { out: log.mock.calls.flat().join("\n"), err: err.mock.calls.flat().join("\n") };
  }

  it("prints what an append broke to stderr", async () => {
    write("projects/Factory.md", "# Factory\n\n## Log\n");
    const { out, err } = await cli(["append", "Factory", "-H", "Log", "--", "- a [[repos]] entry"]);
    expect(out).toContain("Appended to projects/Factory.md under 'Log'");
    expect(err).toContain("broken-link in projects/Factory.md: [[repos]] does not resolve");
  });

  it("prints nothing extra for a clean write", async () => {
    write("projects/Factory.md", "# Factory\n");
    const { err } = await cli(["append", "Factory", "see [[How this vault works]]"]);
    expect(err).toBe("");
  });
});

describe("write warning edge cases", () => {
  it("flags the note's own link that a removed alias breaks", async () => {
    write("projects/Fleet.md", "---\naliases: [Agents]\n---\n# Fleet\n\nSee [[Agents]].\n");
    const client = await connect();
    const { blocks } = await call(client, "update_frontmatter", {
      ref: "Fleet",
      updates: { aliases: null },
    });
    expect(blocks[1]).toContain("broken-link in projects/Fleet.md: [[Agents]] does not resolve");
  });

  it("matches links written with .md or ./ to a removed alias", async () => {
    write("projects/Fleet.md", "---\naliases: [Agents]\n---\n# Fleet\n");
    write("notes/Plan.md", "# Plan\n\n[[Agents.md]] and [[./Agents]]\n");
    const client = await connect();
    const { blocks } = await call(client, "update_frontmatter", {
      ref: "Fleet",
      updates: { aliases: null },
    });
    expect(blocks[1]).toContain("[[Agents.md]] does not resolve");
    expect(blocks[1]).toContain("[[./Agents]] does not resolve");
  });

  it("doesn't count an attachment embed as a link a removed alias broke", async () => {
    write("projects/Fleet.md", "---\naliases: [report.pdf]\n---\n# Fleet\n");
    write("notes/Plan.md", "# Plan\n\n![[report.pdf]]\n");
    const client = await connect();
    const { blocks } = await call(client, "update_frontmatter", {
      ref: "Fleet",
      updates: { aliases: null },
    });
    expect(blocks).toHaveLength(1);
  });

  it("flags a repeated heading only when the write repeats it more", async () => {
    write("notes/A.md", "# A\n\n## Log\n\n## Log\n\n## Log\n");
    const client = await connect();
    const fewer = await call(client, "replace_note_body", {
      ref: "A",
      body: "# A\n\nA new intro line.\n\n## Log\n\n## Log\n",
    });
    expect(fewer.blocks).toHaveLength(1);
    const shifted = await call(client, "edit_note", {
      ref: "A",
      old_text: "A new intro line.",
      new_text: "Two\n\nintro lines.",
    });
    expect(shifted.blocks).toHaveLength(1);
    const more = await call(client, "append_note", { ref: "A", text: "## Log\n\n- more" });
    expect(more.blocks[1]).toContain('Heading "Log" appears 3 times');
  });

  it("flags a new repeat under one parent even when another parent repeats more", async () => {
    write("notes/A.md", "# A\n\n## Old\n\n### Log\n\n### Log\n\n### Log\n\n## New\n\n### Log\n");
    const client = await connect();
    const { blocks } = await call(client, "append_note", {
      ref: "A",
      heading: "New",
      text: "### Log\n\n- more",
    });
    expect(blocks[1]).toContain('Heading "Log" appears 2 times');
  });

  it("tells repeats under same-named parents apart, and ignores a renamed parent", async () => {
    write(
      "notes/A.md",
      "# Old\n\n## Day 1\n\n### Work\n\n#### Log\n\n#### Log\n\n#### Log\n\n## Day 2\n\n### Work\n\n#### Log\n",
    );
    const client = await connect();
    const renamed = await call(client, "edit_note", {
      ref: "A",
      old_text: "# Old",
      new_text: "# New",
    });
    expect(renamed.blocks).toHaveLength(1);
    const more = await call(client, "append_note", { ref: "A", text: "#### Log\n\n- more" });
    expect(more.blocks).toHaveLength(2);
    expect(more.blocks[1]).toContain('Heading "Log" appears 2 times');
    expect(more.blocks[1]).not.toContain("appears 3 times");
  });

  it("judges each section's repeats on their own when edits pull both ways", async () => {
    const body = (old: number, now: number) =>
      `# A\n\n## Old\n\n${"### Log\n\n".repeat(old)}## New\n\n${"### Log\n\n".repeat(now)}`;
    write("notes/A.md", body(3, 1));
    const client = await connect();
    const evened = await call(client, "replace_note_body", { ref: "A", body: body(2, 2) });
    expect(evened.blocks).toHaveLength(2);
    expect(evened.blocks[1]).toContain('Heading "Log" appears 2 times');
    expect(evened.blocks[1]!.match(/duplicate-heading/g)).toHaveLength(1);
    const shifted = await call(client, "replace_note_body", { ref: "A", body: body(1, 3) });
    expect(shifted.blocks[1]).toContain('Heading "Log" appears 3 times');
    expect(shifted.blocks[1]!.match(/duplicate-heading/g)).toHaveLength(1);
  });

  it("doesn't re-report a repeat when an earlier same-named section is deleted", async () => {
    write("notes/A.md", "# A\n\n## Work\n\n### Log\n\n## Work\n\n### Log\n\n### Log\n\n### Log\n");
    const client = await connect();
    const { blocks } = await call(client, "replace_note_body", {
      ref: "A",
      body: "# A\n\n## Work\n\n### Log\n\n### Log\n\n### Log\n",
    });
    expect(blocks).toHaveLength(1);
  });

  it("doesn't re-report a repeat when one of two same-named sections is renamed", async () => {
    const body = (second: string) =>
      `# A\n\n## Work\n\n### Log\n\n### Log\n\n## ${second}\n\n### Log\n\n### Log\n`;
    write("notes/A.md", body("Work"));
    const client = await connect();
    const { blocks } = await call(client, "replace_note_body", { ref: "A", body: body("Done") });
    expect(blocks).toHaveLength(1);
  });

  it("names the section that grew when a write renames another", async () => {
    const swap = (a: string, b: string) =>
      `# A\n\n## ${a}\n\n${"### Log\n\n".repeat(3)}## ${b}\n\n${"### Log\n\n".repeat(2)}`;
    write("notes/A.md", swap("Work", "Done"));
    const client = await connect();
    const swapped = await call(client, "replace_note_body", {
      ref: "A",
      body: `# A\n\n## Done\n\n${"### Log\n\n".repeat(3)}## Work\n\n${"### Log\n\n".repeat(2)}`,
    });
    expect(swapped.blocks).toHaveLength(1);
    write("notes/B.md", "# B\n\n## D1\n\n### Log\n\n### Log\n\n### Log\n\n## D2\n\n### Log\n");
    const grown = await call(client, "replace_note_body", {
      ref: "B",
      body: "# Renamed\n\n## D1\n\n### Log\n\n### Log\n\n### Log\n\n## D2\n\n### Log\n\n### Log\n",
    });
    expect(grown.blocks[1]).toContain('Heading "Log" appears 2 times');
    expect(grown.blocks[1]).not.toContain("appears 3 times");
  });

  it("flags a link a removed alias leaves tied between two filenames", async () => {
    write("notes/A.md", "---\naliases: [Target]\n---\n# A\n\nSee [[Target]].\n");
    write("a/Target.md", "---\ntitle: One\n---\n# One\n");
    write("b/Target.md", "---\ntitle: Two\n---\n# Two\n");
    const client = await connect();
    const { blocks } = await call(client, "update_frontmatter", {
      ref: "notes/A.md",
      updates: { aliases: null },
    });
    expect(blocks[1]).toContain(
      "ambiguous-link in notes/A.md: [[Target]] matches the filename of 2",
    );
  });

  it("reports what an import's notes broke", async () => {
    const { writes } = await recordNoteWrites(() =>
      vault.addFiles(
        [
          { path: "notes/Imported.md", content: "# Imported\n\n[[Never written]]\n" },
          { path: "notes/picture.png", content: new Uint8Array([1, 2, 3]) },
        ],
        "import",
      ),
    );
    expect(writes.map((w) => w.after.path)).toEqual(["notes/Imported.md"]);
    expect(writeWarnings(writes).map((f) => f.message)).toEqual([
      "[[Never written]] does not resolve to any note",
    ]);
  });
});
