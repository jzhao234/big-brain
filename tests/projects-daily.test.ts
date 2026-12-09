import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDailyNote } from "../src/core/daily.js";
import { createProject, listProjects, setProjectStatus } from "../src/core/projects.js";
import { initVault } from "../src/core/scaffold.js";
import { safeFilename } from "../src/core/util.js";
import { Vault } from "../src/core/vault.js";

let dir: string;
let vault: Vault;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-project-daily-test-"));
  initVault(dir, { name: "Project and Daily Test" });
  vault = new Vault(dir);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("projects", () => {
  it("inserts template values literally, including dollar replacement tokens", () => {
    fs.writeFileSync(
      path.join(dir, "templates", "project.md"),
      "## Goal\n\n{{goal}}\n\n## Title\n\n{{title}}\n",
    );
    const goal = "Keep $& and $` and $' and $$ literally.";
    const title = "Project $& stays literal";

    const project = createProject(vault, { title, goal });

    expect(project.body).toContain(goal);
    expect(project.body).toContain(title);
  });

  it("does not count cancelled tasks as done and clears completion when reopened", () => {
    const project = createProject(vault, { title: "Lifecycle" });
    vault.appendToNote(
      project.path,
      "- [ ] open task\n- [x] finished task ✅ 2026-01-01\n- [-] cancelled task",
      "Tasks",
    );

    const summary = listProjects(vault)[0]!;
    expect(summary.openTasks).toBe(1);
    expect(summary.doneTasks).toBe(1);

    setProjectStatus(vault, project.path, "done");
    expect(vault.get(project.path)?.frontmatter.completed).toBeDefined();
    const reopened = setProjectStatus(vault, project.path, "active");
    expect(reopened.frontmatter.completed).toBeUndefined();
  });
});

describe("daily notes", () => {
  it("returns the note created by another stale vault instance", () => {
    const firstVault = new Vault(dir);
    const secondVault = new Vault(dir);

    const first = getDailyNote(firstVault, "2026-10-01");
    const second = getDailyNote(secondVault, "2026-10-01");

    expect(second.path).toBe(first.path);
    expect(second.raw).toBe(first.raw);
  });
});

describe("daily note lookup", () => {
  it("creates the configured daily note instead of writing into a same-named note elsewhere", () => {
    const configFile = path.join(dir, "brain.config.json");
    const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
    fs.writeFileSync(
      configFile,
      JSON.stringify({ ...config, folders: { ...config.folders, daily: "." } }),
    );
    const other = path.join(dir, "notes", "2026-12-09.md");
    fs.writeFileSync(other, "# Meeting on 2026-12-09\n");
    const rootDaily = new Vault(dir);
    expect(getDailyNote(rootDaily, "2026-12-09").path).toBe("2026-12-09.md");
    expect(fs.readFileSync(other, "utf8")).toBe("# Meeting on 2026-12-09\n");
  });
});

describe("safe filenames", () => {
  it("does not truncate inside a surrogate pair", () => {
    const title = `${"a".repeat(119)}😀tail`;

    expect(safeFilename(title)).toBe("a".repeat(119));
  });
});

describe("templates with their own frontmatter", () => {
  const tpl = "---\ntags: [from-template]\ncustom: kept\ntype: wrong\n---\n## Log\n{{date}}\n";

  it("merges a daily template's frontmatter instead of nesting a second block", () => {
    fs.writeFileSync(path.join(dir, "templates", "daily.md"), tpl);
    const note = getDailyNote(vault, "2026-10-10");
    expect(note.frontmatter).toMatchObject({ type: "daily", custom: "kept" });
    expect(note.tags).toEqual(["from-template"]);
    expect(note.body).toBe("\n## Log\n2026-10-10\n");
    expect(note.raw.match(/^---$/gm)).toHaveLength(2);
  });

  it("merges a project template's frontmatter and tags with the project's own", () => {
    fs.writeFileSync(path.join(dir, "templates", "project.md"), tpl);
    const note = createProject(vault, { title: "Templated", tags: ["mine"], status: "paused" });
    expect(note.frontmatter).toMatchObject({ type: "project", status: "paused", custom: "kept" });
    expect(note.tags).toEqual(["from-template", "mine"]);
    expect(note.raw.match(/^---$/gm)).toHaveLength(2);
  });

  it("keeps the project's own title and rejects an impossible template due date", () => {
    fs.writeFileSync(
      path.join(dir, "templates", "project.md"),
      "---\ntitle: Default Project\n---\n## Goal\n",
    );
    expect(createProject(vault, { title: "Launch Rocket" }).title).toBe("Launch Rocket");
    fs.writeFileSync(path.join(dir, "templates", "project.md"), "---\ndue: 2026-02-30\n---\n");
    expect(() => createProject(vault, { title: "Bad Due" })).toThrow(/templates\/project.md/);
    expect(createProject(vault, { title: "Own Due", due: "2026-03-01" }).frontmatter.due).toBe(
      "2026-03-01",
    );
    fs.writeFileSync(path.join(dir, "templates", "project.md"), "---\ndue:\n---\n");
    expect(createProject(vault, { title: "Undated" }).path).toBe("projects/Undated.md");
  });

  it("keeps template metadata when the title has quotes, a colon or a #", () => {
    fs.writeFileSync(
      path.join(dir, "templates", "project.md"),
      '---\naliases: ["{{title}}"]\nsummary: {{title}}\nlabel: "Project {{title}} ({{date}})"\ntags: [from-template]\n---\n# {{title}}\n',
    );
    const title = 'Alice "Beta": C# notes';
    const note = createProject(vault, { title });
    expect(note.frontmatter.aliases).toEqual([title]);
    expect(note.frontmatter.summary).toBe(title);
    expect(String(note.frontmatter.label)).toMatch(
      /^Project Alice "Beta": C# notes \(\d{4}-\d{2}-\d{2}\)$/,
    );
    expect(note.tags).toEqual(["from-template"]);
    expect(note.body).toContain(`# ${title}`);
  });

  it("accepts a template whose YAML anchors refer to themselves", () => {
    fs.writeFileSync(
      path.join(dir, "templates", "daily.md"),
      "---\ncustom: &x [*x]\nshared: &s {a: 1}\nagain: *s\n---\n## Log\n",
    );
    const note = getDailyNote(vault, "2026-10-12");
    expect(note.path).toBe("daily/2026-10-12.md");
    expect(note.frontmatter.shared).toEqual({ a: 1 });
    expect(note.frontmatter.again).toEqual({ a: 1 });
  });

  it("uses a template with unparseable frontmatter whole, as before", () => {
    fs.writeFileSync(path.join(dir, "templates", "daily.md"), "---\nbad: [\n---\n## Log\n");
    const note = getDailyNote(vault, "2026-10-11");
    expect(note.raw).toContain("bad: [");
  });
});

describe("createProject folder", () => {
  it("creates the project in an explicit folder, refusing escapes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-project-folder-"));
    try {
      initVault(dir, { name: "P" });
      const vault = new Vault(dir);
      const note = createProject(vault, {
        title: "Garden",
        area: "personal",
        folder: "life/projects",
      });
      expect(note.path).toBe("life/projects/Garden.md");
      expect(note.type).toBe("project");
      expect(note.frontmatter.status).toBe("active");
      expect(createProject(vault, { title: "Default" }).path).toBe("projects/Default.md");
      expect(() => createProject(vault, { title: "Out", folder: "../x" })).toThrow(
        "inside the vault",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
