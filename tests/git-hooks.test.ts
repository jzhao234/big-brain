import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type GitHooksPaths,
  gitHooksPaths,
  hasGitHooks,
  installGitHooks,
} from "../src/core/git-hooks.js";

let root: string;
let userHome: string;
let vaultDir: string;

function paths(env: Record<string, string> = {}): GitHooksPaths {
  return gitHooksPaths(vaultDir, "agents", {
    userHome,
    env: { XDG_STATE_HOME: path.join(root, "state"), ...env },
  });
}

/** git as the test user: HOME is the scratch home, so --global is its config, never the real one. */
function git(args: string[], cwd = root): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: userHome, GIT_CONFIG_NOSYSTEM: "1" },
  });
}

function globalHooksPath(): string | null {
  try {
    return git(["config", "--global", "--get", "core.hooksPath"]).trim();
  } catch {
    return null;
  }
}

function hook(name: string, text = "#!/bin/sh\nexit 0\n", mode = 0o755): string {
  const file = path.join(vaultDir, "agents", "git-hooks", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.chmodSync(file, mode);
  return file;
}

const hooksDir = () => path.join(userHome, ".config", "git", "hooks");

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bb-git-hooks-")));
  userHome = path.join(root, "home");
  vaultDir = path.join(root, "vault");
  fs.mkdirSync(userHome);
  fs.mkdirSync(vaultDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("installGitHooks", () => {
  it("plans nothing without a git-hooks folder", () => {
    expect(hasGitHooks(paths())).toBe(false);
    hook("pre-commit");
    expect(hasGitHooks(paths())).toBe(true);
  });

  it("links each hook, sets core.hooksPath, and git runs the hook in every repository", () => {
    const src = hook("pre-commit", "#!/bin/sh\necho blocked by the vault hook >&2\nexit 1\n");

    const report = installGitHooks(paths());

    expect(report.hooks.map((h) => [h.name, h.action])).toEqual([["pre-commit", "link"]]);
    expect(report.hooksPath).toMatchObject({ current: null, action: "set" });
    expect(fs.readlinkSync(path.join(hooksDir(), "pre-commit"))).toBe(src);
    expect(globalHooksPath()).toBe("~/.config/git/hooks");

    const repo = path.join(root, "repo");
    git(["init", "-q", repo]);
    fs.writeFileSync(path.join(repo, "a.txt"), "a");
    git(["add", "a.txt"], repo);
    let stderr = "";
    try {
      git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a"], repo);
    } catch (err) {
      stderr = String((err as { stderr?: string }).stderr);
    }
    expect(stderr).toContain("blocked by the vault hook");

    // A second run finds everything in place.
    const again = installGitHooks(paths());
    expect(again.hooks.map((h) => h.action)).toEqual(["none"]);
    expect(again.hooksPath.action).toBe("ok");
  });

  it("follows XDG_CONFIG_HOME, and writes the folder with ~/ only when it is under the home", () => {
    hook("pre-commit");
    const config = path.join(root, "xdg");
    const report = installGitHooks(paths({ XDG_CONFIG_HOME: config }));
    expect(report.hooksDir).toBe(path.join(config, "git", "hooks"));
    expect(globalHooksPath()).toBe(path.join(config, "git", "hooks"));
  });

  it("links into the folder core.hooksPath already names and leaves the setting alone", () => {
    hook("pre-commit");
    git(["config", "--global", "core.hooksPath", "~/my-hooks"]);

    const report = installGitHooks(paths());

    expect(report.hooksPath).toMatchObject({ current: "~/my-hooks", action: "ok" });
    expect(fs.lstatSync(path.join(userHome, "my-hooks", "pre-commit")).isSymbolicLink()).toBe(true);
    expect(globalHooksPath()).toBe("~/my-hooks");
  });

  it("refuses a relative core.hooksPath, which names a folder inside each repository", () => {
    hook("pre-commit");
    git(["config", "--global", "core.hooksPath", ".githooks"]);

    const report = installGitHooks(paths());

    expect(report.hooksDir).toBeNull();
    expect(report.hooksPath.action).toBe("conflict");
    expect(report.hooksPath.reason).toContain(".githooks");
    expect(fs.existsSync(hooksDir())).toBe(false);
  });

  it("reports an unmanaged hook in the way and replaces it only when asked, with a backup", () => {
    hook("pre-commit");
    fs.mkdirSync(hooksDir(), { recursive: true });
    fs.writeFileSync(path.join(hooksDir(), "pre-commit"), "#!/bin/sh\necho mine\n");

    const first = installGitHooks(paths());
    expect(first.hooks[0]).toMatchObject({ state: "occupied", action: "conflict" });
    expect(fs.lstatSync(path.join(hooksDir(), "pre-commit")).isSymbolicLink()).toBe(false);

    const second = installGitHooks(paths(), { replace: true });
    expect(second.hooks[0]?.action).toBe("replace");
    expect(fs.lstatSync(path.join(hooksDir(), "pre-commit")).isSymbolicLink()).toBe(true);
    expect(second.backupDir).not.toBeNull();
    expect(second.backupDir?.startsWith(path.join(root, "state"))).toBe(true);
    expect(
      fs.readFileSync(path.join(second.backupDir as string, "files", "pre-commit"), "utf8"),
    ).toBe("#!/bin/sh\necho mine\n");
  });

  it.skipIf(process.platform === "win32")(
    "reports a hook that is not executable and leaves core.hooksPath unset",
    () => {
      hook("pre-commit", "#!/bin/sh\nexit 0\n", 0o644);

      const report = installGitHooks(paths());

      expect(report.hooks[0]?.action).toBe("conflict");
      expect(report.hooks[0]?.reason).toContain("chmod +x");
      expect(report.hooksPath.action).toBe("skip");
      expect(globalHooksPath()).toBeNull();
    },
  );

  it("refuses names git would never run, folders, and symlinks", () => {
    hook("pre-commit.sh");
    expect(() => installGitHooks(paths())).toThrow(/not a git hook name/);
    fs.rmSync(path.join(vaultDir, "agents", "git-hooks"), { recursive: true });

    fs.mkdirSync(path.join(vaultDir, "agents", "git-hooks", "pre-push"), { recursive: true });
    expect(() => installGitHooks(paths())).toThrow(/not a file/);
    fs.rmSync(path.join(vaultDir, "agents", "git-hooks"), { recursive: true });

    const target = path.join(root, "elsewhere");
    fs.writeFileSync(target, "#!/bin/sh\n");
    fs.mkdirSync(path.join(vaultDir, "agents", "git-hooks"), { recursive: true });
    fs.symlinkSync(target, path.join(vaultDir, "agents", "git-hooks", "pre-commit"));
    expect(() => installGitHooks(paths())).toThrow(/Symlinks are not allowed/);
    expect(globalHooksPath()).toBeNull();
  });

  it("skips notes kept next to the hooks", () => {
    hook("pre-commit");
    fs.writeFileSync(path.join(vaultDir, "agents", "git-hooks", "README.md"), "# hooks");
    expect(installGitHooks(paths()).hooks.map((h) => h.name)).toEqual(["pre-commit"]);
  });

  it("dry-run plans without changing anything", () => {
    hook("pre-commit");
    const report = installGitHooks(paths(), { dryRun: true });
    expect(report.hooks[0]?.action).toBe("link");
    expect(report.hooksPath.action).toBe("set");
    expect(fs.existsSync(hooksDir())).toBe(false);
    expect(globalHooksPath()).toBeNull();
  });

  it("reports and prunes links whose vault hook was deleted", () => {
    hook("pre-commit");
    const gone = hook("pre-push");
    installGitHooks(paths());
    fs.rmSync(gone);

    expect(installGitHooks(paths()).stale).toEqual(["pre-push"]);
    expect(fs.lstatSync(path.join(hooksDir(), "pre-push")).isSymbolicLink()).toBe(true);

    const pruned = installGitHooks(paths(), { prune: true });
    expect(pruned.pruned).toEqual(["pre-push"]);
    expect(fs.lstatSync(path.join(hooksDir(), "pre-push"), { throwIfNoEntry: false })).toBe(
      undefined,
    );
    expect(fs.lstatSync(path.join(hooksDir(), "pre-commit")).isSymbolicLink()).toBe(true);
  });

  it("rolls back the links when a step fails midway", () => {
    hook("pre-commit");
    hook("pre-push");
    const symlink = fs.symlinkSync;
    vi.spyOn(fs, "symlinkSync").mockImplementation((target, dst) => {
      if (String(dst).endsWith("pre-push")) throw new Error("disk full");
      symlink(target, dst);
    });

    expect(() => installGitHooks(paths())).toThrow(/rolled back: disk full/);
    expect(fs.readdirSync(hooksDir())).toEqual([]);
    expect(globalHooksPath()).toBeNull();
  });
});
