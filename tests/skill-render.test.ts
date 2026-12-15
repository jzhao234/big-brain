import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENTS,
  agentPaths,
  collectEntries,
  entryState,
  getAgent,
  installAgent,
  saveToProfile,
  treeHash,
} from "../src/core/agents.js";
import { parseFrontmatter } from "../src/core/frontmatter.js";
import { generatedUnedited, readMarker, readTree } from "../src/core/skill-marker.js";
import {
  applyRender,
  loadSkillSource,
  planRender,
  renderSkill,
  selectLines,
} from "../src/core/skill-render.js";

let root: string;
let vaultDir: string;
let userHome: string;

const sys = () => ({ userHome, env: { XDG_STATE_HOME: path.join(root, "state") } });

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** A source skill in the vault's agents/skills. */
function source(name: string, text: string, extra: Record<string, string> = {}): string {
  const dir = path.join(vaultDir, "agents", "skills", name);
  write(path.join(dir, "SKILL.md"), text);
  for (const [rel, body] of Object.entries(extra)) write(path.join(dir, rel), body);
  return dir;
}

function out(agent: string, name: string, rel = "SKILL.md"): string {
  return path.join(vaultDir, "agents", agent, "skills", name, rel);
}

function read(agent: string, name: string, rel = "SKILL.md"): string {
  return fs.readFileSync(out(agent, name, rel), "utf8");
}

function render(opts = {}) {
  return applyRender(planRender(vaultDir, "agents", opts), sys());
}

const TEST_SKILL = `---
name: test
description: >
  Add tests. Use when the user types {{/test}} or asks for tests.
claude:
  argument-hint: "[file]"
codex:
  openai:
    interface:
      display_name: "Test"
      short_description: "Write behavior-focused tests for a change"
      default_prompt: "Use {{/test}} to cover this change."
---

# test

{{agent}} runs this as {{/test}}; its id is {{agent.name}}.

<!-- only: codex -->
Codex-only line.
<!-- /only -->

Shared tail.
`;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bb-render-")));
  vaultDir = path.join(root, "vault");
  userHome = path.join(root, "home");
  fs.mkdirSync(userHome);
  for (const a of ["claude", "codex", "agy"]) {
    fs.mkdirSync(path.join(vaultDir, "agents", a), { recursive: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("renderSkill", () => {
  it("writes each agent's frontmatter, invocation and prose", () => {
    source("test", TEST_SKILL);
    render();

    const claude = parseFrontmatter(read("claude", "test"));
    expect(claude.data).toEqual({
      name: "test",
      description: "Add tests. Use when the user types /test or asks for tests.\n",
      "argument-hint": "[file]",
    });
    expect(claude.content).toContain("Claude runs this as /test; its id is claude.");
    expect(claude.content).not.toContain("Codex-only");
    expect(claude.content).toContain("\n\nShared tail.");
    expect(claude.content).not.toContain("\n\n\n");

    const agy = parseFrontmatter(read("agy", "test"));
    expect(Object.keys(agy.data)).toEqual(["name", "description"]);
    expect(agy.content).toContain("agy runs this as /test; its id is agy.");

    const codex = parseFrontmatter(read("codex", "test"));
    expect(codex.data.description).toContain("types $test");
    expect(codex.content).toContain("Codex runs this as $test");
    expect(codex.content).toContain("\nCodex-only line.\n\nShared tail.");
    expect(read("codex", "test", "agents/openai.yaml")).toBe(
      [
        "interface:",
        '  display_name: "Test"',
        '  short_description: "Write behavior-focused tests for a change"',
        '  default_prompt: "Use $test to cover this change."',
        "",
      ].join("\n"),
    );
    expect(fs.existsSync(out("claude", "test", "agents/openai.yaml"))).toBe(false);
  });

  it("maps invocation: explicit to each agent's own mechanism", () => {
    source(
      "duty",
      "---\nname: duty\ndescription: Run the patrol.\ninvocation: explicit\n---\n\nBody\n",
    );
    render();
    expect(parseFrontmatter(read("claude", "duty")).data["disable-model-invocation"]).toBe(true);
    expect(yaml.load(read("codex", "duty", "agents/openai.yaml"))).toEqual({
      policy: { allow_implicit_invocation: false },
    });
    const agy = parseFrontmatter(read("agy", "duty")).data;
    expect(Object.keys(agy)).toEqual(["name", "description"]);
    expect(agy.description).toBe(
      "Run the patrol. Use it only when the user types /duty; never start it on your own.",
    );
  });

  it("lets an agent override the shared description", () => {
    source(
      "x",
      "---\nname: x\ndescription: Shared.\ncodex:\n  description: For Codex, {{/x}}.\n---\n",
    );
    render();
    expect(parseFrontmatter(read("codex", "x")).data.description).toBe("For Codex, $x.");
    expect(parseFrontmatter(read("claude", "x")).data.description).toBe("Shared.");
  });

  it("renders for the listed agents only", () => {
    source("jun", "---\nname: jun\ndescription: Patrol.\nagents: [claude]\n---\n");
    render();
    expect(fs.existsSync(out("claude", "jun"))).toBe(true);
    expect(fs.existsSync(out("codex", "jun"))).toBe(false);
    expect(fs.existsSync(out("agy", "jun"))).toBe(false);
  });

  it("templates every Markdown file and copies other files byte for byte", () => {
    const bin = Buffer.from([0, 255, 123, 123, 47, 120, 125, 125]);
    const dir = source("x", "---\nname: x\ndescription: X.\n---\n", {
      "references/notes.md": "See {{/x}}.\n<!-- only: agy -->\nagy only\n<!-- /only -->\n",
      "scripts/run.sh": "echo '{{/x}}'\n",
    });
    fs.writeFileSync(path.join(dir, "data.bin"), bin);
    render();
    expect(read("codex", "x", "references/notes.md")).toBe("See $x.\n");
    expect(read("agy", "x", "references/notes.md")).toBe("See /x.\nagy only\n");
    expect(read("codex", "x", "scripts/run.sh")).toBe("echo '{{/x}}'\n");
    expect(fs.readFileSync(out("claude", "x", "data.bin")).equals(bin)).toBe(true);
  });

  it("leaves unknown braces alone", () => {
    // GitHub Actions syntax, spelled out so it is not read as a template literal.
    const line = `run: $${"{{ secrets.TOKEN }}"} and {{agnet}}`;
    source("x", `---\nname: x\ndescription: X.\n---\n\n${line}\n`);
    render();
    expect(read("claude", "x")).toContain(line);
  });

  it("refuses sources it cannot render faithfully", () => {
    const cases: [string, RegExp][] = [
      ["---\nname: y\ndescription: X.\n---\n", /name is y/],
      ["---\nname: x\n---\n", /description is missing/],
      ["---\nname: x\ndescription: X.\nagents: [claude, gemini]\n---\n", /unknown agent/],
      ["---\nname: x\ndescription: X.\nagents: [claude]\ncodex:\n  a: 1\n---\n", /not in agents/],
      ["---\nname: x\ndescription: X.\nlicense: MIT\n---\n", /Antigravity reads only/],
      ["---\nname: x\ndescription: X.\nagy:\n  argument-hint: a\n---\n", /Antigravity reads only/],
      ["---\nname: x\ndescription: X.\nclaude:\n  openai: {}\n---\n", /only Codex/],
      ["---\nname: x\ndescription: X.\ninvocation: sometimes\n---\n", /auto or explicit/],
      [
        "---\nname: x\ndescription: X.\ncodex:\n  openai:\n    interface:\n      short_description: Short\n---\n",
        /25 to 64/,
      ],
      [
        "---\nname: x\ndescription: X.\ncodex:\n  openai:\n    interface:\n      default_prompt: Do it\n---\n",
        /must mention \$x/,
      ],
      [
        "---\nname: x\ndescription: X.\ninvocation: explicit\nclaude:\n  disable-model-invocation: false\n---\n",
        /explicit/,
      ],
      ["---\nname: x\ndescription: X.\n---\n<!-- only: codex -->\nopen\n", /never closed/],
      ["---\nname: x\ndescription: X.\n---\n<!-- /only -->\n", /without an opening/],
      [
        "---\nname: x\ndescription: X.\n---\n<!-- only: bard -->\n<!-- /only -->\n",
        /unknown agent/,
      ],
      [
        "---\nname: x\ndescription: X.\n---\n<!-- only: agy -->\n<!-- only: codex -->\n<!-- /only -->\n",
        /inside another/,
      ],
    ];
    for (const [text, error] of cases) {
      fs.rmSync(path.join(vaultDir, "agents", "skills"), { recursive: true, force: true });
      source("x", text);
      expect(() => planRender(vaultDir, "agents"), text).toThrow(error);
    }
  });

  it("refuses an openai.yaml file in the source", () => {
    source("x", "---\nname: x\ndescription: X.\n---\n", { "agents/openai.yaml": "a: 1\n" });
    expect(() => planRender(vaultDir, "agents")).toThrow(/codex: openai:/);
  });

  it("treats only markers inside fenced code as text", () => {
    const text = [
      "```md",
      "<!-- only: codex -->",
      "<!-- /only -->",
      "```",
      "<!-- only: codex -->",
      "~~~",
      "```",
      "~~~",
      "<!-- /only -->",
      "end",
    ].join("\n");
    expect(selectLines(text, getAgent("claude"), AGENTS, "t")).toBe(
      ["```md", "<!-- only: codex -->", "<!-- /only -->", "```", "end"].join("\n"),
    );
    expect(selectLines(text, getAgent("codex"), AGENTS, "t")).toBe(
      ["```md", "<!-- only: codex -->", "<!-- /only -->", "```", "~~~", "```", "~~~", "end"].join(
        "\n",
      ),
    );
  });

  it("renders the same bytes every time", () => {
    const dir = source("test", TEST_SKILL);
    const s = loadSkillSource(dir, AGENTS);
    const a = renderSkill(s, getAgent("codex"), { marker: "agents/skills/test/SKILL.md" });
    const b = renderSkill(s, getAgent("codex"), { marker: "agents/skills/test/SKILL.md" });
    expect([...a.keys()]).toEqual([...b.keys()]);
    for (const [rel, file] of a) expect(file.bytes.equals(b.get(rel)?.bytes as Buffer)).toBe(true);
  });
});

describe("planRender and applyRender", () => {
  it("marks each copy with its source and a hash of what it wrote", () => {
    source("test", TEST_SKILL);
    render();
    const text = read("claude", "test");
    const end = text.indexOf("\n---\n") + 5;
    expect(text.slice(end).split("\n")[0]).toMatch(
      /^<!-- Generated by big-brain from agents\/skills\/test\/SKILL\.md: edit that file, then run `big-brain agents render`\. render:[0-9a-f]{12} -->$/,
    );
    expect(readMarker(path.dirname(out("claude", "test")))?.source).toBe(
      "agents/skills/test/SKILL.md",
    );
    expect(generatedUnedited(readTree(path.dirname(out("codex", "test"))))).toBe(true);
    expect(planRender(vaultDir, "agents").items.map((i) => i.state)).toEqual([
      "current",
      "current",
      "current",
    ]);
  });

  it("updates a copy left as rendered when its source changes", () => {
    source("test", TEST_SKILL);
    render();
    source("test", TEST_SKILL.replace("Shared tail.", "New tail."));
    const plan = planRender(vaultDir, "agents");
    expect(plan.items.map((i) => [i.agent, i.state, i.action])).toEqual([
      ["claude", "stale", "update"],
      ["codex", "stale", "update"],
      ["agy", "stale", "update"],
    ]);
    applyRender(plan, sys());
    expect(read("agy", "test")).toContain("New tail.");
    expect(planRender(vaultDir, "agents").items.every((i) => i.state === "current")).toBe(true);
  });

  it("never overwrites a copy edited by hand without --replace, and backs it up", () => {
    source("test", TEST_SKILL);
    render();
    fs.appendFileSync(out("claude", "test"), "A lesson learned.\n");
    source("test", TEST_SKILL.replace("Shared tail.", "New tail."));
    const plan = planRender(vaultDir, "agents");
    expect(plan.items.find((i) => i.agent === "claude")).toMatchObject({
      state: "edited",
      action: "conflict",
    });
    applyRender(plan, sys());
    expect(read("claude", "test")).toContain("A lesson learned.");
    expect(read("codex", "test")).toContain("New tail.");

    const result = render({ replace: true });
    expect(read("claude", "test")).not.toContain("A lesson learned.");
    const saved = path.join(result.backupDir as string, "claude", "test", "SKILL.md");
    expect(fs.readFileSync(saved, "utf8")).toContain("A lesson learned.");
  });

  it("counts an added file as a hand edit", () => {
    source("test", TEST_SKILL);
    render();
    write(out("codex", "test", "notes.md"), "extra\n");
    expect(planRender(vaultDir, "agents").items.find((i) => i.agent === "codex")?.state).toBe(
      "edited",
    );
  });

  it("refuses a hand-written folder in the way unless --replace", () => {
    write(out("agy", "test"), "---\nname: test\ndescription: Old.\n---\nmine\n");
    source("test", TEST_SKILL);
    const plan = planRender(vaultDir, "agents");
    expect(plan.items.find((i) => i.agent === "agy")).toMatchObject({
      state: "hand-written",
      action: "conflict",
    });
    applyRender(plan, sys());
    expect(read("agy", "test")).toContain("mine");
    const result = render({ replace: true });
    expect(read("agy", "test")).toContain("agy runs this");
    expect(fs.existsSync(path.join(result.backupDir as string, "agy", "test", "SKILL.md"))).toBe(
      true,
    );
  });

  it("leaves hand-written skills without a source alone", () => {
    write(out("claude", "duty"), "---\nname: duty\ndescription: Mine.\n---\n");
    source("test", TEST_SKILL);
    const plan = planRender(vaultDir, "agents", { prune: true, replace: true });
    expect(plan.items.some((i) => i.skill === "duty")).toBe(false);
  });

  it("removes orphans only with --prune, and edited ones only with --replace too", () => {
    const plain = "---\nname: test\ndescription: T.\n---\n\nBody\n";
    source("test", plain);
    render();
    source("test", plain.replace("---\n\nBody", "agents: [claude, agy]\n---\n\nBody"));
    let plan = planRender(vaultDir, "agents");
    expect(plan.items.find((i) => i.agent === "codex")).toMatchObject({
      state: "orphan",
      action: "keep",
    });
    fs.appendFileSync(out("codex", "test"), "edit\n");
    plan = planRender(vaultDir, "agents", { prune: true });
    expect(plan.items.find((i) => i.agent === "codex")).toMatchObject({
      state: "orphan-edited",
      action: "conflict",
    });
    applyRender(plan, sys());
    expect(fs.existsSync(out("codex", "test"))).toBe(true);

    const result = render({ prune: true, replace: true });
    expect(fs.existsSync(out("codex", "test"))).toBe(false);
    expect(fs.existsSync(path.join(result.backupDir as string, "codex", "test", "SKILL.md"))).toBe(
      true,
    );

    fs.rmSync(path.join(vaultDir, "agents", "skills", "test"), { recursive: true });
    render({ prune: true });
    expect(fs.existsSync(out("claude", "test"))).toBe(false);
  });

  it("keeps the folder agents link to, so installed links stay valid", () => {
    source("test", TEST_SKILL);
    render();
    const p = agentPaths(vaultDir, "agents", getAgent("claude"), sys());
    installAgent(p);
    const link = path.join(p.home, "skills", "test");
    expect(fs.readlinkSync(link)).toBe(path.dirname(out("claude", "test")));
    source("test", TEST_SKILL.replace("Shared tail.", "New tail."));
    render();
    expect(fs.readFileSync(path.join(link, "SKILL.md"), "utf8")).toContain("New tail.");
  });

  it("leaves no temporary folders behind", () => {
    source("test", TEST_SKILL);
    render();
    source("test", TEST_SKILL.replace("Shared tail.", "New tail."));
    render();
    expect(fs.readdirSync(path.join(vaultDir, "agents")).sort()).toEqual([
      "agy",
      "claude",
      "codex",
      "skills",
    ]);
  });
});

describe("review fixes", () => {
  it("leaves a copy edited after the plan was made as it is", () => {
    source("test", TEST_SKILL);
    render();
    source("test", TEST_SKILL.replace("Shared tail.", "New tail."));
    const plan = planRender(vaultDir, "agents");
    fs.appendFileSync(out("claude", "test"), "Concurrent edit.\n");
    const result = applyRender(plan, sys());
    expect(read("claude", "test")).toContain("Concurrent edit.");
    expect(read("claude", "test")).not.toContain("New tail.");
    expect(result.changed.map((i) => i.rel)).toEqual(["claude/skills/test"]);
    expect(read("codex", "test")).toContain("New tail.");
  });

  it("never writes over a folder created after the plan was made", () => {
    source("test", TEST_SKILL);
    const plan = planRender(vaultDir, "agents");
    write(out("agy", "test"), "mine\n");
    const result = applyRender(plan, sys());
    expect(read("agy", "test")).toBe("mine\n");
    expect(result.changed.map((i) => i.rel)).toEqual(["agy/skills/test"]);
  });

  it("keeps an orphan edited after the plan was made", () => {
    source("x", "---\nname: x\ndescription: X.\n---\n");
    render();
    fs.rmSync(path.join(vaultDir, "agents", "skills", "x"), { recursive: true });
    const plan = planRender(vaultDir, "agents", { prune: true });
    fs.appendFileSync(out("codex", "x"), "late edit\n");
    applyRender(plan, sys());
    expect(read("codex", "x")).toContain("late edit");
    expect(fs.existsSync(out("claude", "x"))).toBe(false);
  });

  it("puts the old copy back when the swap fails", () => {
    source("test", TEST_SKILL);
    render();
    source("test", TEST_SKILL.replace("Shared tail.", "New tail."));
    const plan = planRender(vaultDir, "agents");
    const rename = fs.renameSync;
    let failed = false;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (!failed && String(from).endsWith(`${path.sep}new`)) {
        failed = true;
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }
      return rename(from, to);
    });
    expect(() => applyRender(plan, sys())).toThrow(/disk full/);
    expect(read("claude", "test")).toContain("Shared tail.");
  });

  it("refuses symlinked folders, so --prune can't reach another vault", () => {
    const other = path.join(root, "other-skills");
    fs.mkdirSync(other);
    fs.symlinkSync(other, path.join(vaultDir, "agents", "claude", "skills"));
    source("test", TEST_SKILL);
    expect(() => planRender(vaultDir, "agents", { prune: true })).toThrow(/is a symlink/);
  });

  it("keeps executable bits and notices when they change", () => {
    const dir = source("x", "---\nname: x\ndescription: X.\n---\n", { "scripts/run.sh": "echo\n" });
    fs.chmodSync(path.join(dir, "scripts", "run.sh"), 0o755);
    render();
    expect(fs.statSync(out("codex", "x", "scripts/run.sh")).mode & 0o111).not.toBe(0);
    fs.chmodSync(path.join(dir, "scripts", "run.sh"), 0o644);
    const plan = planRender(vaultDir, "agents");
    expect(plan.items.map((i) => i.state)).toEqual(["stale", "stale", "stale"]);
    applyRender(plan, sys());
    expect(fs.statSync(out("codex", "x", "scripts/run.sh")).mode & 0o111).toBe(0);
  });

  it("counts code inside list items as code", () => {
    const text = [
      "- step:",
      "  ```md",
      "  <!-- only: codex -->",
      "  ```",
      "1. ```",
      "   <!-- /only -->",
      "   ```",
      "    ~~~",
      "    <!-- only: agy -->",
      "    ~~~",
      "<!-- only: codex -->",
      "codex",
      "<!-- /only -->",
      "end",
    ].join("\n");
    const claude = selectLines(text, getAgent("claude"), AGENTS, "t");
    expect(claude).toContain("  <!-- only: codex -->");
    expect(claude).toContain("    <!-- only: agy -->");
    expect(claude).not.toContain("\ncodex\n");
    expect(claude.endsWith("end")).toBe(true);
    expect(
      selectLines(
        "```js `x`\n<!-- only: codex -->\nc\n<!-- /only -->\n",
        getAgent("claude"),
        AGENTS,
        "t",
      ),
    ).toBe("```js `x`\n");
  });

  it("classifies an orphan with a symlink inside instead of failing every render", () => {
    source("x", "---\nname: x\ndescription: X.\n---\n");
    render();
    fs.symlinkSync("/etc/hostname", out("codex", "x", "link"));
    fs.rmSync(path.join(vaultDir, "agents", "skills", "x"), { recursive: true });
    const plan = planRender(vaultDir, "agents", { prune: true });
    expect(plan.items.find((i) => i.agent === "codex")).toMatchObject({
      state: "orphan-edited",
      action: "conflict",
    });
    const result = render({ prune: true, replace: true });
    expect(fs.existsSync(out("codex", "x"))).toBe(false);
    expect(
      fs.lstatSync(path.join(result.backupDir as string, "codex", "x", "link")).isSymbolicLink(),
    ).toBe(true);
  });

  it("treats bytes that aren't valid UTF-8 as a hand edit", () => {
    source("x", "---\nname: x\ndescription: X.\n---\n\nMark � here.\n");
    render();
    const file = out("claude", "x");
    const bytes = fs.readFileSync(file);
    const at = bytes.indexOf(Buffer.from("�", "utf8"));
    fs.writeFileSync(
      file,
      Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at + 3)]),
    );
    expect(planRender(vaultDir, "agents").items.find((i) => i.agent === "claude")?.state).toBe(
      "edited",
    );
  });
});

describe("review fixes, round 2", () => {
  it("keeps a hand-edited copy in place when its backup can't be written", () => {
    source("test", TEST_SKILL);
    render();
    fs.appendFileSync(out("claude", "test"), "A lesson learned.\n");
    fs.writeFileSync(path.join(root, "state"), "a file where the state folder should be");
    const plan = planRender(vaultDir, "agents", { replace: true });
    expect(() => applyRender(plan, sys())).toThrow();
    expect(read("claude", "test")).toContain("A lesson learned.");
    expect(fs.readdirSync(path.join(vaultDir, "agents", "claude", "skills"))).toEqual(["test"]);
  });

  it("refuses an agents folder reached through a symlinked parent", () => {
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(path.join(elsewhere, "agents", "claude", "skills"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(vaultDir, "config"));
    expect(() => planRender(vaultDir, "config/agents", { prune: true })).toThrow(/is a symlink/);
  });

  it("closes a fence only at its own blockquote depth", () => {
    const text = [
      "~~~",
      "> ~~~",
      "<!-- only: codex -->",
      "~~~",
      "<!-- only: codex -->",
      "codex",
      "<!-- /only -->",
      "end",
    ].join("\n");
    expect(selectLines(text, getAgent("claude"), AGENTS, "t")).toBe(
      ["~~~", "> ~~~", "<!-- only: codex -->", "~~~", "end"].join("\n"),
    );
  });

  it("stages copies in hidden folders that install never reads as skills", () => {
    source("test", TEST_SKILL);
    render();
    fs.mkdirSync(path.join(vaultDir, "agents", "claude", "skills", ".render-abc"));
    const p = agentPaths(vaultDir, "agents", getAgent("claude"), sys());
    expect(() => installAgent(p, { dryRun: true })).not.toThrow();
    expect(planRender(vaultDir, "agents", { prune: true }).items).toHaveLength(3);
  });
});

describe("agents save", () => {
  it("refuses to save over a skill the vault renders", () => {
    source("test", TEST_SKILL);
    render();
    const p = agentPaths(vaultDir, "agents", getAgent("claude"), sys());
    write(path.join(p.home, "skills", "test", "SKILL.md"), "---\nname: test\n---\nlocal\n");
    expect(() => saveToProfile(p, vaultDir, ["skills/test"], [], { force: true })).toThrow(
      /renders this skill from agents\/skills\/test/,
    );
  });
});

describe("byproducts: Python's __pycache__ and Finder's .DS_Store", () => {
  const LOCK_SKILL = "---\nname: lock\ndescription: Hold a lock.\n---\n\n# lock\n";
  const pyc = (dir: string) => path.join(dir, "scripts", "__pycache__", "lock.cpython-312.pyc");

  it("leaves them out of every rendered copy", () => {
    const dir = source("lock", LOCK_SKILL, { "scripts/lock.py": "print('hi')\n" });
    write(pyc(dir), "bytecode");
    write(path.join(dir, ".DS_Store"), "finder");
    render();
    for (const agent of ["claude", "codex", "agy"]) {
      expect(fs.existsSync(out(agent, "lock", "scripts/lock.py"))).toBe(true);
      expect(fs.existsSync(out(agent, "lock", "scripts/__pycache__"))).toBe(false);
      expect(fs.existsSync(out(agent, "lock", ".DS_Store"))).toBe(false);
    }
  });

  it("keeps copies current when a script's bytecode appears in the source or a copy", () => {
    const dir = source("lock", LOCK_SKILL, { "scripts/lock.py": "print('hi')\n" });
    render();
    // The vault's tests import the source's script; an agent runs its copy through the link.
    write(pyc(dir), "bytecode");
    write(pyc(path.dirname(out("claude", "lock"))), "bytecode");
    expect(planRender(vaultDir, "agents").items.map((i) => [i.agent, i.state])).toEqual([
      ["claude", "current"],
      ["codex", "current"],
      ["agy", "current"],
    ]);
  });

  it("are not linked as agent files", () => {
    const p = agentPaths(vaultDir, "agents", getAgent("claude"), sys());
    write(path.join(p.profile, "files", "bin", "tool.py"), "print('hi')\n");
    write(path.join(p.profile, "files", "bin", "__pycache__", "tool.cpython-312.pyc"), "bytecode");
    const files = collectEntries(p).filter((e) => e.kind === "file");
    expect(files.map((e) => e.rel)).toEqual(["bin/tool.py"]);
  });

  it("stay behind when a skill folder is saved into the vault", () => {
    const p = agentPaths(vaultDir, "agents", getAgent("claude"), sys());
    const home = path.join(p.home, "skills", "lock");
    write(path.join(home, "SKILL.md"), LOCK_SKILL);
    write(path.join(home, "scripts", "lock.py"), "print('hi')\n");
    write(pyc(home), "bytecode");
    write(path.join(home, ".DS_Store"), "finder");
    saveToProfile(p, vaultDir, ["skills/lock"], [], { force: true });
    const saved = path.join(p.profile, "skills", "lock");
    expect(fs.existsSync(path.join(saved, "scripts", "lock.py"))).toBe(true);
    expect(fs.existsSync(path.join(saved, "scripts", "__pycache__"))).toBe(false);
    expect(fs.existsSync(path.join(saved, ".DS_Store"))).toBe(false);
  });

  it("don't change the hash that recognizes a bundled skill big-brain copied", () => {
    const dir = path.join(root, "copy");
    write(path.join(dir, "SKILL.md"), LOCK_SKILL);
    write(path.join(dir, "scripts", "lock.py"), "print('hi')\n");
    const before = treeHash(dir);
    write(pyc(dir), "bytecode");
    write(path.join(dir, ".DS_Store"), "finder");
    expect(treeHash(dir)).toBe(before);
  });

  it("leave an installed bundled skill in place rather than replacing it", () => {
    const p = agentPaths(vaultDir, "agents", getAgent("claude"), sys());
    installAgent(p, {});
    const brain = collectEntries(p).find((e) => e.rel === "skills/brain");
    expect(brain?.kind).toBe("bundled-skill");
    write(path.join(p.home, "skills", "brain", "__pycache__", "x.cpython-312.pyc"), "bytecode");
    write(path.join(p.home, "skills", "brain", ".DS_Store"), "finder");
    expect(entryState(p, brain as NonNullable<typeof brain>)).toBe("copied");
  });

  it("still can't hide a symlink out of the vault", () => {
    const dir = source("lock", LOCK_SKILL, { "scripts/lock.py": "print('hi')\n" });
    fs.mkdirSync(path.join(dir, "scripts", "__pycache__"), { recursive: true });
    fs.symlinkSync(root, path.join(dir, "scripts", "__pycache__", "escape"));
    expect(() => readTree(dir)).toThrow(/is a symlink/);
    const p = agentPaths(vaultDir, "agents", getAgent("claude"), sys());
    const copy = path.join(p.profile, "skills", "tool");
    write(path.join(copy, "SKILL.md"), LOCK_SKILL);
    fs.mkdirSync(path.join(copy, "__pycache__"));
    fs.symlinkSync(root, path.join(copy, "__pycache__", "escape"));
    expect(() => collectEntries(p)).toThrow(/Symlinks are not allowed in an agent profile/);
  });

  it("at the top of a skills folder are not skills", () => {
    source("lock", LOCK_SKILL);
    write(path.join(vaultDir, "agents", "skills", "__pycache__", "helper.cpython-312.pyc"), "x");
    write(path.join(vaultDir, "agents", "claude", "skills", "__pycache__", "helper.pyc"), "x");
    expect(() => render()).not.toThrow();
    const p = agentPaths(vaultDir, "agents", getAgent("claude"), sys());
    expect(collectEntries(p).some((e) => e.rel.includes("__pycache__"))).toBe(false);
  });

  it("can't be saved by naming them", () => {
    const p = agentPaths(vaultDir, "agents", getAgent("claude"), sys());
    write(path.join(p.home, ".DS_Store"), "finder");
    write(path.join(p.home, "bin", "__pycache__", "tool.cpython-312.pyc"), "bytecode");
    for (const rel of [".DS_Store", "bin/__pycache__/tool.cpython-312.pyc"]) {
      expect(() => saveToProfile(p, vaultDir, [rel], [], { force: true })).toThrow(
        /made by a tool/,
      );
    }
  });
});
