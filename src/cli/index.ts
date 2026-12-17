#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import pc from "picocolors";
import {
  AGENTS,
  type AgentDef,
  agentPaths,
  agentStatus,
  getAgent,
  type InstallReport,
  installAgent,
  leafLabel,
  saveToProfile,
} from "../core/agents.js";
import {
  MAX_CONTEXT_CHARS,
  MIN_CONTEXT_CHARS,
  resolveVault,
  validMaxChars,
} from "../core/config.js";
import { hookOutput, sessionContext } from "../core/context.js";
import { getDailyNote, logToDaily } from "../core/daily.js";
import { formatWriteWarnings, runDoctor, writeWarnings } from "../core/doctor.js";
import {
  ADDON_MISSING,
  buildNotice,
  createEmbeddingProvider,
  embeddingsAddOnInstalled,
  hybridSearch,
  SemanticIndex,
} from "../core/embeddings.js";
import { parseFrontmatterAssignments } from "../core/frontmatter.js";
import {
  type GitHooksReport,
  gitHooksPaths,
  hasGitHooks,
  installGitHooks,
} from "../core/git-hooks.js";
import { DEFAULT_HISTORY, noteDiff, noteHistory, versionLine } from "../core/history.js";
import { importMem, MEM_DEFAULT_FOLDER } from "../core/import-mem.js";
import { recordNoteWrites } from "../core/note-writes.js";
import { renderOverview, vaultOverview } from "../core/overview.js";
import { createProject, listProjects, setProjectStatus } from "../core/projects.js";
import { relatedNotes } from "../core/related.js";
import { initVault } from "../core/scaffold.js";
import {
  applyRender,
  planRender,
  type RenderAction,
  type RenderItem,
  type RenderPlan,
} from "../core/skill-render.js";
import { defaultClaudeSkillsDir, installSkills } from "../core/skills.js";
import { addTask, completeTask, listTasks, type TaskStatus, updateTask } from "../core/tasks.js";
import type { TaskItem } from "../core/types.js";
import { LOOKBACK_MS, plainText, stopHookDecision, unloggedWork } from "../core/unlogged.js";
import { todayISO } from "../core/util.js";
import { Vault } from "../core/vault.js";
import { PACKAGE_NAME, VERSION } from "../core/version.js";
import {
  defaultSetupDeps,
  guiConfigSnippet,
  runSetup,
  type StepStatus,
  vaultEnvLine,
} from "./setup.js";

const program = new Command();

program
  .name("big-brain")
  .description("A plain-markdown second brain for humans and LLMs")
  .version(VERSION)
  .option(
    "--vault <dir>",
    "vault directory (default: $BIG_BRAIN_VAULT or nearest brain.config.json)",
  );

/**
 * Wrap a command that writes notes: after it runs, print to stderr what its
 * writes broke (a link to no note, a second "## Log"), as the MCP tools report.
 */
function writing<A extends unknown[]>(action: (...args: A) => void | Promise<void>) {
  return async (...args: A): Promise<void> => {
    const { writes } = await recordNoteWrites(() => action(...args));
    const warnings = formatWriteWarnings(writeWarnings(writes));
    if (warnings !== undefined) console.error(pc.yellow(warnings));
  };
}

function openVault(): Vault {
  const opts = program.opts<{ vault?: string }>();
  return new Vault(resolveVault(opts.vault));
}

function fail(err: unknown): never {
  console.error(pc.red(err instanceof Error ? err.message : String(err)));
  process.exit(1);
}

function taskLine(t: TaskItem): string {
  const box = t.done ? pc.green("[x]") : t.cancelled ? pc.dim("[-]") : "[ ]";
  const due = t.due ? pc.yellow(` 📅 ${t.due}`) : "";
  const prio = t.priority === "high" ? pc.red(" ⏫") : t.priority === "low" ? " 🔽" : "";
  return `${pc.dim(t.id)} ${box} ${t.text}${prio}${due} ${pc.dim(`(${t.noteTitle})`)}`;
}

function parseLimit(value: string): number {
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(`Invalid limit: ${value} (want a positive integer)`);
  }
  return limit;
}

const HOOK_STDIN_TIMEOUT_MS = 500;

/**
 * The JSON object a hook runner writes to stdin (Claude Code and Codex both
 * send one). Gives up quickly when stdin is a terminal, empty, or never
 * closes, since a hook must not hang.
 */
async function hookInput(): Promise<Record<string, unknown> | undefined> {
  if (process.stdin.isTTY) return undefined;
  const raw = await new Promise<string>((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(timer);
      // Destroyed, not paused: an open pipe that never ends would otherwise
      // keep the process alive after the context is printed.
      process.stdin.destroy();
      resolve(data);
    };
    const timer = setTimeout(done, HOOK_STDIN_TIMEOUT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
      if (data.length > 1_000_000) done();
    });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // not JSON
  }
  return undefined;
}

/** The `cwd` field of the hook's input, if it sent one. */
async function hookCwd(): Promise<string | undefined> {
  const cwd = (await hookInput())?.cwd;
  return typeof cwd === "string" && cwd !== "" ? cwd : undefined;
}

program
  .command("init [dir]")
  .description("scaffold a new vault (folders, templates, starter notes)")
  .option("--name <name>", "vault display name")
  .option("--force", "overwrite existing files")
  .action((dir: string | undefined, opts: { name?: string; force?: boolean }) => {
    try {
      // `--vault` is a root option, so `big-brain init --vault ~/brain` parses;
      // honor it rather than scaffolding into the current directory.
      const vaultOpt = program.opts<{ vault?: string }>().vault;
      if (dir && vaultOpt && path.resolve(dir) !== path.resolve(vaultOpt)) {
        throw new Error(`Give the vault folder once: init ${dir} or --vault ${vaultOpt}, not both`);
      }
      const result = initVault(dir ?? vaultOpt ?? ".", opts);
      console.log(pc.green(`Vault ready at ${result.dir}`));
      for (const f of result.written) console.log(`  ${pc.green("+")} ${f}`);
      for (const f of result.skipped) console.log(`  ${pc.dim(`= ${f} (kept existing)`)}`);
      console.log(
        `\nNext: ${pc.bold("big-brain status")} in that directory, or wire up the MCP server (see README).`,
      );
    } catch (err) {
      fail(err);
    }
  });

program
  .command("status")
  .description("overview: active projects, due tasks, inbox, recent notes")
  .action(() => {
    try {
      console.log(renderOverview(vaultOverview(openVault())));
    } catch (err) {
      fail(err);
    }
  });

program
  .command("search <query...>")
  .description("search notes: full-text, plus semantic matches where its add-on is installed")
  .option("-t, --type <type>", "note type filter")
  .option("--tag <tag>", "tag filter")
  .option("-f, --folder <folder>", "folder prefix filter")
  .option("-s, --status <status>", "frontmatter status filter")
  .option("--since <date>", "only notes changed on or after this date (YYYY-MM-DD)")
  .option("--until <date>", "only notes changed on or before this date (YYYY-MM-DD)")
  .option("-n, --limit <n>", "max results", "20")
  .option("--lexical", "full-text only (skip semantic fusion even if enabled)")
  .option("--json", "JSON output")
  .action(async (words: string[], opts: Record<string, string | boolean>) => {
    try {
      const vault = openVault();
      const searchOpts = {
        type: opts.type as string | undefined,
        tag: opts.tag as string | undefined,
        folder: opts.folder as string | undefined,
        status: opts.status as string | undefined,
        since: opts.since as string | undefined,
        until: opts.until as string | undefined,
        limit: parseLimit(String(opts.limit)),
      };
      const query = words.join(" ");
      const results = opts.lexical
        ? vault.search(query, searchOpts)
        : await hybridSearch(vault, query, searchOpts);
      if (opts.json) return console.log(JSON.stringify(results, null, 2));
      if (results.length === 0) return console.log(pc.dim("No matches."));
      for (const r of results) {
        const sem = r.matches.includes("semantic") ? pc.cyan(" ~") : "";
        console.log(`${pc.bold(r.title)}${sem} ${pc.dim(`(${r.type}) ${r.path}`)}`);
        if (r.excerpt) console.log(`  ${pc.dim(r.excerpt.slice(0, 120))}`);
      }
    } catch (err) {
      fail(err);
    }
  });

program
  .command("related <ref...>")
  .description("notes related to a note (links, shared tags, mentions, semantic)")
  .option("-n, --limit <n>", "max results", "8")
  .option("--json", "JSON output")
  .action(async (refWords: string[], opts: { limit: string; json?: boolean }) => {
    try {
      const vault = openVault();
      const results = await relatedNotes(vault, refWords.join(" "), {
        limit: parseLimit(opts.limit),
      });
      if (opts.json) return console.log(JSON.stringify(results, null, 2));
      if (results.length === 0) return console.log(pc.dim("No related notes found."));
      for (const r of results) {
        console.log(`${pc.bold(r.title)} ${pc.dim(`(${r.type}) ${r.path}`)}`);
        console.log(`  ${pc.dim(r.reasons.join(" · "))}`);
      }
    } catch (err) {
      fail(err);
    }
  });

program
  .command("index")
  .description("build/refresh the local semantic index (requires embeddings.enabled)")
  .option("--rebuild", "discard and re-embed everything")
  .option("--status", "show index status only")
  .action(async (opts: { rebuild?: boolean; status?: boolean }) => {
    try {
      if (opts.status && opts.rebuild) {
        throw new Error("Cannot combine --status with --rebuild");
      }
      const vault = openVault();
      if (!vault.config.embeddings.enabled) {
        return console.log(
          pc.yellow(
            'Embeddings are off. Enable with "embeddings": { "enabled": true } in brain.config.json.',
          ),
        );
      }
      const installed = embeddingsAddOnInstalled();
      if (opts.status) {
        const index = new SemanticIndex(vault.dir, vault.config.embeddings.model);
        const s = index.status();
        const stale = index.stale(vault.notes(true)).length;
        console.log(
          `model ${s.model} · ${s.notes} notes · ${s.chunks} chunks · ${(s.sizeBytes / 1024).toFixed(0)}KB · ${stale} stale`,
        );
        if (!installed) console.log(pc.yellow(ADDON_MISSING));
        return;
      }
      // Not an error: search works without it, so say what to install.
      if (!installed) return console.log(pc.yellow(ADDON_MISSING));
      const provider = await createEmbeddingProvider(vault.config.embeddings);
      if (opts.rebuild) {
        const { INDEX_DIR, INDEX_FILE } = await import("../core/embeddings.js");
        const { assertInside } = await import("../core/write.js");
        const { rmSync } = await import("node:fs");
        const file = path.join(vault.dir, INDEX_DIR, INDEX_FILE);
        // The cache folder can be a symlink; never delete outside the vault.
        assertInside(vault.dir, file);
        rmSync(file, { force: true });
      }
      const index = new SemanticIndex(vault.dir, provider.id);
      const embedded = await index.ensure(vault.notes(true), provider, buildNotice);
      const s = index.status();
      console.log(
        pc.green(
          `Indexed ${embedded} changed note${embedded === 1 ? "" : "s"} (${s.notes} total, ${s.chunks} chunks, ${(s.sizeBytes / 1024).toFixed(0)}KB).`,
        ),
      );
    } catch (err) {
      fail(err);
    }
  });

program
  .command("show <ref...>")
  .description("print a note (by path, title, or alias)")
  .action((refWords: string[]) => {
    try {
      const vault = openVault();
      const note = vault.get(refWords.join(" "));
      if (!note) fail(new Error(`Note not found: ${refWords.join(" ")}`));
      console.log(pc.dim(`# ${note.path}`));
      console.log(note.raw.trimEnd());
    } catch (err) {
      fail(err);
    }
  });

program
  .command("new <title...>")
  .description("create a note")
  .option(
    "-t, --type <type>",
    "note type; note|project|person|reference|area pick the folder, others default to notes/",
    "note",
  )
  .option("-f, --folder <folder>", "vault-relative folder (overrides the type's folder)")
  .option("--tags <tags>", "comma-separated tags")
  .option("-b, --body <body>", "initial markdown body")
  .action(
    writing(
      (
        titleWords: string[],
        opts: { type: string; folder?: string; tags?: string; body?: string },
      ) => {
        try {
          const vault = openVault();
          const note = vault.createNote({
            title: titleWords.join(" "),
            type: opts.type,
            folder: opts.folder,
            tags: opts.tags
              ?.split(",")
              .map((t) => t.trim())
              .filter(Boolean),
            body: opts.body,
          });
          console.log(pc.green(`Created ${note.path}`));
        } catch (err) {
          fail(err);
        }
      },
    ),
  );

program
  .command("capture <text...>")
  .description("quick-capture into the inbox")
  .action(
    writing((words: string[]) => {
      try {
        const vault = openVault();
        const body = words.join(" ");
        const note = vault.createNote({
          title: `${todayISO()} ${body.slice(0, 60)}`,
          type: "inbox",
          folder: vault.config.folders.inbox,
          body,
          unique: true,
        });
        console.log(pc.green(`Captured to ${note.path}`));
      } catch (err) {
        fail(err);
      }
    }),
  );

program
  .command("append <ref> <text...>")
  .description(
    'append markdown to a note (quote a multi-word note name; put -- before text that starts with "-")',
  )
  .option("-H, --heading <heading>", "section to append under, e.g. Log (created if missing)")
  .action(
    writing((ref: string, words: string[], opts: { heading?: string }) => {
      try {
        const vault = openVault();
        const note = vault.appendToNote(ref, words.join(" "), opts.heading);
        console.log(
          pc.green(`Appended to ${note.path}${opts.heading ? ` under '${opts.heading}'` : ""}`),
        );
      } catch (err) {
        fail(err);
      }
    }),
  );

program
  .command("edit <ref>")
  .description("replace an exact passage of a note's body (it must match once unless --all)")
  .requiredOption("--old <text>", "the exact passage to replace")
  .requiredOption("--new <text>", "the text to put in its place ('' deletes it)")
  .option("--all", "replace every occurrence")
  .action(
    writing((ref: string, opts: { old: string; new: string; all?: boolean }) => {
      try {
        const vault = openVault();
        const { note, replacements } = vault.editNote(ref, opts.old, opts.new, opts.all);
        console.log(
          pc.green(
            `Edited ${note.path} (${replacements} replacement${replacements === 1 ? "" : "s"})`,
          ),
        );
      } catch (err) {
        fail(err);
      }
    }),
  );

program
  .command("frontmatter <ref> <assignments...>")
  .description("set frontmatter keys: key=value (read as YAML); key=null removes the key")
  .action(
    writing((ref: string, assignments: string[]) => {
      try {
        const updates = parseFrontmatterAssignments(assignments);
        const vault = openVault();
        const note = vault.updateFrontmatter(ref, updates);
        const set = Object.keys(updates).filter((k) => updates[k] !== null);
        const removed = Object.keys(updates).filter((k) => updates[k] === null);
        const parts = [
          set.length ? `set ${set.join(", ")}` : "",
          removed.length ? `removed ${removed.join(", ")}` : "",
        ].filter(Boolean);
        console.log(pc.green(`Updated frontmatter of ${note.path} (${parts.join("; ")})`));
      } catch (err) {
        fail(err);
      }
    }),
  );

program
  .command("archive <ref...>")
  .description("move a note into the archive folder (the non-destructive alternative to deleting)")
  .action((refWords: string[]) => {
    try {
      const vault = openVault();
      const ref = refWords.join(" ");
      const existing = vault.get(ref);
      if (existing?.archived) return console.log(pc.dim(`Already archived: ${existing.path}`));
      const note = vault.archiveNote(ref);
      console.log(pc.green(`Archived to ${note.path}`));
    } catch (err) {
      fail(err);
    }
  });

program
  .command("daily")
  .description("open info for today's daily note (creates it if missing)")
  .option("-d, --date <date>", "YYYY-MM-DD (default today)")
  .option("-l, --log <text>", "append a timestamped Log entry instead")
  .action(
    writing((opts: { date?: string; log?: string }) => {
      try {
        const vault = openVault();
        if (opts.log) {
          const note = logToDaily(vault, opts.log, opts.date);
          return console.log(pc.green(`Logged to ${note.path}`));
        }
        const note = getDailyNote(vault, opts.date);
        console.log(pc.dim(`# ${note.path}`));
        console.log(note.raw.trimEnd());
      } catch (err) {
        fail(err);
      }
    }),
  );

program
  .command("tasks")
  .description("list open tasks (due-date order)")
  .option("-a, --all", "include completed tasks")
  .option("--done", "only completed tasks")
  .option("-p, --project <ref>", "only tasks in this project")
  .option("--due-by <date>", "due on or before YYYY-MM-DD")
  .option("-t, --tag <tag>", "only tasks with this #tag")
  .option("--json", "JSON output")
  .action(
    (opts: {
      all?: boolean;
      done?: boolean;
      project?: string;
      dueBy?: string;
      tag?: string;
      json?: boolean;
    }) => {
      try {
        const vault = openVault();
        const tasks = listTasks(vault, {
          status: opts.done ? "done" : opts.all ? "all" : "open",
          project: opts.project,
          dueBy: opts.dueBy,
          tag: opts.tag,
        });
        if (opts.json) return console.log(JSON.stringify(tasks, null, 2));
        if (tasks.length === 0) return console.log(pc.dim("No tasks."));
        for (const t of tasks) console.log(taskLine(t));
      } catch (err) {
        fail(err);
      }
    },
  );

const task = program.command("task").description("add, update, or complete tasks");

task
  .command("add <text...>")
  .description("add a task (to a project with -n, else today's daily note)")
  .option("-n, --note <ref>", "project/note to attach to")
  .option("-d, --due <date>", "YYYY-MM-DD")
  .option("-p, --priority <p>", "high|low")
  .action(
    writing((words: string[], opts: { note?: string; due?: string; priority?: string }) => {
      try {
        if (opts.priority !== undefined && opts.priority !== "high" && opts.priority !== "low") {
          throw new Error(`Invalid task priority: ${opts.priority} (want high or low)`);
        }
        const vault = openVault();
        const t = addTask(vault, {
          text: words.join(" "),
          note: opts.note,
          due: opts.due,
          priority: opts.priority === "high" || opts.priority === "low" ? opts.priority : undefined,
        });
        console.log(pc.green(`Added ${t.id} to ${t.file}`));
      } catch (err) {
        fail(err);
      }
    }),
  );

task
  .command("done <task...>")
  .description("complete a task by id or unique text fragment")
  .action(
    writing((words: string[]) => {
      try {
        const vault = openVault();
        const result = completeTask(vault, words.join(" "));
        console.log(pc.green(`Done: ${result.task.text} (${result.file})`));
      } catch (err) {
        fail(err);
      }
    }),
  );

task
  .command("update <task...>")
  .description("update a task by id or unique text fragment")
  .option("--text <text>", "replace the task description")
  .option("--due <date|none>", "YYYY-MM-DD, or 'none' to clear")
  .option("--priority <priority>", "high|low|normal")
  .option("--status <status>", "open|done|cancelled")
  .action(
    writing(
      (
        words: string[],
        opts: { text?: string; due?: string; priority?: string; status?: string },
      ) => {
        try {
          if (opts.priority !== undefined && !["high", "low", "normal"].includes(opts.priority)) {
            throw new Error(`Invalid task priority: ${opts.priority} (want high, low, or normal)`);
          }
          if (opts.status !== undefined && !["open", "done", "cancelled"].includes(opts.status)) {
            throw new Error(`Invalid task status: ${opts.status} (want open, done, or cancelled)`);
          }
          const vault = openVault();
          const priority =
            opts.priority === "high" || opts.priority === "low"
              ? opts.priority
              : opts.priority === "normal"
                ? null
                : undefined;
          const result = updateTask(vault, words.join(" "), {
            text: opts.text,
            due:
              opts.due === undefined
                ? undefined
                : opts.due.toLowerCase() === "none"
                  ? null
                  : opts.due,
            priority,
            status: opts.status as TaskStatus | undefined,
          });
          const renamed = result.task.id === result.previousId ? "" : ` (new id ${result.task.id})`;
          console.log(
            pc.green(`Updated task${renamed} in ${result.file}: ${result.task.raw.trim()}`),
          );
        } catch (err) {
          fail(err);
        }
      },
    ),
  );

program
  .command("projects")
  .description("list projects")
  .option("-s, --status <status>", "idea|active|paused|done|dropped")
  .option("--json", "JSON output")
  .action((opts: { status?: string; json?: boolean }) => {
    try {
      const vault = openVault();
      const projects = listProjects(vault, { status: opts.status });
      if (opts.json) return console.log(JSON.stringify(projects, null, 2));
      if (projects.length === 0) return console.log(pc.dim("No projects."));
      for (const p of projects) {
        const badge =
          p.status === "active"
            ? pc.green(p.status)
            : p.status === "done"
              ? pc.dim(p.status)
              : pc.yellow(p.status);
        console.log(
          `${pc.bold(p.title)} [${badge}] ${pc.dim(`${p.openTasks} open`)} ${pc.dim(p.path)}`,
        );
        if (p.nextTasks[0]) console.log(`  next: ${p.nextTasks[0].text}`);
      }
    } catch (err) {
      fail(err);
    }
  });

const project = program.command("project").description("create projects, change status");

project
  .command("new <title...>")
  .description("create a project")
  .option("-g, --goal <goal>", "definition of done")
  .option("-a, --area <area>", "life/work area")
  .option("-f, --folder <folder>", "vault-relative folder (default: folders.projects)")
  .option("-d, --due <date>", "YYYY-MM-DD")
  .action(
    writing(
      (words: string[], opts: { goal?: string; area?: string; folder?: string; due?: string }) => {
        try {
          const vault = openVault();
          const note = createProject(vault, { title: words.join(" "), ...opts });
          console.log(pc.green(`Created project ${note.path}`));
        } catch (err) {
          fail(err);
        }
      },
    ),
  );

project
  .command("status <ref> <status>")
  .description("set project status (idea|active|paused|done|dropped)")
  .action(
    writing((ref: string, status: string) => {
      try {
        const vault = openVault();
        const note = setProjectStatus(vault, ref, status);
        console.log(pc.green(`${note.title} → ${status}`));
      } catch (err) {
        fail(err);
      }
    }),
  );

program
  .command("links <ref...>")
  .description("show a note's outgoing links and backlinks")
  .action((refWords: string[]) => {
    try {
      const vault = openVault();
      const ref = refWords.join(" ");
      const note = vault.get(ref);
      if (!note) fail(new Error(`Note not found: ${ref}`));
      console.log(pc.bold(`→ outgoing from ${note.path}`));
      if (note.links.length === 0) console.log(pc.dim("  (none)"));
      for (const l of note.links) {
        const resolved = vault.resolveLink(l);
        console.log(`  [[${l.target}]] ${resolved ? pc.dim(resolved.path) : pc.red("(broken)")}`);
      }
      const backlinks = vault.backlinks(note.path);
      console.log(pc.bold("← backlinks"));
      if (backlinks.length === 0) console.log(pc.dim("  (none)"));
      for (const b of backlinks) console.log(`  ${b.title} ${pc.dim(b.path)}`);
    } catch (err) {
      fail(err);
    }
  });

program
  .command("history <ref...>")
  .description("list the commits that changed a note, newest first (follows moves)")
  .option("-n, --limit <n>", "how many commits", String(DEFAULT_HISTORY))
  .option("--json", "print JSON")
  .action((refWords: string[], opts: { limit: string; json?: boolean }) => {
    try {
      const history = noteHistory(openVault(), refWords.join(" "), parseLimit(opts.limit));
      if (opts.json) {
        console.log(JSON.stringify({ ...history, note: history.note.path }, null, 2));
        return;
      }
      console.log(pc.bold(`History of ${history.note.path}`));
      if (history.uncommitted) console.log(pc.yellow("  (uncommitted changes on disk)"));
      if (history.versions.length === 0) console.log(pc.dim("  (no commits yet)"));
      for (const v of history.versions) console.log(`  ${versionLine(v)}`);
    } catch (err) {
      fail(err);
    }
  });

program
  .command("diff <ref...>")
  .description(
    "show what a commit changed in a note (default: its latest), or all changes --since one",
  )
  .option("--commit <hash>", "a commit from `big-brain history`: show what it changed")
  .option("--since <hash>", "a commit from `big-brain history`: show what changed after it")
  .action((refWords: string[], opts: { commit?: string; since?: string }) => {
    try {
      const result = noteDiff(openVault(), refWords.join(" "), opts);
      const label = result.mode === "since" ? "Changes since" : "Change in";
      console.error(pc.bold(`${label} ${versionLine(result.version)}`));
      process.stdout.write(result.diff.trim() === "" ? "(no differences)\n" : result.diff);
      if (result.truncated) console.error(pc.yellow("… (diff cut to fit)"));
    } catch (err) {
      fail(err);
    }
  });

program
  .command("revert <ref...>")
  .description("put a note back as it was right after a commit, as a new commit")
  .requiredOption("--to <hash>", "a commit from `big-brain history`")
  .action(
    writing((refWords: string[], opts: { to: string }) => {
      try {
        const { note, version, committed } = openVault().revertNote(refWords.join(" "), opts.to);
        console.log(pc.green(`Reverted ${note.path} to ${versionLine(version)}`));
        if (!committed)
          console.log(pc.yellow("Not committed: git.autoCommit is off or the commit failed"));
      } catch (err) {
        fail(err);
      }
    }),
  );

program
  .command("tags")
  .description("list tags with usage counts")
  .action(() => {
    try {
      for (const { tag, count } of openVault().tags()) {
        console.log(`${pc.bold(`#${tag}`)} ${pc.dim(String(count))}`);
      }
    } catch (err) {
      fail(err);
    }
  });

const importCmd = program.command("import").description("bring notes in from other apps");

importCmd
  .command("mem <export>")
  .description("import a Mem (mem.ai) export: the unzipped folder, or its older export.json")
  .option("--folder <folder>", "vault folder for the notes", MEM_DEFAULT_FOLDER)
  .option("--dry-run", "show what would be imported without writing anything")
  .option("--json", "JSON output")
  .action(
    writing((source: string, opts: { folder: string; dryRun?: boolean; json?: boolean }) => {
      try {
        // Progress for a large import, on a terminal only.
        const tty = process.stderr.isTTY && !opts.json;
        let shown = 0;
        const result = importMem(openVault(), source, {
          folder: opts.folder,
          dryRun: opts.dryRun,
          onProgress: (done, total) => {
            if (!tty || total < 200 || (done - shown < 100 && done !== total)) return;
            shown = done;
            process.stderr.write(
              `\r  writing ${done}/${total} files…${done === total ? "\n" : ""}`,
            );
          },
        });
        if (opts.json) return console.log(JSON.stringify(result, null, 2));
        const count = (items: { status: string }[], status: string) =>
          items.filter((i) => i.status === status).length;
        const verb = result.dryRun ? "to add" : "added";
        console.log(
          pc.bold(
            `Mem import into ${result.folder}${result.dryRun ? " (dry run, nothing written)" : ""}`,
          ),
        );
        console.log(
          `  notes: ${count(result.notes, "add")} ${verb}, ${count(result.notes, "exists")} already there`,
        );
        console.log(
          `  attachments: ${count(result.attachments, "add")} ${verb}, ${count(result.attachments, "exists")} already there`,
        );
        if (result.collections.length > 0) {
          console.log(`  collections as tags: ${result.collections.map((t) => `#${t}`).join(" ")}`);
        }
        if (result.renamed > 0) {
          console.log(
            `  renamed to keep names unique: ${result.renamed} (" (Mem)" or a number; Mem's title is kept as mem_title)`,
          );
        }
        if (result.report) {
          console.log(pc.yellow(`  Mem listed what it couldn't export in ${result.report}`));
        }
        if (result.unresolvedLinks.length > 0) {
          console.log(
            pc.yellow(
              `  links kept as written (target not in the export): ${result.unresolvedLinks.length}`,
            ),
          );
          for (const l of result.unresolvedLinks.slice(0, 10)) console.log(pc.dim(`    ${l}`));
        }
        if (result.skipped.length > 0) {
          console.log(
            pc.yellow(`  not imported or imported with a caveat: ${result.skipped.length}`),
          );
          for (const l of result.skipped.slice(0, 10)) console.log(pc.dim(`    ${l}`));
        }
        const more = result.unresolvedLinks.length > 10 || result.skipped.length > 10;
        console.log(
          pc.dim(
            `${more ? "  --json lists everything. " : "  "}${result.dryRun ? "Run it again without --dry-run to import." : "Next: big-brain doctor checks the vault, and big-brain index builds semantic search."}`,
          ),
        );
      } catch (err) {
        fail(err);
      }
    }),
  );

program
  .command("doctor")
  .description("lint the vault (broken links, stale projects, overdue tasks…)")
  .option("--json", "JSON output")
  .action((opts: { json?: boolean }) => {
    try {
      const findings = runDoctor(openVault());
      if (opts.json) return console.log(JSON.stringify(findings, null, 2));
      if (findings.length === 0) return console.log(pc.green("Vault is healthy — no findings."));
      for (const f of findings) {
        const sev =
          f.severity === "error"
            ? pc.red(f.severity)
            : f.severity === "warning"
              ? pc.yellow(f.severity)
              : pc.dim(f.severity);
        console.log(
          `${sev} ${pc.bold(f.rule)}${f.path ? pc.dim(` ${f.path}`) : ""}\n  ${f.message}`,
        );
      }
      const errors = findings.filter((f) => f.severity === "error").length;
      process.exitCode = errors > 0 ? 1 : 0;
    } catch (err) {
      fail(err);
    }
  });

program
  .command("context")
  .description(
    "print what an agent should know about a directory (the note owning its repo, or a fallback) for session-start hooks",
  )
  .option("--cwd <dir>", "directory to describe (default: the hook's cwd, else the current one)")
  .option("--format <format>", "text, or a hook format: claude | codex | agy", "text")
  .option("--max-chars <n>", "size cap in characters (default: context.maxChars, 4000)")
  .option("--json", "JSON output (source, repo, note, text)")
  .action(async (opts: { cwd?: string; format: string; maxChars?: string; json?: boolean }) => {
    const formats = ["text", "claude", "codex", "agy"] as const;
    const format = formats.find((f) => f === opts.format);
    if (format === undefined) fail(`Unknown --format ${opts.format} (want ${formats.join(", ")})`);
    // Parsed here rather than by commander, so a bad value in a hook command
    // is reported without failing the session.
    const maxChars = (): number | undefined => {
      if (opts.maxChars === undefined) return undefined;
      const n = Number(opts.maxChars);
      if (!validMaxChars(n)) {
        throw new Error(
          `Invalid --max-chars ${opts.maxChars} (want a whole number from ${MIN_CONTEXT_CHARS} to ${MAX_CONTEXT_CHARS})`,
        );
      }
      return n;
    };
    if (format === "text") {
      try {
        const result = sessionContext(openVault(), {
          cwd: opts.cwd ?? process.cwd(),
          maxChars: maxChars(),
        });
        console.log(opts.json ? JSON.stringify(result, null, 2) : result.text);
      } catch (err) {
        fail(err);
      }
      return;
    }
    // A session-start hook must never block or break the session: on any
    // problem, say why on stderr, print nothing, and exit 0.
    try {
      const cap = maxChars();
      const cwd = opts.cwd ?? (await hookCwd()) ?? process.cwd();
      const result = sessionContext(openVault(), { cwd, maxChars: cap });
      console.log(hookOutput(format, result.text));
    } catch (err) {
      console.error(`big-brain context: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

program
  .command("unlogged")
  .description(
    "commits in this repository that the vault hasn't recorded; --format claude runs as a Stop hook",
  )
  .option("--cwd <dir>", "repository directory (default: the current one)")
  .option(
    "--since <time>",
    "only commits after this time, e.g. 2026-12-09T09:00 (default: the last day)",
  )
  .option(
    "--format <format>",
    "text, json, or claude (a Claude Code Stop hook that reminds the agent once per batch of commits)",
    "text",
  )
  .action(async (opts: { cwd?: string; since?: string; format: string }) => {
    if (opts.format === "claude") {
      // A Stop hook must never break or stall the agent: any problem means
      // "let it stop", reported on stderr only.
      const decision = stopHookDecision((await hookInput()) ?? {}, openVault);
      if (decision) console.log(decision);
      return;
    }
    if (opts.format !== "text" && opts.format !== "json") {
      fail(`Unknown --format ${opts.format} (want text, json or claude)`);
    }
    try {
      const now = new Date();
      const since = opts.since ? new Date(opts.since) : new Date(now.getTime() - LOOKBACK_MS);
      if (Number.isNaN(since.getTime())) throw new Error(`Invalid --since: ${opts.since}`);
      const work = unloggedWork(openVault(), { cwd: opts.cwd ?? process.cwd(), since, now });
      if (opts.format === "json") {
        console.log(
          JSON.stringify(
            work
              ? { ...work, note: work.note?.path, owners: work.owners?.map((o) => o.path) }
              : null,
            null,
            2,
          ),
        );
        return;
      }
      if (!work)
        return console.log(
          pc.dim("Nothing unlogged: no new commits since the record last changed."),
        );
      const where = work.note
        ? `${work.note.title} (${work.note.path})`
        : work.owners
          ? `${work.daily} and the notes that list it (${work.owners.map((o) => o.path).join(", ")})`
          : `${work.daily} (no owning note)`;
      console.log(pc.bold(`${work.commits.length} commit(s) in ${work.repo} newer than ${where}:`));
      for (const c of work.commits) {
        console.log(`  ${pc.dim(c.hash.slice(0, 7))} ${plainText(c.subject)}`);
      }
    } catch (err) {
      fail(err);
    }
  });

program
  .command("install-skills")
  .description("install the brain/capture/weekly skills into Claude Code (~/.claude/skills)")
  .option("--dir <dir>", "target skills directory", defaultClaudeSkillsDir())
  .option("--force", "overwrite skills that already exist")
  .action((opts: { dir: string; force?: boolean }) => {
    try {
      const result = installSkills(opts.dir, { force: opts.force });
      console.log(pc.green(`Skills → ${result.targetDir}`));
      for (const s of result.installed) console.log(`  ${pc.green("+")} /${s}`);
      for (const s of result.skipped)
        console.log(pc.dim(`  = /${s} (kept existing; --force to replace)`));
      console.log(pc.dim("\nRestart Claude Code (or start a new session) to pick them up."));
    } catch (err) {
      fail(err);
    }
  });

const SETUP_MARKS: Record<StepStatus, string> = {
  done: pc.green("+"),
  kept: pc.dim("="),
  skipped: pc.dim("-"),
  failed: pc.red("!"),
  planned: pc.yellow("~"),
};

program
  .command("setup [dir]")
  .description(
    "one-step setup: install, create or adopt a vault (default ~/brain), connect Claude Code, Codex, and Antigravity",
  )
  .option("--name <name>", "display name for a new vault")
  .option("--no-global", "when run through npx, don't install globally; clients launch it with npx")
  .option("--no-claude", "don't register with Claude Code")
  .option("--no-codex", "don't register with Codex")
  .option("--no-agy", "don't register with Antigravity (agy)")
  .option("--adopt", "use a folder that looks like a code project as the vault anyway")
  .option("--dry-run", "show what would happen without changing anything")
  .action(
    (
      dir: string | undefined,
      opts: {
        name?: string;
        global: boolean;
        claude: boolean;
        codex: boolean;
        agy: boolean;
        adopt?: boolean;
        dryRun?: boolean;
      },
    ) => {
      try {
        const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
        const deps = defaultSetupDeps(packageRoot);
        const result = runSetup(
          { ...opts, dir: dir ?? program.opts<{ vault?: string }>().vault },
          deps,
        );
        console.log(pc.bold(opts.dryRun ? "big-brain setup (dry run)" : "big-brain setup"));
        for (const s of result.steps) {
          console.log(`  ${SETUP_MARKS[s.status]} ${pc.bold(s.step)}: ${s.detail}`);
        }
        const snippet = guiConfigSnippet(result);
        if (snippet) {
          console.log(
            `\nClaude Desktop, Cursor, and other MCP apps: add this to their MCP config file.\n${snippet}`,
          );
          console.log(
            pc.dim(
              "(These are absolute paths. If you switch Node versions, update them, and re-register\n" +
                " Claude Code, Codex, or Antigravity with `<claude|codex|agy> mcp remove big-brain`\n" +
                " followed by setup again.)",
            ),
          );
        } else {
          console.log(
            `\nNo config printed for Claude Desktop or Cursor: they start apps without your shell's PATH,\nso they need a global install. Run ${pc.bold(`npm install -g ${PACKAGE_NAME}`)} and then setup again.`,
          );
        }
        console.log(
          `\nSo \`big-brain\` commands find this vault from any folder, add this to your shell profile:\n  ${vaultEnvLine(result.vault, process.platform)}`,
        );
        if (!opts.dryRun) {
          console.log(
            `\nNext: restart Claude Code, Codex, or Antigravity and ask ${pc.bold('"what am I working on?"')}`,
          );
        }
        if (result.steps.some((s) => s.status === "failed")) process.exitCode = 1;
      } catch (err) {
        fail(err);
      }
    },
  );

// --- agents: each coding agent's setup, kept in the vault -------------------

const LINK_MARKS: Record<string, string> = {
  none: pc.green("✓"),
  keep: pc.dim("="),
  link: pc.green("+"),
  copy: pc.green("+"),
  update: pc.green("~"),
  replace: pc.yellow("~"),
  conflict: pc.red("!"),
};

const SETTING_MARKS: Record<string, string> = {
  ok: pc.green("✓"),
  add: pc.green("+"),
  update: pc.yellow("↻"),
  remove: pc.yellow("−"),
  conflict: pc.red("!"),
  "edited-kept": pc.dim("="),
  forget: pc.dim("·"),
};

function agentsFor(names: string[], vaultDir: string, agentsFolder: string): AgentDef[] {
  if (names.length > 0) return names.map(getAgent);
  return AGENTS.filter((a) => fs.existsSync(path.join(vaultDir, agentsFolder, a.name)));
}

function tilde(p: string): string {
  const home = os.homedir();
  return p === home || p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
}

function printAgentReport(report: InstallReport, verbose: boolean): number {
  const p = report.paths;
  let problems = 0;
  let shown = 0;
  console.log(pc.bold(`${p.agent.label} ${pc.dim(`(${tilde(p.home)})`)}`));
  for (const l of report.links) {
    if (l.action === "conflict") problems++;
    if (!verbose && (l.action === "none" || l.action === "keep") && l.state !== "copy-differs")
      continue;
    shown++;
    const what =
      l.action === "conflict" && l.reason
        ? `${l.entry.rel}: ${l.reason}; fix that by hand (--replace never changes parent folders)`
        : l.action === "conflict"
          ? `${l.entry.rel}: ${l.state === "other-link" ? "a link to somewhere else" : "an unmanaged file"} is in the way (--replace backs it up and links the vault's)`
          : l.action === "replace"
            ? `${l.entry.rel}: back up what's there, then ${l.entry.kind === "bundled-skill" ? "copy big-brain's version" : "link"}`
            : l.action === "update"
              ? `${l.entry.rel}: unedited copy of an older big-brain version; update it to this one`
              : l.entry.kind === "bundled-skill" && l.state === "copy-differs"
                ? `${l.entry.rel}: kept (edited here, or copied before big-brain recorded its copies; --replace backs it up and copies big-brain's version)`
                : `${l.entry.rel}${l.entry.kind === "bundled-skill" ? pc.dim(" (bundled)") : ""}`;
    console.log(`  ${LINK_MARKS[l.action] ?? " "} ${what}`);
  }
  for (const s of report.settings) {
    if (s.action === "conflict") problems++;
    if (!verbose && (s.action === "ok" || s.action === "forget")) continue;
    shown++;
    const note =
      s.action === "conflict" && s.deletedHere
        ? " — removed here after big-brain set it (--replace adds it back)"
        : s.action === "conflict" && s.insideConflict
          ? " — left as is: the vault now sets the object around it to a single value"
          : s.action === "conflict"
            ? " — set differently here (--replace takes the vault's value)"
            : s.action === "edited-kept"
              ? " — no longer in the vault, but edited here, so left as is"
              : s.action === "forget"
                ? " — no longer managed"
                : "";
    console.log(
      `  ${SETTING_MARKS[s.action] ?? " "} ${tilde(report.settingsFile ?? "settings")}: ${leafLabel(s.leaf)}${note}`,
    );
  }
  for (const rel of report.stale) {
    shown++;
    const done = report.pruned.includes(rel);
    console.log(
      `  ${pc.yellow(done ? "−" : "?")} ${rel}: ${done ? "removed (vault copy is gone)" : "links to a vault file that is gone (--prune removes it)"}`,
    );
  }
  if (report.hookChanges && p.agent.name === "claude") {
    console.log(
      pc.dim("  Hooks changed: review them with /hooks in Claude Code or start a new session."),
    );
  }
  if (shown === 0) console.log(pc.dim("  ✓ everything in place"));
  if (report.backupDir)
    console.log(pc.dim(`  Previous versions of changed files saved to ${tilde(report.backupDir)}`));
  return problems;
}

const HOOKS_PATH_MARKS: Record<GitHooksReport["hooksPath"]["action"], string> = {
  ok: pc.green("✓"),
  set: pc.green("+"),
  skip: pc.dim("·"),
  conflict: pc.red("!"),
};

/** The vault's git hooks (<agents>/git-hooks), in the same shape as an agent's report. */
function printGitHooksReport(report: GitHooksReport, verbose: boolean): number {
  let problems = 0;
  let shown = 0;
  const where = report.hooksDir ? ` ${pc.dim(`(${tilde(report.hooksDir)})`)}` : "";
  console.log(pc.bold(`Git hooks${where}`));
  for (const h of report.hooks) {
    if (h.action === "conflict") problems++;
    if (!verbose && h.action === "none") continue;
    shown++;
    const what =
      h.action === "conflict" && h.reason
        ? `${h.name}: ${h.reason}`
        : h.action === "conflict"
          ? `${h.name}: ${h.state === "other-link" ? "a link to somewhere else" : "an unmanaged hook"} is in the way (--replace backs it up and links the vault's)`
          : h.action === "replace"
            ? `${h.name}: back up what's there, then link`
            : h.name;
    console.log(`  ${LINK_MARKS[h.action] ?? " "} ${what}`);
  }
  const hp = report.hooksPath;
  if (hp.action === "conflict") problems++;
  if (verbose || hp.action !== "ok") {
    shown++;
    const what =
      hp.action === "conflict"
        ? `core.hooksPath: ${hp.reason}`
        : hp.action === "set"
          ? `core.hooksPath = ${hp.value} ${pc.dim("(global: every repository runs these hooks instead of its own .git/hooks)")}`
          : hp.action === "skip"
            ? "core.hooksPath left unset until a hook can be linked"
            : `core.hooksPath = ${hp.value}`;
    console.log(`  ${HOOKS_PATH_MARKS[hp.action]} ${what}`);
  }
  for (const name of report.stale) {
    shown++;
    const done = report.pruned.includes(name);
    console.log(
      `  ${pc.yellow(done ? "−" : "?")} ${name}: ${done ? "removed (vault copy is gone)" : "links to a vault hook that is gone (--prune removes it)"}`,
    );
  }
  if (shown === 0) console.log(pc.dim("  ✓ everything in place"));
  if (report.backupDir)
    console.log(
      pc.dim(`  Previous versions of replaced hooks saved to ${tilde(report.backupDir)}`),
    );
  return problems;
}

const RENDER_MARKS: Record<RenderAction, string> = {
  none: pc.green("✓"),
  write: pc.green("+"),
  update: pc.yellow("↻"),
  replace: pc.yellow("↻"),
  remove: pc.yellow("−"),
  keep: pc.yellow("?"),
  conflict: pc.red("!"),
};

function renderLine(item: RenderItem, folder: string, done: boolean): string {
  const source = `${folder}/skills/${item.skill}/SKILL.md`;
  const where = `${folder}/${item.rel}`;
  const what = (() => {
    switch (item.action) {
      case "none":
        return "matches its source";
      case "write":
        return done ? "written" : "not written yet";
      case "update":
        return done ? "updated from its source" : "behind its source";
      case "replace":
        return done
          ? "replaced; the old folder is in the backup below"
          : `${item.state === "edited" ? "edited by hand" : "a folder render didn't write"}; will be backed up and replaced`;
      case "remove":
        return done ? "removed (its source is gone)" : "its source is gone; will be removed";
      case "keep":
        return item.state === "orphan-edited"
          ? "its source is gone, and it was edited by hand (--prune --replace backs it up and removes it)"
          : "its source is gone or no longer lists this agent (--prune removes it)";
      case "conflict":
        return item.state === "edited"
          ? `edited by hand since the last render; move the change into ${source} and render again (--replace discards it after a backup)`
          : item.state === "orphan-edited"
            ? "its source is gone, and it was edited by hand (--replace backs it up and removes it)"
            : `a folder render didn't write is in the way; delete it once its text is in ${source} (--replace backs it up)`;
    }
  })();
  return `  ${RENDER_MARKS[item.action]} ${where}: ${what}`;
}

/**
 * Generated skills that don't match their source, for status and install.
 * Prints nothing when every copy is current.
 */
function printRenderProblems(vaultDir: string, folder: string): void {
  let plan: RenderPlan;
  try {
    plan = planRender(vaultDir, folder);
  } catch (err) {
    console.log(pc.bold("Skill sources"));
    console.log(`  ${pc.red("!")} ${err instanceof Error ? err.message : String(err)}\n`);
    return;
  }
  const off = plan.items.filter((i) => i.state !== "current");
  if (off.length === 0) return;
  console.log(pc.bold(`Skill sources ${pc.dim(`(${folder}/skills)`)}`));
  for (const item of off) console.log(renderLine(item, folder, false));
  const blocked = off.some((i) => i.state === "edited" || i.state === "hand-written");
  console.log(
    pc.dim(
      `  big-brain agents render writes the copies${blocked ? "; it leaves the ! lines until you decide" : ""}.\n`,
    ),
  );
}

const agents = program
  .command("agents")
  .description(
    "install or save each coding agent's setup (skills, instructions, hooks, status line)",
  );

agents
  .command("status [agents...]")
  .description("show what is linked, missing, edited here, or not saved yet")
  .option("-v, --verbose", "also list everything that is already in place")
  .action((names: string[], opts: { verbose?: boolean }) => {
    try {
      const vault = openVault();
      const folder = vault.config.folders.agents;
      const list = names.length > 0 ? names.map(getAgent) : AGENTS;
      printRenderProblems(vault.dir, folder);
      for (const agent of list) {
        const p = agentPaths(vault.dir, folder, agent);
        if (!fs.existsSync(p.profile) && !fs.existsSync(p.home)) continue;
        const report = agentStatus(p);
        printAgentReport(report, Boolean(opts.verbose));
        if (!fs.existsSync(p.profile))
          console.log(pc.dim(`  No profile in the vault (${folder}/${agent.name}).`));
        if (report.overrideActive) {
          console.log(
            pc.yellow(
              `  ! ${tilde(report.overrideActive)} exists and overrides ${agent.instructionsFile}`,
            ),
          );
        }
        for (const skill of report.localSkills) {
          console.log(
            `  ${pc.cyan("·")} ${agent.skillsDir}/${skill}: only on this machine (big-brain agents save ${agent.name} ${agent.skillsDir}/${skill})`,
          );
        }
      }
      const hooks = gitHooksPaths(vault.dir, folder);
      if (names.length === 0 && hasGitHooks(hooks)) {
        printGitHooksReport(installGitHooks(hooks, { dryRun: true }), Boolean(opts.verbose));
      }
    } catch (err) {
      fail(err);
    }
  });

agents
  .command("install [agents...]")
  .description(
    "link each agent's setup from the vault (default: agents with a profile, and the vault's git hooks)",
  )
  .option("-n, --dry-run", "show the plan, change nothing")
  .option(
    "--replace",
    "back up and replace unmanaged files, locally edited settings, and edited copies of big-brain's skills",
  )
  .option("--prune", "remove links whose vault file was deleted")
  .option("-v, --verbose", "also list everything that is already in place")
  .action(
    (
      names: string[],
      opts: { dryRun?: boolean; replace?: boolean; prune?: boolean; verbose?: boolean },
    ) => {
      try {
        const vault = openVault();
        const folder = vault.config.folders.agents;
        const list = agentsFor(names, vault.dir, folder);
        // Naming agents installs just those; the git hooks come with a full install.
        const hooks = gitHooksPaths(vault.dir, folder);
        const withHooks = names.length === 0 && hasGitHooks(hooks);
        if (list.length === 0 && !withHooks) {
          return console.log(
            pc.dim(
              `No agent profiles in ${folder}/ yet. Name an agent to install big-brain's own skills.`,
            ),
          );
        }
        if (opts.dryRun) console.log(pc.dim("Dry run: nothing will change.\n"));
        printRenderProblems(vault.dir, folder);
        let problems = 0;
        for (const agent of list) {
          problems += printAgentReport(
            installAgent(agentPaths(vault.dir, folder, agent), opts),
            Boolean(opts.verbose),
          );
        }
        if (withHooks) {
          problems += printGitHooksReport(installGitHooks(hooks, opts), Boolean(opts.verbose));
        }
        if (problems > 0) {
          console.log(pc.yellow(`\n${problems} item(s) left as is; see the ! lines above.`));
          process.exitCode = 1;
        } else if (!opts.dryRun) {
          console.log(pc.dim("\nStart a new agent session to pick up the changes."));
        }
      } catch (err) {
        fail(err);
      }
    },
  );

agents
  .command("render")
  .description(
    "write each agent's copy of the skills in <agents>/skills, where each skill is written once",
  )
  .option("--check", "change nothing; exit 1 when any copy differs from its source")
  .option("--replace", "back up and overwrite copies edited by hand, and folders in the way")
  .option("--prune", "remove generated copies whose source is gone")
  .option("-v, --verbose", "also list copies that already match their source")
  .action((opts: { check?: boolean; replace?: boolean; prune?: boolean; verbose?: boolean }) => {
    try {
      const vault = openVault();
      const folder = vault.config.folders.agents;
      const plan = planRender(vault.dir, folder, opts);
      if (plan.items.length === 0) {
        return console.log(pc.dim(`No skill sources in ${folder}/skills.`));
      }
      if (opts.check) console.log(pc.dim("Check: nothing will change.\n"));
      const result = opts.check ? null : applyRender(plan);
      const changed = new Set(result?.changed ?? []);
      let shown = 0;
      for (const item of plan.items) {
        if (item.action === "none" && !opts.verbose) continue;
        shown++;
        if (changed.has(item)) {
          console.log(
            `  ${pc.red("!")} ${folder}/${item.rel}: changed while render ran, so it was left as it was; render again to see it`,
          );
          continue;
        }
        console.log(
          renderLine(
            item,
            folder,
            !opts.check && item.action !== "keep" && item.action !== "conflict",
          ),
        );
      }
      if (shown === 0) console.log(pc.dim("  ✓ every copy matches its source"));
      if (result?.backupDir) {
        console.log(
          pc.dim(`  Folders that held hand edits were saved to ${tilde(result.backupDir)}`),
        );
      }
      const off = plan.items.filter((i) => i.state !== "current").length;
      const conflicts = plan.items.filter((i) => i.action === "conflict").length + changed.size;
      if (opts.check ? off > 0 : conflicts > 0) process.exitCode = 1;
      if (
        !opts.check &&
        plan.items.some((i) => ["write", "update", "replace", "remove"].includes(i.action))
      ) {
        console.log(pc.dim(`\nCommit ${folder}/skills and the copies together.`));
      }
    } catch (err) {
      fail(err);
    }
  });

agents
  .command("save <agent> [paths...]")
  .description("copy files or skills set up on this machine into the vault, then link them")
  .option(
    "-s, --setting <key>",
    "also save a settings key, e.g. statusLine or tui.status_line (repeatable)",
    (value: string, prev: string[]) => [...prev, value],
    [] as string[],
  )
  .option("--force", "overwrite what the vault already has at that path")
  .action((name: string, rels: string[], opts: { setting: string[]; force?: boolean }) => {
    try {
      if (rels.length === 0 && opts.setting.length === 0) {
        throw new Error("Name at least one path (e.g. statusline.sh, skills/foo) or --setting key");
      }
      const vault = openVault();
      const agent = getAgent(name);
      const p = agentPaths(vault.dir, vault.config.folders.agents, agent);
      const result = saveToProfile(p, vault.dir, rels, opts.setting, { force: opts.force });
      vault.commit(`big-brain: save ${agent.name} agent setup`, result.touched);
      for (const s of result.saved) console.log(pc.green(`Saved ${s.rel} → ${tilde(s.vaultPath)}`));
      for (const s of result.settings) {
        console.log(
          pc.green(
            `Saved setting ${s.key} → ${vault.config.folders.agents}/${agent.name}/${agent.settingsFile}`,
          ),
        );
      }
      if (result.saved.length === 0 && result.settings.length === 0) {
        console.log(pc.dim("Nothing to save: already linked from the vault."));
      }
      if (result.backupDir)
        console.log(pc.dim(`Originals backed up to ${tilde(result.backupDir)}`));
    } catch (err) {
      fail(err);
    }
  });

program
  .command("mcp")
  .description("run the MCP server over stdio (same as big-brain-mcp)")
  .option("--scope <name>", "limit it to a scope from brain.config.json `scopes`")
  .option("--read-only", "offer only the tools that read; refuse every write")
  .action((local: { scope?: string; readOnly?: boolean }) => {
    const opts = program.opts<{ vault?: string }>();
    const serverPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "mcp",
      "index.js",
    );
    const args = opts.vault ? ["--vault", opts.vault] : [];
    if (local.scope !== undefined) args.push("--scope", local.scope);
    if (local.readOnly) args.push("--read-only");
    const child = spawn(process.execPath, [serverPath, ...args], { stdio: "inherit" });
    child.on("exit", (code, signal) =>
      process.exit(code ?? (signal ? 128 + os.constants.signals[signal] : 1)),
    );
  });

program
  .command("mcp-http")
  .description("run the authenticated Streamable HTTP MCP server")
  .option("--host <host>", "listen address", process.env.BIG_BRAIN_MCP_HOST ?? "127.0.0.1")
  .option("--port <port>", "listen port", process.env.BIG_BRAIN_MCP_PORT ?? "3333")
  .option(
    "--allowed-hosts <hosts>",
    "comma-separated Host header allowlist",
    process.env.BIG_BRAIN_MCP_ALLOWED_HOSTS,
  )
  .option(
    "--allowed-origins <origins>",
    "comma-separated browser Origin allowlist (requests without Origin are always allowed)",
    process.env.BIG_BRAIN_MCP_ALLOWED_ORIGINS,
  )
  .option(
    "--auth <mode>",
    "token (BIG_BRAIN_MCP_TOKEN) or cloudflare-access",
    process.env.BIG_BRAIN_MCP_AUTH ?? "token",
  )
  .option(
    "--access-team-domain <domain>",
    "Cloudflare Access team name or domain, e.g. myteam.cloudflareaccess.com",
    process.env.BIG_BRAIN_MCP_ACCESS_TEAM_DOMAIN,
  )
  .option(
    "--access-aud <tag>",
    "Cloudflare Access application AUD tag",
    process.env.BIG_BRAIN_MCP_ACCESS_AUD,
  )
  .option("--ui", "also serve the read-only web UI at / (needs --auth cloudflare-access)")
  .option("--read-only", "offer only the tools that read; refuse every write")
  .option("--scope <name>", "serve only this scope from brain.config.json, at /mcp")
  .action(
    (opts: {
      host: string;
      port: string;
      allowedHosts?: string;
      allowedOrigins?: string;
      auth: string;
      accessTeamDomain?: string;
      accessAud?: string;
      ui?: boolean;
      readOnly?: boolean;
      scope?: string;
    }) => {
      const globalOpts = program.opts<{ vault?: string }>();
      const serverPath = path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "mcp",
        "http.js",
      );
      const args = ["--host", opts.host, "--port", opts.port];
      if (globalOpts.vault) args.push("--vault", globalOpts.vault);
      if (opts.allowedHosts) args.push("--allowed-hosts", opts.allowedHosts);
      if (opts.allowedOrigins) args.push("--allowed-origins", opts.allowedOrigins);
      args.push("--auth", opts.auth);
      if (opts.accessTeamDomain !== undefined)
        args.push("--access-team-domain", opts.accessTeamDomain);
      if (opts.accessAud !== undefined) args.push("--access-aud", opts.accessAud);
      if (opts.ui) args.push("--ui");
      if (opts.readOnly) args.push("--read-only");
      if (opts.scope !== undefined) args.push("--scope", opts.scope);
      const child = spawn(process.execPath, [serverPath, ...args], { stdio: "inherit" });
      child.on("exit", (code, signal) =>
        process.exit(code ?? (signal ? 128 + os.constants.signals[signal] : 1)),
      );
    },
  );

program
  .command("ui")
  .description("browse the vault in a local web page: graph, folders and notes (read-only)")
  .option("--host <host>", "loopback address to listen on", "127.0.0.1")
  .option("--port <port>", "listen port", "3334")
  .action(async (opts: { host: string; port: string }) => {
    try {
      const port = Number(opts.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid --port: ${opts.port}`);
      }
      const { createLocalUiApp } = await import("../mcp/web-ui.js");
      const vault = openVault();
      const app = createLocalUiApp(vault, opts.host);
      const listener = app.listen(port, opts.host, (error?: Error) => {
        if (error) fail(error);
        const shown = opts.host.includes(":") ? `[${opts.host}]` : opts.host;
        console.log(
          `Big Brain UI: http://${shown}:${port}/ (${vault.notes().length} notes, read-only)`,
        );
        console.log(pc.dim("Ctrl+C to stop."));
      });
      const stop = () => listener.close(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    } catch (err) {
      fail(err);
    }
  });

program.parseAsync().catch(fail);
