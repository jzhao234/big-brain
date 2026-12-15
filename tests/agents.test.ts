import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentPaths,
  agentPaths,
  agentStatus,
  collectEntries,
  editToml,
  getAgent,
  installAgent,
  planSettings,
  readState,
  saveToProfile,
  treeHash,
} from "../src/core/agents.js";
import { initVault } from "../src/core/scaffold.js";
import { Vault } from "../src/core/vault.js";

let root: string;
let userHome: string;
let vaultDir: string;

function paths(agent: "claude" | "codex" | "agy", env: Record<string, string> = {}): AgentPaths {
  return agentPaths(vaultDir, "agents", getAgent(agent), {
    userHome,
    env: { XDG_STATE_HOME: path.join(root, "state"), ...env },
  });
}

function write(file: string, text: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mode !== undefined) fs.chmodSync(file, mode);
}

function profile(agent: string, rel: string, text: string, mode?: number): string {
  const file = path.join(vaultDir, "agents", agent, rel);
  write(file, text, mode);
  return file;
}

function home(agent: "claude" | "codex" | "agy"): string {
  return paths(agent).home;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bb-agents-")));
  userHome = path.join(root, "home");
  vaultDir = path.join(root, "vault");
  fs.mkdirSync(userHome);
  initVault(vaultDir, { name: "Test Brain" });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("collectEntries", () => {
  it("maps instructions, whole skill folders, single files, and bundled skills", () => {
    profile("claude", "instructions.md", "# rules");
    profile("claude", "skills/learn/SKILL.md", "---\nname: learn\n---");
    profile("claude", "files/hooks/check.sh", "#!/bin/sh");
    profile("claude", "skills/brain/SKILL.md", "---\nname: brain\n---"); // overrides the bundled one
    const entries = collectEntries(paths("claude"));
    const byRel = Object.fromEntries(entries.map((e) => [e.rel, e.kind]));
    expect(byRel).toMatchObject({
      "CLAUDE.md": "instructions",
      "skills/learn": "skill",
      "hooks/check.sh": "file",
      "skills/brain": "skill",
      "skills/capture": "bundled-skill",
      "skills/weekly": "bundled-skill",
    });
  });

  it("refuses settings, credentials, secrets, and misplaced files", () => {
    for (const [rel, msg] of [
      ["files/settings.json", /settings or credentials/],
      ["files/.credentials.json", /settings or credentials/],
      ["files/hooks/.env", /secret/],
      ["files/projects/x.jsonl", /secret, history/],
      ["files/CLAUDE.md", /instructions\.md/],
      ["files/skills/x/SKILL.md", /skills\//],
    ] as const) {
      fs.rmSync(path.join(vaultDir, "agents"), { recursive: true, force: true });
      profile("claude", rel, "x");
      expect(() => collectEntries(paths("claude")), rel).toThrow(msg);
    }
  });

  it("refuses symlinks in a profile and skills without SKILL.md", () => {
    profile("claude", "files/a.sh", "x");
    fs.symlinkSync("/etc/passwd", path.join(vaultDir, "agents/claude/files/escape"));
    expect(() => collectEntries(paths("claude"))).toThrow(/Symlinks are not allowed/);
    fs.rmSync(path.join(vaultDir, "agents"), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, "agents/claude/skills/empty"), { recursive: true });
    expect(() => collectEntries(paths("claude"))).toThrow(/no SKILL\.md/);
  });
});

describe("installAgent: links", () => {
  it("links the profile, leaves unmanaged siblings alone, and is idempotent", () => {
    profile("claude", "instructions.md", "# rules");
    profile("claude", "skills/learn/SKILL.md", "---\nname: learn\n---");
    const script = profile("claude", "files/statusline.sh", "#!/bin/sh\necho hi\n", 0o755);
    write(path.join(home("claude"), "history.jsonl"), "keep me");
    write(path.join(home("claude"), "skills/omarchy/SKILL.md"), "someone else's");

    const first = installAgent(paths("claude"));
    expect(first.links.filter((l) => l.action === "link").map((l) => l.entry.rel)).toEqual([
      "CLAUDE.md",
      "skills/learn",
      "statusline.sh",
    ]);
    expect(fs.readlinkSync(path.join(home("claude"), "statusline.sh"))).toBe(script);
    expect(fs.statSync(path.join(home("claude"), "statusline.sh")).mode & 0o111).not.toBe(0);
    expect(fs.readFileSync(path.join(home("claude"), "history.jsonl"), "utf8")).toBe("keep me");
    expect(fs.existsSync(path.join(home("claude"), "skills/omarchy/SKILL.md"))).toBe(true);

    const second = installAgent(paths("claude"));
    expect(second.links.every((l) => l.action === "none" || l.action === "keep")).toBe(true);
    expect(second.backupDir).toBeNull();
  });

  it("reports an unmanaged file in the way and only replaces it when asked, backing it up outside the agent home", () => {
    profile("claude", "skills/learn/SKILL.md", "vault version");
    write(path.join(home("claude"), "skills/learn/SKILL.md"), "local version");

    const blocked = installAgent(paths("claude"));
    expect(blocked.links.find((l) => l.entry.rel === "skills/learn")?.action).toBe("conflict");
    expect(fs.lstatSync(path.join(home("claude"), "skills/learn")).isSymbolicLink()).toBe(false);

    const replaced = installAgent(paths("claude"), { replace: true });
    expect(replaced.backupDir).not.toBeNull();
    const backup = replaced.backupDir as string;
    expect(backup.startsWith(path.join(root, "state", "big-brain", "backups", "claude"))).toBe(
      true,
    );
    expect(fs.readFileSync(path.join(backup, "files/skills/learn/SKILL.md"), "utf8")).toBe(
      "local version",
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(backup, "manifest.json"), "utf8")).restore,
    ).toHaveLength(1);
    // Nothing backup-like is left where the agent discovers skills.
    expect(fs.readdirSync(path.join(home("claude"), "skills"))).toEqual(
      expect.not.arrayContaining([expect.stringMatching(/bak/)]),
    );
    expect(fs.readFileSync(path.join(home("claude"), "skills/learn/SKILL.md"), "utf8")).toBe(
      "vault version",
    );
  });

  it("dry-run plans without creating anything", () => {
    profile("claude", "files/statusline.sh", "x");
    profile("claude", "settings.json", JSON.stringify({ statusLine: { type: "command" } }));
    const report = installAgent(paths("claude"), { dryRun: true });
    expect(report.links.some((l) => l.action === "link")).toBe(true);
    expect(report.settingsChanged).toBe(true);
    expect(fs.existsSync(home("claude"))).toBe(false);
    expect(fs.existsSync(paths("claude").stateFile)).toBe(false);
  });

  it("copies bundled skills once and keeps a locally edited copy", () => {
    installAgent(paths("codex"));
    const skill = path.join(home("codex"), "skills/brain/SKILL.md");
    expect(fs.lstatSync(path.dirname(skill)).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(home("codex"), "skills/brain/agents/openai.yaml"))).toBe(true);
    fs.writeFileSync(skill, "my edit");
    const again = installAgent(paths("codex"));
    expect(again.links.find((l) => l.entry.rel === "skills/brain")?.state).toBe("copy-differs");
    expect(fs.readFileSync(skill, "utf8")).toBe("my edit");
  });

  it("updates an unedited bundled copy from an older version", () => {
    installAgent(paths("codex"));
    const copy = path.join(home("codex"), "skills/brain");
    const skill = path.join(copy, "SKILL.md");
    const packaged = fs.readFileSync(skill, "utf8");
    expect(readState(paths("codex")).bundled["skills/brain"]).toBe(treeHash(copy));

    // Stand in for a copy an older big-brain made: change it and record it as big-brain's.
    fs.writeFileSync(skill, "older bundled text");
    const brainPlan = () =>
      installAgent(paths("codex"), { dryRun: true }).links.find(
        (l) => l.entry.rel === "skills/brain",
      );
    expect(brainPlan()).toMatchObject({ state: "copy-differs", action: "keep" });
    const state = readState(paths("codex"));
    state.bundled["skills/brain"] = treeHash(copy);
    fs.writeFileSync(paths("codex").stateFile, JSON.stringify(state));
    expect(brainPlan()).toMatchObject({ state: "outdated", action: "update" });

    const report = installAgent(paths("codex"));

    expect(fs.readFileSync(skill, "utf8")).toBe(packaged);
    expect(
      fs.readFileSync(path.join(report.backupDir!, "files/skills/brain/SKILL.md"), "utf8"),
    ).toBe("older bundled text");
    expect(brainPlan()).toMatchObject({ state: "copied", action: "keep" });
  });

  it("hashes folder layouts apart even when their bytes line up", () => {
    const a = path.join(root, "a");
    const b = path.join(root, "b");
    write(path.join(a, "a"), "x");
    write(path.join(a, "b"), "y");
    write(path.join(b, "a"), "x\0f\0b\0y");
    expect(treeHash(a)).not.toBe(treeHash(b));
  });

  it("keeps the record of a bundled copy while a vault skill waits on --replace", () => {
    installAgent(paths("codex"));
    const recorded = readState(paths("codex")).bundled["skills/brain"];
    profile("codex", "skills/brain/SKILL.md", "---\nname: brain\n---\nmine");

    const blocked = installAgent(paths("codex"));
    expect(blocked.links.find((l) => l.entry.rel === "skills/brain")?.action).toBe("conflict");
    expect(readState(paths("codex")).bundled["skills/brain"]).toBe(recorded);

    installAgent(paths("codex"), { replace: true });
    expect(fs.lstatSync(path.join(home("codex"), "skills/brain")).isSymbolicLink()).toBe(true);
    expect(readState(paths("codex")).bundled["skills/brain"]).toBeUndefined();
  });

  it("updates a bundled copy when backups are on another filesystem", () => {
    installAgent(paths("codex"));
    const copy = path.join(home("codex"), "skills/brain");
    fs.writeFileSync(path.join(copy, "SKILL.md"), "older bundled text");
    const state = readState(paths("codex"));
    state.bundled["skills/brain"] = treeHash(copy);
    fs.writeFileSync(paths("codex").stateFile, JSON.stringify(state));
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      // Only the move of the copy itself crosses devices; files written inside the backup don't.
      if (
        String(from).startsWith(userHome) &&
        String(to).includes(`${path.sep}backups${path.sep}`)
      ) {
        throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      }
      rename(from, to);
    });

    const report = installAgent(paths("codex"));
    spy.mockRestore();

    expect(
      fs.readFileSync(path.join(report.backupDir!, "files/skills/brain/SKILL.md"), "utf8"),
    ).toBe("older bundled text");
    expect(fs.readFileSync(path.join(copy, "SKILL.md"), "utf8")).not.toBe("older bundled text");
  });

  it("reports a cross-device move that deleted only part of the original", () => {
    installAgent(paths("codex"));
    const copy = path.join(home("codex"), "skills/brain");
    fs.writeFileSync(path.join(copy, "SKILL.md"), "older bundled text");
    const state = readState(paths("codex"));
    state.bundled["skills/brain"] = treeHash(copy);
    fs.writeFileSync(paths("codex").stateFile, JSON.stringify(state));
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (
        String(from).startsWith(userHome) &&
        String(to).includes(`${path.sep}backups${path.sep}`)
      ) {
        throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      }
      rename(from, to);
    });
    const rm = fs.rmSync;
    vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
      if (String(target) === copy) {
        fs.unlinkSync(path.join(copy, "SKILL.md")); // part of it went before the failure
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      rm(target, opts);
    });

    expect(() => installAgent(paths("codex"))).toThrow(/could not be fully rolled back.*backups/);
    vi.restoreAllMocks();
    const backups = path.join(root, "state", "big-brain", "backups", "codex");
    const [run] = fs.readdirSync(backups);
    expect(fs.readFileSync(path.join(backups, run!, "files/skills/brain/SKILL.md"), "utf8")).toBe(
      "older bundled text",
    );
  });

  it("keeps an edited bundled copy, and --replace backs it up and copies big-brain's", () => {
    installAgent(paths("codex"));
    const skill = path.join(home("codex"), "skills/brain/SKILL.md");
    const packaged = fs.readFileSync(skill, "utf8");
    fs.writeFileSync(skill, "my edit");

    installAgent(paths("codex"));
    expect(fs.readFileSync(skill, "utf8")).toBe("my edit");
    // Keeping the edit keeps the record of big-brain's copy, so it still reads as edited.
    expect(
      installAgent(paths("codex"), { dryRun: true }).links.find(
        (l) => l.entry.rel === "skills/brain",
      )?.state,
    ).toBe("copy-differs");

    const replaced = installAgent(paths("codex"), { replace: true });
    expect(fs.readFileSync(skill, "utf8")).toBe(packaged);
    expect(
      fs.readFileSync(path.join(replaced.backupDir!, "files/skills/brain/SKILL.md"), "utf8"),
    ).toBe("my edit");
  });

  it("honors CLAUDE_CONFIG_DIR / CODEX_HOME", () => {
    profile("codex", "instructions.md", "# codex rules");
    const custom = path.join(root, "custom-codex");
    installAgent(paths("codex", { CODEX_HOME: custom }));
    expect(fs.readlinkSync(path.join(custom, "AGENTS.md"))).toBe(
      path.join(vaultDir, "agents/codex/instructions.md"),
    );
  });

  it("reports and prunes links whose vault file was deleted", () => {
    const file = profile("claude", "files/hooks/old.sh", "x");
    profile("claude", "files/hooks/keep.sh", "x");
    installAgent(paths("claude"));
    fs.rmSync(file);
    const status = installAgent(paths("claude"));
    expect(status.stale).toEqual(["hooks/old.sh"]);
    expect(fs.lstatSync(path.join(home("claude"), "hooks/old.sh")).isSymbolicLink()).toBe(true);
    const pruned = installAgent(paths("claude"), { prune: true });
    expect(pruned.pruned).toEqual(["hooks/old.sh"]);
    expect(fs.existsSync(path.join(home("claude"), "hooks/old.sh"))).toBe(false);
    expect(fs.existsSync(path.join(home("claude"), "hooks/keep.sh"))).toBe(true);
  });
});

describe("installAgent: JSON settings (three-way)", () => {
  const settingsFile = () => path.join(home("claude"), "settings.json");
  const settings = () => JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
  const fragment = (obj: unknown) => profile("claude", "settings.json", JSON.stringify(obj));

  it.each(["__proto__", "constructor", "prototype"])(
    "rejects unsafe %s fragment keys even during dry run",
    (key) => {
      profile("claude", "settings.json", `{"${key}":{"bbPolluted":true}}`);
      write(settingsFile(), "{}");
      try {
        expect(() => installAgent(paths("claude"), { dryRun: true })).toThrow(/Unsafe setting/);
        expect(Object.hasOwn(Object.prototype, "bbPolluted")).toBe(false);
        expect(fs.readFileSync(settingsFile(), "utf8")).toBe("{}");
        expect(fs.existsSync(paths("claude").stateFile)).toBe(false);
      } finally {
        Reflect.deleteProperty(Object.prototype, "bbPolluted");
      }
    },
  );

  it.each(["__proto__", "constructor", "prototype"])(
    "rejects unsafe %s saved setting paths before writes",
    (key) => {
      write(settingsFile(), `{"group":{"${key}":{"bbSavedMarker":true}}}`);
      try {
        expect(() =>
          saveToProfile(paths("claude"), vaultDir, [], [`group.${key}.bbSavedMarker`]),
        ).toThrow(/Unsafe setting/);
        expect(fs.existsSync(path.join(paths("claude").profile, "settings.json"))).toBe(false);
        expect(fs.existsSync(paths("claude").stateFile)).toBe(false);
      } finally {
        Reflect.deleteProperty(Object.prototype, "bbSavedMarker");
      }
    },
  );

  it("ignores inherited settings when planning nested additions", () => {
    const inherited = Object.create({ group: { value: "inherited" } });
    const wanted = new Map([['key:["group","value"]', "new"]]);
    expect(planSettings(inherited, wanted, {}, false)[0]?.action).toBe("add");
  });

  it.each([{ local: null }, { local: "local" }, { local: ["local"] }])(
    "preserves a non-object ancestor %j unless replacement is requested",
    ({ local }) => {
      write(settingsFile(), JSON.stringify({ group: { nested: local }, unrelated: true }));
      fragment({ group: { nested: { value: "vault" } } });
      const report = installAgent(paths("claude"));
      expect(report.settings.map((s) => s.action)).toEqual(["conflict"]);
      expect(settings()).toEqual({ group: { nested: local }, unrelated: true });
      installAgent(paths("claude"), { replace: true });
      expect(settings()).toEqual({ group: { nested: { value: "vault" } }, unrelated: true });
    },
  );

  it("preserves a managed scalar ancestor when the profile changes its shape", () => {
    fragment({ group: "original" });
    installAgent(paths("claude"));
    fragment({ group: { value: "vault" } });
    const report = installAgent(paths("claude"));
    expect(report.settings.some((s) => s.action === "conflict")).toBe(true);
    expect(settings()).toEqual({ group: "original" });
    installAgent(paths("claude"), { replace: true });
    expect(settings()).toEqual({ group: { value: "vault" } });
  });

  it("adds missing keys and never touches other settings", () => {
    write(settingsFile(), JSON.stringify({ theme: "dark", modelSettings: { x: 1 } }, null, 2));
    fragment({ statusLine: { type: "command", command: "$HOME/.claude/statusline.sh" } });
    installAgent(paths("claude"));
    expect(settings()).toEqual({
      theme: "dark",
      modelSettings: { x: 1 },
      statusLine: { type: "command", command: "$HOME/.claude/statusline.sh" },
    });
    expect(installAgent(paths("claude")).settingsChanged).toBe(false);
  });

  it("updates values big-brain set, but reports local edits instead of overwriting them", () => {
    fragment({ effortLevel: "high" });
    installAgent(paths("claude"));
    fragment({ effortLevel: "xhigh" });
    expect(installAgent(paths("claude")).settings[0]?.action).toBe("update");
    expect(settings().effortLevel).toBe("xhigh");

    const s = settings();
    s.effortLevel = "low"; // edited by hand on this machine
    write(settingsFile(), JSON.stringify(s));
    fragment({ effortLevel: "max" });
    const report = installAgent(paths("claude"));
    expect(report.settings[0]?.action).toBe("conflict");
    expect(settings().effortLevel).toBe("low");
    installAgent(paths("claude"), { replace: true });
    expect(settings().effortLevel).toBe("max");
  });

  it("removes a dropped key only if it was not edited here", () => {
    fragment({ a: 1, b: 2 });
    installAgent(paths("claude"));
    const s = settings();
    s.b = 3;
    write(settingsFile(), JSON.stringify(s));
    fragment({});
    const report = installAgent(paths("claude"));
    expect(
      Object.fromEntries(
        report.settings.map((p) => [p.leaf.kind === "key" ? p.leaf.path.join(".") : "", p.action]),
      ),
    ).toEqual({ a: "remove", b: "edited-kept" });
    expect(settings()).toEqual({ b: 3 });
  });

  it("treats a hook as one item, so changing its timeout updates it in place", () => {
    write(
      settingsFile(),
      JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "local-hook.sh" }] }] },
      }),
    );
    const hook = (timeout: number) => ({
      hooks: {
        SessionStart: [
          { hooks: [{ type: "command", command: "$HOME/.claude/hooks/fresh.sh", timeout }] },
        ],
      },
    });
    fragment(hook(60));
    installAgent(paths("claude"));
    fragment(hook(30));
    const report = installAgent(paths("claude"));
    expect(report.hookChanges).toBe(true);
    const commands = settings().hooks.SessionStart.flatMap(
      (g: { hooks: { command: string; timeout?: number }[] }) => g.hooks,
    );
    expect(commands).toEqual([
      { type: "command", command: "local-hook.sh" },
      { type: "command", command: "$HOME/.claude/hooks/fresh.sh", timeout: 30 },
    ]);
  });

  it("refuses an unparseable settings file and changes nothing", () => {
    write(settingsFile(), "{ not json");
    profile("claude", "files/a.sh", "x");
    fragment({ a: 1 });
    expect(() => installAgent(paths("claude"))).toThrow(/Cannot parse/);
    expect(fs.existsSync(path.join(home("claude"), "a.sh"))).toBe(false);
  });
});

describe("installAgent: TOML settings", () => {
  const config = () => path.join(home("codex"), "config.toml");
  it("preserves a scalar table ancestor and replaces it only on request", () => {
    write(config(), '# local preference\ntui = false\nmodel = "mine"\n');
    profile("codex", "config.toml", '[tui]\nstatus_line = ["model"]\n');
    const report = installAgent(paths("codex"));
    expect(report.settings.some((s) => s.action === "conflict")).toBe(true);
    expect(parseToml(fs.readFileSync(config(), "utf8"))).toEqual({ tui: false, model: "mine" });
    installAgent(paths("codex"), { replace: true });
    expect(parseToml(fs.readFileSync(config(), "utf8"))).toEqual({
      tui: { status_line: ["model"] },
      model: "mine",
    });
    expect(fs.readFileSync(config(), "utf8")).toContain("# local preference");
  });
  const original = [
    "# my codex config",
    'model = "gpt-6-astra"',
    "",
    '[projects."/home/me/Work"]',
    'trust_level = "trusted"',
    "",
    "[tui.model_availability_nux]",
    "gpt-6-astra = 1",
    "",
    '[hooks.state."/home/me/.codex/hooks.json:session_start:0:0"]',
    'trusted_hash = "sha256:abc"',
    "",
  ].join("\n");

  it("adds keys textually, keeping comments, trust entries, and hook hashes", () => {
    write(config(), original);
    profile(
      "codex",
      "config.toml",
      '[tui]\nstatus_line = ["model", "git-branch"]\nstatus_line_use_colors = true\n',
    );
    installAgent(paths("codex"));
    const text = fs.readFileSync(config(), "utf8");
    expect(text.startsWith(original)).toBe(true);
    const parsed = parseToml(text) as {
      tui: { status_line: string[] };
      projects: Record<string, { trust_level: string }>;
      hooks: { state: Record<string, { trusted_hash: string }> };
    };
    expect(parsed.tui.status_line).toEqual(["model", "git-branch"]);
    expect(parsed.projects["/home/me/Work"].trust_level).toBe("trusted");
    expect(parsed.hooks.state["/home/me/.codex/hooks.json:session_start:0:0"].trusted_hash).toBe(
      "sha256:abc",
    );
  });

  it("updates a managed key in its own line and leaves the rest of the file alone", () => {
    write(config(), original);
    profile("codex", "config.toml", '[tui]\nstatus_line = ["model"]\n');
    installAgent(paths("codex"));
    profile("codex", "config.toml", '[tui]\nstatus_line = ["model", "context-used"]\n');
    installAgent(paths("codex"));
    const text = fs.readFileSync(config(), "utf8");
    expect(text).toContain('status_line = [ "model", "context-used" ]');
    expect(text.match(/status_line/g)).toHaveLength(1);
    expect(text).toContain("# my codex config");
  });

  it("refuses layouts it cannot edit safely, e.g. an inline table", () => {
    write(config(), 'tui = { status_line = ["model"] }\n');
    profile("codex", "config.toml", "[tui]\nstatus_line_use_colors = true\n");
    expect(() => installAgent(paths("codex"))).toThrow(/invalid TOML|more than the managed keys/);
    expect(fs.readFileSync(config(), "utf8")).toBe('tui = { status_line = ["model"] }\n');
  });

  it("keeps Codex hook registrations out of the vault", () => {
    profile("codex", "config.toml", "[hooks]\nx = 1\n");
    expect(() => installAgent(paths("codex"))).toThrow(/trust review/);
  });

  it("editToml re-verifies the whole document", () => {
    const plans = planSettings({}, new Map([['key:["a","b"]', 1]]), {}, false);
    expect(parseToml(editToml("", plans))).toEqual({ a: { b: 1 } });
  });
});

describe("saveToProfile", () => {
  it("moves a file into the vault, links it back, keeps the mode, and records it", () => {
    write(path.join(home("claude"), "statusline.sh"), "#!/bin/sh\necho mine\n", 0o755);
    const result = saveToProfile(paths("claude"), vaultDir, ["statusline.sh"], []);
    const saved = path.join(vaultDir, "agents/claude/files/statusline.sh");
    expect(result.touched).toEqual(["agents/claude/files/statusline.sh"]);
    expect(fs.statSync(saved).mode & 0o777).toBe(0o755);
    expect(fs.readlinkSync(path.join(home("claude"), "statusline.sh"))).toBe(saved);
    expect(fs.existsSync(path.join(result.backupDir as string, "files/statusline.sh"))).toBe(true);
    expect(readState(paths("claude")).links).toContain("statusline.sh");
    // Saving again is a no-op, and a later install sees it as linked.
    expect(saveToProfile(paths("claude"), vaultDir, ["statusline.sh"], []).saved).toEqual([]);
    expect(
      installAgent(paths("claude")).links.find((l) => l.entry.rel === "statusline.sh")?.action,
    ).toBe("none");
  });

  it("saves a skill folder and the instructions file to their profile slots", () => {
    write(path.join(home("codex"), "skills/mine/SKILL.md"), "---\nname: mine\n---");
    write(path.join(home("codex"), "AGENTS.md"), "# codex rules");
    const result = saveToProfile(paths("codex"), vaultDir, ["skills/mine", "AGENTS.md"], []);
    expect(result.touched.sort()).toEqual([
      "agents/codex/instructions.md",
      "agents/codex/skills/mine",
    ]);
  });

  it("refuses secrets, settings files, history, symlinks, and overwriting the vault", () => {
    const h = home("claude");
    write(path.join(h, ".credentials.json"), "{}");
    write(path.join(h, "settings.json"), "{}");
    write(path.join(h, "projects/p/log.jsonl"), "{}");
    write(path.join(h, "skills/leaky/SKILL.md"), "x");
    write(path.join(h, "skills/leaky/.env"), "TOKEN=1");
    write(path.join(root, "elsewhere.sh"), "x");
    fs.symlinkSync(path.join(root, "elsewhere.sh"), path.join(h, "linked.sh"));
    for (const [rel, msg] of [
      [".credentials.json", /settings or credentials/],
      ["settings.json", /settings or credentials/],
      ["projects/p/log.jsonl", /secret, history/],
      ["skills/leaky", /secret/],
      ["linked.sh", /symlink/],
      ["../outside", /Not a path inside/],
      [".", /Not a path inside/],
    ] as const) {
      expect(() => saveToProfile(paths("claude"), vaultDir, [rel], []), rel).toThrow(msg);
    }
    write(path.join(h, "hooks/x.sh"), "local");
    profile("claude", "files/hooks/x.sh", "vault");
    expect(() => saveToProfile(paths("claude"), vaultDir, ["hooks/x.sh"], [])).toThrow(
      /already exists/,
    );
    expect(fs.readFileSync(path.join(h, "hooks/x.sh"), "utf8")).toBe("local");
  });

  it("saves a setting so the next install treats it as applied", () => {
    write(
      path.join(home("codex"), "config.toml"),
      '[tui]\nstatus_line = ["model", "weekly-limit"]\n',
    );
    const result = saveToProfile(paths("codex"), vaultDir, [], ["tui.status_line"]);
    expect(result.touched).toEqual(["agents/codex/config.toml"]);
    expect(
      parseToml(fs.readFileSync(path.join(vaultDir, "agents/codex/config.toml"), "utf8")),
    ).toEqual({
      tui: { status_line: ["model", "weekly-limit"] },
    });
    const report = installAgent(paths("codex"));
    expect(report.settings.map((s) => s.action)).toEqual(["ok"]);
    expect(() => saveToProfile(paths("codex"), vaultDir, [], ["tui.nope"])).toThrow(/not set/);
  });
});

describe("status and the vault scanner", () => {
  it("flags Codex's AGENTS.override.md and skills that exist only on this machine", () => {
    profile("codex", "instructions.md", "# rules");
    installAgent(paths("codex"));
    write(path.join(home("codex"), "AGENTS.override.md"), "override");
    write(path.join(home("codex"), "skills/local-only/SKILL.md"), "x");
    const status = agentStatus(paths("codex"));
    expect(status.overrideActive).toBe(path.join(home("codex"), "AGENTS.override.md"));
    expect(status.localSkills).toEqual(["local-only"]);
  });

  it("never indexes agent profiles as notes, including a custom folder name", () => {
    profile("claude", "instructions.md", "# Global rules");
    const vault = new Vault(vaultDir);
    expect(vault.notes(true).some((n) => n.path.startsWith("agents/"))).toBe(false);

    const cfgFile = path.join(vaultDir, "brain.config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, folders: { agents: "setup/agents" } }));
    write(path.join(vaultDir, "setup/agents/claude/instructions.md"), "# rules");
    expect(new Vault(vaultDir).notes(true).some((n) => n.path.startsWith("setup/"))).toBe(false);
  });
});

describe("Antigravity (agy) profile", () => {
  it("links into ~/.gemini/config and merges settings into ~/.gemini/antigravity-cli/settings.json", () => {
    profile("agy", "instructions.md", "# agy rules");
    profile("agy", "skills/learn/SKILL.md", "---\nname: learn\n---");
    profile("agy", "files/hooks.json", "{}");
    profile("agy", "files/statusline.sh", "#!/bin/sh\necho ok\n", 0o755);
    profile(
      "agy",
      "settings.json",
      JSON.stringify({
        colorScheme: "tokyo night",
        statusLine: { type: "command", command: "~/.gemini/config/statusline.sh" },
      }),
    );
    const cliSettings = path.join(userHome, ".gemini", "antigravity-cli", "settings.json");
    write(cliSettings, JSON.stringify({ model: "local-choice", trustedWorkspaces: ["/work"] }));

    const report = installAgent(paths("agy"));
    const agyHome = path.join(userHome, ".gemini", "config");
    expect(home("agy")).toBe(agyHome);
    expect(fs.readlinkSync(path.join(agyHome, "AGENTS.md"))).toBe(
      path.join(vaultDir, "agents/agy/instructions.md"),
    );
    expect(fs.lstatSync(path.join(agyHome, "skills/learn")).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(agyHome, "hooks.json")).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(agyHome, "statusline.sh")).isSymbolicLink()).toBe(true);
    const brain = fs.readFileSync(path.join(agyHome, "skills/brain/SKILL.md"), "utf8");
    expect(brain).not.toContain("argument-hint");

    expect(report.settingsFile).toBe(cliSettings);
    expect(report.settingsChanged).toBe(true);
    expect(fs.existsSync(path.join(agyHome, "settings.json"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(cliSettings, "utf8"))).toEqual({
      model: "local-choice",
      trustedWorkspaces: ["/work"],
      colorScheme: "tokyo night",
      statusLine: { type: "command", command: "~/.gemini/config/statusline.sh" },
    });
    const manifest = JSON.parse(
      fs.readFileSync(path.join(report.backupDir as string, "manifest.json"), "utf8"),
    );
    expect(manifest.restore).toEqual([expect.objectContaining({ to: cliSettings })]);

    const again = agentStatus(paths("agy"));
    expect(again.links.every((l) => l.action === "none" || l.action === "keep")).toBe(true);
    expect(again.settings.every((s) => s.action === "ok")).toBe(true);
    expect(again.overrideActive).toBeNull();
  });

  it("saves settings from ~/.gemini/antigravity-cli/settings.json and refuses reserved files or hooks", () => {
    const cliSettings = path.join(userHome, ".gemini", "antigravity-cli", "settings.json");
    write(
      cliSettings,
      JSON.stringify({
        colorScheme: "tokyo night",
        permissions: { allow: ["command(ls)"], deny: ["command(rm -rf)"] },
        trustedWorkspaces: ["/local"],
      }),
    );
    saveToProfile(paths("agy"), vaultDir, [], ["colorScheme", "permissions"]);
    expect(
      JSON.parse(fs.readFileSync(path.join(vaultDir, "agents/agy/settings.json"), "utf8")),
    ).toEqual({
      colorScheme: "tokyo night",
      permissions: { allow: ["command(ls)"], deny: ["command(rm -rf)"] },
    });

    for (const rel of ["files/mcp_config.json", "files/config.json", "files/settings.json"]) {
      fs.rmSync(path.join(vaultDir, "agents/agy/files"), { recursive: true, force: true });
      profile("agy", rel, "{}");
      expect(() => collectEntries(paths("agy")), rel).toThrow(/settings or credentials/);
    }
    fs.rmSync(path.join(vaultDir, "agents/agy/files"), { recursive: true, force: true });
    profile("agy", "settings.json", JSON.stringify({ hooks: { PostToolUse: [] } }));
    expect(() => installAgent(paths("agy"))).toThrow(/trust review/);
  });

  it("supports an agent definition that manages no settings", () => {
    const noSettings = agentPaths(
      vaultDir,
      "agents",
      { ...getAgent("agy"), settingsFile: undefined, settingsHome: undefined },
      { userHome, env: { XDG_STATE_HOME: path.join(root, "state") } },
    );
    expect(noSettings.settingsFile).toBeNull();
    expect(installAgent(noSettings).settingsFile).toBeNull();
    expect(() => saveToProfile(noSettings, vaultDir, [], ["colorScheme"])).toThrow(
      /manages no settings/,
    );
  });
});

describe("regressions found in code review", () => {
  const claudeSettings = (h = home("claude")) => path.join(h, "settings.json");
  const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
  const fragment = (obj: unknown) => profile("claude", "settings.json", JSON.stringify(obj));

  it("saving an object setting survives the next install", () => {
    const statusLine = { type: "command", command: "mine.sh" };
    write(claudeSettings(), JSON.stringify({ statusLine }));
    saveToProfile(paths("claude"), vaultDir, [], ["statusLine"]);
    const report = installAgent(paths("claude"));
    expect(report.settings.map((s) => s.action)).toEqual(["ok", "ok"]);
    expect(readJson(claudeSettings()).statusLine).toEqual(statusLine);
  });

  it("backs up a file named manifest.json without losing it", () => {
    write(path.join(home("claude"), "manifest.json"), "original");
    profile("claude", "files/manifest.json", "vault");
    const report = installAgent(paths("claude"), { replace: true });
    const dir = report.backupDir as string;
    expect(fs.readFileSync(path.join(dir, "files/manifest.json"), "utf8")).toBe("original");
    expect(readJson(path.join(dir, "manifest.json")).restore).toHaveLength(1);
  });

  it("never writes through a symlinked parent folder (install or save)", () => {
    const external = path.join(root, "external");
    write(path.join(external, "x.sh"), "external");
    fs.mkdirSync(home("claude"), { recursive: true });
    fs.symlinkSync(external, path.join(home("claude"), "hooks"));
    profile("claude", "files/hooks/x.sh", "vault");
    for (const replace of [false, true]) {
      const plan = installAgent(paths("claude"), { replace });
      expect(plan.links.find((l) => l.entry.rel === "hooks/x.sh")).toMatchObject({
        action: "conflict",
        reason: "hooks is a symlink",
      });
    }
    expect(() => saveToProfile(paths("claude"), vaultDir, ["hooks/x.sh"], [])).toThrow(/symlink/);
    expect(fs.readFileSync(path.join(external, "x.sh"), "utf8")).toBe("external");
    expect(fs.lstatSync(path.join(external, "x.sh")).isSymbolicLink()).toBe(false);
  });

  it("keeps separate baselines for separate agent homes", () => {
    fragment({ effortLevel: "high" });
    installAgent(paths("claude")); // home A
    const homeB = path.join(root, "claude-b");
    write(path.join(homeB, "settings.json"), JSON.stringify({ effortLevel: "high" })); // set by hand
    fragment({});
    const b = paths("claude", { CLAUDE_CONFIG_DIR: homeB });
    expect(b.stateFile).not.toBe(paths("claude").stateFile);
    installAgent(b);
    expect(readJson(path.join(homeB, "settings.json")).effortLevel).toBe("high");
  });

  it("ignores a baseline recorded for another vault", () => {
    fragment({ effortLevel: "high" });
    installAgent(paths("claude"));
    const state = readJson(paths("claude").stateFile);
    fs.writeFileSync(paths("claude").stateFile, JSON.stringify({ ...state, vault: "/elsewhere" }));
    fragment({});
    installAgent(paths("claude"));
    expect(readJson(claudeSettings()).effortLevel).toBe("high");
  });

  it("de-duplicates save paths and refuses overlapping ones", () => {
    write(path.join(home("claude"), "x.sh"), "mine");
    const result = saveToProfile(paths("claude"), vaultDir, ["x.sh", "./x.sh", "x.sh"], []);
    expect(result.saved).toHaveLength(1);
    expect(fs.readFileSync(path.join(home("claude"), "x.sh"), "utf8")).toBe("mine");
    write(path.join(home("claude"), "skills/s/SKILL.md"), "s");
    expect(() =>
      saveToProfile(paths("claude"), vaultDir, ["skills/s", "skills/s/SKILL.md"], []),
    ).toThrow(/inside/);
  });

  it("reports a file where a folder should be instead of failing midway", () => {
    write(path.join(home("claude"), "a.sh"), "local a");
    write(path.join(home("claude"), "z"), "a file");
    profile("claude", "files/a.sh", "vault a");
    profile("claude", "files/z/x.sh", "vault x");
    const report = installAgent(paths("claude"), { replace: true });
    expect(report.links.find((l) => l.entry.rel === "z/x.sh")).toMatchObject({
      action: "conflict",
      reason: "z is a file, not a folder",
    });
    expect(fs.readFileSync(path.join(home("claude"), "z"), "utf8")).toBe("a file");
    expect(readState(paths("claude")).links).toEqual(["a.sh"]);
  });

  it.skipIf(process.getuid?.() === 0)("rolls back everything when a step fails midway", () => {
    write(path.join(home("claude"), "a.sh"), "local a");
    fs.mkdirSync(path.join(home("claude"), "ro"), { recursive: true });
    fs.chmodSync(path.join(home("claude"), "ro"), 0o500);
    profile("claude", "files/a.sh", "vault a");
    profile("claude", "files/ro/x.sh", "vault x");
    try {
      expect(() => installAgent(paths("claude"), { replace: true })).toThrow(/rolled back/);
      const a = path.join(home("claude"), "a.sh");
      expect(fs.lstatSync(a).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(a, "utf8")).toBe("local a");
      expect(fs.existsSync(paths("claude").stateFile)).toBe(false);
    } finally {
      fs.chmodSync(path.join(home("claude"), "ro"), 0o700);
    }
  });

  it("does not silently re-add a setting or hook deleted on this machine", () => {
    const hook = { type: "command", command: "$HOME/.claude/hooks/fresh.sh" };
    fragment({ effortLevel: "high", hooks: { SessionStart: [{ hooks: [hook] }] } });
    installAgent(paths("claude"));
    write(claudeSettings(), JSON.stringify({ theme: "dark" })); // removed both by hand
    const report = installAgent(paths("claude"));
    expect(report.settings.map((s) => [s.action, s.deletedHere])).toEqual([
      ["conflict", true],
      ["conflict", true],
    ]);
    expect(readJson(claudeSettings())).toEqual({ theme: "dark" });
    installAgent(paths("claude"), { replace: true });
    expect(readJson(claudeSettings()).effortLevel).toBe("high");
  });

  it("forgets a key dropped everywhere, so a later local value is not removed", () => {
    fragment({ effortLevel: "high" });
    installAgent(paths("claude"));
    fragment({});
    write(claudeSettings(), "{}");
    expect(installAgent(paths("claude")).settings.map((s) => s.action)).toEqual(["forget"]);
    write(claudeSettings(), JSON.stringify({ effortLevel: "high" })); // the user sets it again
    expect(installAgent(paths("claude")).settings).toEqual([]);
    expect(readJson(claudeSettings()).effortLevel).toBe("high");
  });

  it("keeps the comments in a TOML fragment when saving a setting", () => {
    profile("codex", "config.toml", "# my status line\n[tui]\nstatus_line_use_colors = true\n");
    write(
      path.join(home("codex"), "config.toml"),
      '[tui]\nstatus_line = ["model"]\nstatus_line_use_colors = true\n',
    );
    saveToProfile(paths("codex"), vaultDir, [], ["tui.status_line"]);
    const text = fs.readFileSync(path.join(vaultDir, "agents/codex/config.toml"), "utf8");
    expect(text).toContain("# my status line");
    expect(parseToml(text)).toEqual({
      tui: { status_line: ["model"], status_line_use_colors: true },
    });
  });
});

describe("regressions found in the second review", () => {
  const claudeSettings = (h = home("claude")) => path.join(h, "settings.json");
  const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
  const unix = process.getuid?.() !== 0;

  afterEach(() => vi.restoreAllMocks());

  it.skipIf(!unix)("save --force keeps the vault copy intact when copying fails", () => {
    profile("claude", "skills/mine/SKILL.md", "vault version");
    write(path.join(home("claude"), "skills/mine/SKILL.md"), "local version");
    write(path.join(home("claude"), "skills/mine/secret-ish.txt"), "unreadable", 0o000);
    try {
      expect(() =>
        saveToProfile(paths("claude"), vaultDir, ["skills/mine"], [], { force: true }),
      ).toThrow(/rolled back/);
      const vaultSkill = path.join(vaultDir, "agents/claude/skills/mine");
      expect(fs.readdirSync(vaultSkill)).toEqual(["SKILL.md"]);
      expect(fs.readFileSync(path.join(vaultSkill, "SKILL.md"), "utf8")).toBe("vault version");
      expect(
        fs
          .readdirSync(path.join(vaultDir, "agents/claude"))
          .some((n) => n.startsWith(".big-brain")),
      ).toBe(false);
      expect(fs.lstatSync(path.join(home("claude"), "skills/mine")).isSymbolicLink()).toBe(false);
    } finally {
      fs.chmodSync(path.join(home("claude"), "skills/mine/secret-ish.txt"), 0o600);
    }
  });

  it.skipIf(!unix)("save --force replaces a vault skill that has a read-only folder", () => {
    profile("claude", "skills/mine/SKILL.md", "vault version");
    profile("claude", "skills/mine/ro/file.txt", "x");
    fs.chmodSync(path.join(vaultDir, "agents/claude/skills/mine/ro"), 0o500);
    write(path.join(home("claude"), "skills/mine/SKILL.md"), "local version");
    saveToProfile(paths("claude"), vaultDir, ["skills/mine"], [], { force: true });
    expect(fs.readFileSync(path.join(vaultDir, "agents/claude/skills/mine/SKILL.md"), "utf8")).toBe(
      "local version",
    );
    expect(fs.existsSync(path.join(vaultDir, "agents/claude/skills/mine/ro"))).toBe(false);
  });

  it("a failed bundled-skill copy leaves no half-written skill and restores what was there", () => {
    const target = path.join(root, "someone-elses-brain");
    write(path.join(target, "SKILL.md"), "theirs");
    fs.mkdirSync(path.join(home("claude"), "skills"), { recursive: true });
    fs.symlinkSync(target, path.join(home("claude"), "skills/brain"));
    const real = fs.cpSync;
    vi.spyOn(fs, "cpSync").mockImplementation((src, dest, opts) => {
      if (String(dest).includes(".big-brain-staging")) {
        fs.mkdirSync(String(dest), { recursive: true });
        fs.writeFileSync(path.join(String(dest), "partial"), "half");
        throw new Error("disk full");
      }
      return real(src, dest, opts);
    });
    expect(() => installAgent(paths("claude"), { replace: true })).toThrow(
      /rolled back.*disk full/,
    );
    expect(fs.readlinkSync(path.join(home("claude"), "skills/brain"))).toBe(target);
    expect(fs.readdirSync(home("claude")).some((n) => n.startsWith(".big-brain"))).toBe(false);
  });

  it("saving a settings group replaces it exactly, including an emptied one", () => {
    fs.mkdirSync(home("claude"), { recursive: true });
    profile("claude", "settings.json", JSON.stringify({ env: { FOO: "old", BAR: "remove" } }));
    write(claudeSettings(), JSON.stringify({ env: { FOO: "new" } }));
    saveToProfile(paths("claude"), vaultDir, [], ["env"]);
    expect(readJson(path.join(vaultDir, "agents/claude/settings.json")).env).toEqual({
      FOO: "new",
    });
    expect(Object.keys(readState(paths("claude")).settings).some((id) => id.includes("BAR"))).toBe(
      false,
    );

    write(claudeSettings(), JSON.stringify({ env: {} }));
    saveToProfile(paths("claude"), vaultDir, [], ["env"]);
    expect(readJson(path.join(vaultDir, "agents/claude/settings.json")).env ?? {}).toEqual({});
    expect(readState(paths("claude")).settings).toEqual({});
  });

  it("--prune never deletes through a folder that became a symlink", () => {
    profile("claude", "files/hooks/x.sh", "x");
    installAgent(paths("claude"));
    const external = path.join(root, "external-hooks");
    fs.renameSync(path.join(home("claude"), "hooks"), external);
    fs.symlinkSync(external, path.join(home("claude"), "hooks"));
    fs.rmSync(path.join(vaultDir, "agents/claude/files/hooks/x.sh"));
    const report = installAgent(paths("claude"), { prune: true });
    expect(report.pruned).toEqual([]);
    expect(fs.lstatSync(path.join(external, "x.sh")).isSymbolicLink()).toBe(true);
  });

  it("writes through a symlinked settings file and keeps the link, also on rollback", () => {
    const dotfiles = path.join(root, "dotfiles/claude-settings.json");
    write(dotfiles, JSON.stringify({ theme: "dark" }));
    fs.mkdirSync(home("claude"), { recursive: true });
    fs.symlinkSync(dotfiles, claudeSettings());
    profile("claude", "settings.json", JSON.stringify({ effortLevel: "high" }));
    installAgent(paths("claude"));
    expect(fs.lstatSync(claudeSettings()).isSymbolicLink()).toBe(true);
    expect(readJson(dotfiles)).toEqual({ theme: "dark", effortLevel: "high" });

    if (!unix) return;
    profile("claude", "settings.json", JSON.stringify({ effortLevel: "high", model: "opus" }));
    const stateDir = path.dirname(paths("claude").stateFile);
    fs.chmodSync(stateDir, 0o500); // the final state write will fail
    try {
      expect(() => installAgent(paths("claude"))).toThrow(/rolled back/);
    } finally {
      fs.chmodSync(stateDir, 0o700);
    }
    expect(fs.lstatSync(claudeSettings()).isSymbolicLink()).toBe(true);
    expect(readJson(dotfiles)).toEqual({ theme: "dark", effortLevel: "high" });
  });

  it("treats a symlinked path to the same home as the same home", () => {
    profile("claude", "settings.json", JSON.stringify({ effortLevel: "high" }));
    installAgent(paths("claude"));
    write(claudeSettings(), JSON.stringify({ theme: "dark" })); // deleted by hand
    const alias = path.join(root, "alias-to-claude");
    fs.symlinkSync(home("claude"), alias);
    const viaAlias = paths("claude", { CLAUDE_CONFIG_DIR: alias });
    expect(viaAlias.stateFile).toBe(paths("claude").stateFile);
    const report = installAgent(viaAlias);
    expect(report.settings[0]).toMatchObject({ action: "conflict", deletedHere: true });
    expect(readJson(claudeSettings())).toEqual({ theme: "dark" });
  });
});

describe("regressions found in the third review", () => {
  const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
  const unix = process.getuid?.() !== 0;

  afterEach(() => vi.restoreAllMocks());

  it("never follows or empties a pre-existing folder at the old scratch names", () => {
    const external = path.join(root, "external-scratch");
    write(path.join(external, "new-0"), "external");
    fs.mkdirSync(path.join(vaultDir, "agents/claude"), { recursive: true });
    fs.symlinkSync(external, path.join(vaultDir, `agents/claude/.big-brain-tmp-${process.pid}`));
    write(path.join(home("claude"), `.big-brain-staging-${process.pid}/keep.txt`), "mine");
    write(path.join(home("claude"), "x.sh"), "local");

    saveToProfile(paths("claude"), vaultDir, ["x.sh"], []);
    installAgent(paths("claude"));
    expect(fs.readFileSync(path.join(external, "new-0"), "utf8")).toBe("external");
    expect(
      fs.readFileSync(
        path.join(home("claude"), `.big-brain-staging-${process.pid}/keep.txt`),
        "utf8",
      ),
    ).toBe("mine");
    expect(fs.readFileSync(path.join(vaultDir, "agents/claude/files/x.sh"), "utf8")).toBe("local");
  });

  it("refuses linked profile folders, also when the vault is opened through a link", () => {
    const external = path.join(root, "external-files");
    fs.mkdirSync(external);
    fs.mkdirSync(path.join(vaultDir, "agents/claude"), { recursive: true });
    fs.symlinkSync(external, path.join(vaultDir, "agents/claude/files"));
    const alias = path.join(root, "vault-alias");
    fs.symlinkSync(vaultDir, alias);
    const viaAlias = agentPaths(alias, "agents", getAgent("claude"), {
      userHome,
      env: { XDG_STATE_HOME: path.join(root, "state") },
    });
    write(path.join(home("claude"), "x.sh"), "local");
    expect(() => saveToProfile(viaAlias, alias, ["x.sh"], [])).toThrow(/symlink/);
    expect(fs.readdirSync(external)).toEqual([]);
    expect(() => installAgent(viaAlias)).toThrow(/Symlinks are not allowed/);
  });

  it.skipIf(!unix)("keeps the original vault copy when the save and its rollback both fail", () => {
    profile("claude", "skills/mine/SKILL.md", "vault version");
    write(path.join(home("claude"), "skills/mine/SKILL.md"), "local version");
    installAgent(paths("claude")); // creates the state folder (the skill itself conflicts)
    const stateDir = path.dirname(paths("claude").stateFile);
    fs.chmodSync(stateDir, 0o500); // the final state write fails
    const real = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from).includes("old-0")) throw new Error("rename back failed");
      return real(from, to);
    });
    try {
      expect(() =>
        saveToProfile(paths("claude"), vaultDir, ["skills/mine"], [], { force: true }),
      ).toThrow(/could not be fully rolled back.*Nothing was deleted/);
    } finally {
      fs.chmodSync(stateDir, 0o700);
    }
    vi.restoreAllMocks();
    const kept = fs
      .readdirSync(path.join(vaultDir, "agents/claude"))
      .filter((n) => n.startsWith(".big-brain-tmp-"));
    expect(kept).toHaveLength(1);
    const old = path.join(vaultDir, "agents/claude", kept[0] as string, "old-0/SKILL.md");
    expect(fs.readFileSync(old, "utf8")).toBe("vault version");
  });

  it("saving a group over an empty value keeps the whole group", () => {
    const statusLine = { type: "command", command: "mine.sh" };
    profile("claude", "settings.json", JSON.stringify({ statusLine: null }));
    write(path.join(home("claude"), "settings.json"), JSON.stringify({ statusLine }));
    saveToProfile(paths("claude"), vaultDir, [], ["statusLine"]);
    expect(readJson(path.join(vaultDir, "agents/claude/settings.json")).statusLine).toEqual(
      statusLine,
    );
    installAgent(paths("claude"));
    expect(readJson(path.join(home("claude"), "settings.json")).statusLine).toEqual(statusLine);
  });
});

describe("settings that change shape, and names that differ only by case", () => {
  const claudeSettings = () => path.join(home("claude"), "settings.json");
  const readSettings = () => JSON.parse(fs.readFileSync(claudeSettings(), "utf8"));
  const statusLine = { type: "command", command: "x.sh" };

  it("leaves an applied object whole when the vault turns it into a value, until --replace", () => {
    profile("claude", "settings.json", JSON.stringify({ statusLine }));
    installAgent(paths("claude"));
    profile("claude", "settings.json", JSON.stringify({ statusLine: null }));
    const report = installAgent(paths("claude"));
    expect(report.settingsChanged).toBe(false);
    expect(
      report.settings
        .filter((s) => s.action === "conflict")
        .map((s) => s.id)
        .sort(),
    ).toEqual(['key:["statusLine","command"]', 'key:["statusLine","type"]', 'key:["statusLine"]']);
    expect(
      report.settings
        .filter((s) => s.insideConflict)
        .map((s) => s.id)
        .sort(),
    ).toEqual(['key:["statusLine","command"]', 'key:["statusLine","type"]']);
    expect(readSettings()).toEqual({ statusLine });
    expect(Object.keys(readState(paths("claude")).settings).sort()).toEqual([
      'key:["statusLine","command"]',
      'key:["statusLine","type"]',
    ]);

    installAgent(paths("claude"), { replace: true });
    expect(readSettings()).toEqual({ statusLine: null });
    expect(readState(paths("claude")).settings).toEqual({ 'key:["statusLine"]': null });
    expect(installAgent(paths("claude")).settingsChanged).toBe(false);
  });

  it("keeps the unedited half of an object edited here when the vault turns it into a value", () => {
    profile("claude", "settings.json", JSON.stringify({ statusLine }));
    installAgent(paths("claude"));
    write(claudeSettings(), JSON.stringify({ statusLine: { ...statusLine, command: "mine.sh" } }));
    profile("claude", "settings.json", JSON.stringify({ statusLine: false }));
    installAgent(paths("claude"));
    expect(readSettings()).toEqual({ statusLine: { type: "command", command: "mine.sh" } });
  });

  it("turns a TOML table into a value with --replace, keeping the rest of the file", () => {
    const config = path.join(home("codex"), "config.toml");
    write(
      config,
      '# mine\nmodel = "m"\n\n[tui]\nstatus_line = ["model"]\n\n[tui.notices]\nshown = 1\n',
    );
    profile("codex", "config.toml", '[tui]\nstatus_line = ["model"]\n');
    installAgent(paths("codex"));
    profile("codex", "config.toml", "tui = false\n");

    const report = installAgent(paths("codex"));
    expect(report.settings.find((s) => s.id === 'key:["tui"]')?.action).toBe("conflict");
    expect(report.settingsChanged).toBe(false);

    installAgent(paths("codex"), { replace: true });
    const text = fs.readFileSync(config, "utf8");
    expect(parseToml(text)).toEqual({ model: "m", tui: false });
    expect(text).toContain("# mine");
    expect(installAgent(paths("codex")).settingsChanged).toBe(false);
  });

  it("keeps the record of a child deleted here while its object is in conflict", () => {
    profile("claude", "settings.json", JSON.stringify({ statusLine }));
    installAgent(paths("claude"));
    write(claudeSettings(), JSON.stringify({ statusLine: { type: "command" } }));
    profile("claude", "settings.json", JSON.stringify({ statusLine: null }));
    installAgent(paths("claude"));
    // The vault goes back to the object: the deletion made here still stands.
    profile("claude", "settings.json", JSON.stringify({ statusLine }));
    const report = installAgent(paths("claude"));
    expect(readSettings()).toEqual({ statusLine: { type: "command" } });
    expect(report.settings.find((s) => s.id === 'key:["statusLine","command"]')).toMatchObject({
      action: "conflict",
      deletedHere: true,
    });
  });

  it("removes arrays of tables and quoted sections under a TOML table it replaces", () => {
    const config = path.join(home("codex"), "config.toml");
    write(
      config,
      'model = "m"\n\n[tui]\nstatus_line = ["model"]\n\n[[tui.notices]]\nid = 1\n\n[tui."odd.name"]\nx = 2\n\n[other]\nkeep = true\n',
    );
    profile("codex", "config.toml", "tui = false\n");
    installAgent(paths("codex"), { replace: true });
    expect(parseToml(fs.readFileSync(config, "utf8"))).toEqual({
      model: "m",
      tui: false,
      other: { keep: true },
    });
  });

  it("replaces a TOML table whose file uses Windows line endings", () => {
    const config = path.join(home("codex"), "config.toml");
    write(config, 'model = "m"\r\n\r\n[tui]\r\nstatus_line = ["model"]\r\n');
    profile("codex", "config.toml", "tui = false\n");
    installAgent(paths("codex"), { replace: true });
    expect(parseToml(fs.readFileSync(config, "utf8"))).toEqual({ model: "m", tui: false });
  });

  it("never takes a bracketed line inside a value for a table it replaces", () => {
    const config = path.join(home("codex"), "config.toml");
    const other = { text: '["tui"]\n', grid: [["tui"]] };
    write(
      config,
      "[other]\ntext = '''\n[\"tui\"]\n'''\ngrid = [\n[\"tui\"],\n]\n\n[tui]\nstatus_line = [\"model\"]\n",
    );
    profile("codex", "config.toml", "tui = false\n");
    installAgent(paths("codex"), { replace: true });
    expect(parseToml(fs.readFileSync(config, "utf8"))).toEqual({ other, tui: false });
  });

  it("replaces a TOML table whose managed keys include an array of tables", () => {
    const config = path.join(home("codex"), "config.toml");
    const managed = '[tui]\nstatus_line = ["model"]\n\n[[tui.notices]]\nid = 1\n';
    write(config, `model = "m"\n\n${managed}`);
    profile("codex", "config.toml", managed);
    installAgent(paths("codex"));
    expect(Object.keys(readState(paths("codex")).settings)).toContain('key:["tui","notices"]');
    profile("codex", "config.toml", "tui = false\n");
    installAgent(paths("codex"), { replace: true });
    expect(parseToml(fs.readFileSync(config, "utf8"))).toEqual({ model: "m", tui: false });
  });

  it("refuses secret and database files in a skill whatever their case", () => {
    const h = home("claude");
    write(path.join(h, "skills/leaky/SKILL.md"), "x");
    for (const name of [".ENV", "prod.ENV", ".Env.local", "cache.DB", "store.SQLite", "HISTORY"]) {
      write(path.join(h, "skills/leaky", name), "secret");
      expect(() => saveToProfile(paths("claude"), vaultDir, ["skills/leaky"], []), name).toThrow(
        /secret, history/,
      );
      fs.rmSync(path.join(h, "skills/leaky", name));
    }
    expect(fs.existsSync(path.join(vaultDir, "agents/claude/skills/leaky"))).toBe(false);
  });

  it("refuses credentials, settings and history folders spelled with other capitals", () => {
    const cases: Array<["claude" | "codex" | "agy", string, RegExp]> = [
      ["claude", ".Credentials.json", /settings or credentials/],
      ["claude", "Settings.json", /settings or credentials/],
      ["claude", "SETTINGS.LOCAL.JSON", /settings or credentials/],
      ["codex", "Auth.json", /settings or credentials/],
      ["codex", "Config.toml", /settings or credentials/],
      ["agy", "Mcp_config.json", /settings or credentials/],
      ["claude", "Sessions/s.jsonl", /secret, history/],
      ["claude", "Projects/p/log.jsonl", /secret, history/],
      ["claude", "claude.md", /only by case; use CLAUDE\.md/],
      ["codex", "Skills/mine/SKILL.md", /only by case; use skills/],
    ];
    for (const [agent, rel, msg] of cases) {
      write(path.join(home(agent), rel), "{}");
      expect(() => saveToProfile(paths(agent), vaultDir, [rel], []), `${agent} ${rel}`).toThrow(
        msg,
      );
      expect(fs.lstatSync(path.join(home(agent), rel)).isSymbolicLink(), rel).toBe(false);
    }
    expect(fs.existsSync(path.join(vaultDir, "agents/claude/files"))).toBe(false);
  });

  it("refuses a vault file that would land on a reserved file or the instructions on a case-insensitive disk", () => {
    for (const [rel, msg] of [
      ["files/Settings.json", /settings or credentials/],
      ["files/.CREDENTIALS.json", /settings or credentials/],
      ["files/claude.md", /only by case/],
      ["files/Skills/x/SKILL.md", /only by case/],
    ] as const) {
      const file = profile("claude", rel, "{}");
      expect(() => installAgent(paths("claude"), { replace: true }), rel).toThrow(msg);
      fs.rmSync(file);
    }
  });
});
