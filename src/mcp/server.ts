import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { getDailyNote, logToDaily } from "../core/daily.js";
import { formatWriteWarnings, runDoctorAsync, writeWarnings } from "../core/doctor.js";
import { hybridSearch } from "../core/embeddings.js";
import { commitAs } from "../core/git.js";
import { DEFAULT_HISTORY, noteDiff, noteHistory, versionLine } from "../core/history.js";
import { recordNoteWrites } from "../core/note-writes.js";
import { renderOverview, vaultOverview } from "../core/overview.js";
import { createProject, listProjects, setProjectStatus } from "../core/projects.js";
import { relatedNotes } from "../core/related.js";
import { addTask, completeTask, listTasks, updateTask } from "../core/tasks.js";
import type { Note } from "../core/types.js";
import { nowStamp, todayISO, toLF } from "../core/util.js";
import type { Vault } from "../core/vault.js";
import { VERSION } from "../core/version.js";
import { agentName } from "./agent.js";

/*
 * Tool hints (MCP annotations). Clients use them to decide what needs the
 * user's confirmation: ChatGPT treats any tool without readOnlyHint as a write.
 * Every tool stays inside the vault, so none is open-world. Spec defaults are
 * the cautious ones (destructive, not idempotent), so a hint here only relaxes
 * a default when it is plainly true. None claims idempotent: notes resolve by
 * title, so a retried rename or rewrite can land on a different note.
 */
const READS: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
/** Writes that only add: a new note, task, or appended text. */
const ADDS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
/** Writes that change or move what is already there. */
const CHANGES: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
};

/*
 * Sent to every client when it connects (the MCP `instructions` field), so an
 * assistant with no setup of its own (a browser chat with empty custom
 * instructions) still knows to read before answering and to save as it goes.
 * Tool descriptions say what each tool does; this says when to reach for them.
 */
export const SERVER_INSTRUCTIONS = `big-brain is the user's second brain: a markdown vault that their AI assistants share as long-term memory. Use it that way, not only when asked.

Read first. When the conversation touches the user's projects, work, people, plans or past decisions, call brain_overview or search_notes before answering, and trust what the vault says over your assumptions.

Save as you go, without waiting to be asked, whenever something worth remembering comes up:
- A decision, progress, or something that broke: one line "- YYYY-MM-DD: what happened" with append_note under the owning note's "Log" heading, or daily_log when no note owns it.
- Worth keeping but no clear home yet: capture.
- A new action item: add_task on the note it belongs to.
- A durable fact (how something works, a person's role, a preference): create_note, linked to related notes with [[wikilinks]].

Before your first write in a conversation, check for the vault's own rules (read_note "AGENTS.md", or "CLAUDE.md") and follow them over these defaults. Prefer adding over rewriting; fix one passage with edit_note. Skip small talk and what the vault already says, never store secrets or credentials, and after saving tell the user in one line what you saved and where.`;

/** For a connection that can only read: the same habits, minus saving. */
export const READ_ONLY_INSTRUCTIONS = `big-brain is the user's second brain: a markdown vault that their AI assistants share as long-term memory. This connection is read-only: you can search and read the vault but not change it, so don't offer to save anything through it.

Read first. When the conversation touches the user's projects, work, people, plans or past decisions, call brain_overview or search_notes before answering, and trust what the vault says over your assumptions.`;

/** The instructions for this vault: read-only or not, and what part of the vault it sees. */
export function serverInstructions(vault: Vault): string {
  const base = vault.readOnly ? READ_ONLY_INSTRUCTIONS : SERVER_INSTRUCTIONS;
  if (vault.include === undefined) return base;
  return `${base}

This connection sees only part of the vault: ${vault.include.join(", ")}. Notes elsewhere don't exist here, so a missing note may still be in the vault as a whole.`;
}

function text(s: string) {
  return { content: [{ type: "text" as const, text: s }] };
}

/** A failed lookup, flagged so clients can tell it from a result without parsing prose. */
function toolError(s: string) {
  return { ...text(s), isError: true };
}

function json(v: unknown) {
  return text(JSON.stringify(v, null, 2));
}

/** A tool result with write warnings added as a second text block. */
function withWarnings(result: unknown, warnings: string | undefined): unknown {
  if (warnings === undefined) return result;
  const r = result as { content?: unknown; isError?: boolean };
  if (r.isError === true || !Array.isArray(r.content)) return result;
  return { ...r, content: [...r.content, { type: "text" as const, text: warnings }] };
}

function renderNote(note: Note): string {
  const fm = Object.entries(note.frontmatter)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(", ");
  // Unparsed frontmatter is left out of the body; show it so it can be repaired.
  const broken =
    note.frontmatterError === undefined
      ? undefined
      : `frontmatter error: ${note.frontmatterError}. Raw block (fix the YAML before update_frontmatter or replace_note_body):\n${toLF(note.raw).split("\n").slice(0, note.bodyLine).join("\n")}`;
  const head = [
    `path: ${note.path}`,
    `title: ${note.title}`,
    `type: ${note.type}`,
    fm ? `frontmatter: { ${fm} }` : undefined,
    broken,
    note.tags.length > 0 ? `tags: ${note.tags.join(", ")}` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  return `${head}\n---\n${note.body.trim()}\n`;
}

function taskRow(t: {
  id: string;
  text: string;
  done: boolean;
  cancelled: boolean;
  due?: string;
  priority?: string;
  noteTitle: string;
  file: string;
}) {
  return {
    id: t.id,
    text: t.text,
    done: t.done,
    cancelled: t.cancelled,
    due: t.due,
    priority: t.priority,
    note: t.noteTitle,
    file: t.file,
  };
}

export interface ServerOptions {
  /**
   * Who is calling, named in the committer field of every commit a tool
   * makes. Defaults to the name the client sent when it connected; the HTTP
   * server, whose requests carry no connection, passes one per request.
   */
  agent?: string;
}

type ToolCallback = (...args: unknown[]) => unknown;

/**
 * Build the big-brain MCP server over a vault. Every handler calls
 * vault.refresh() first so edits made outside this process (editor, git pull,
 * another agent) are always visible.
 */
export function buildServer(vault: Vault, options: ServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: "big-brain", version: VERSION },
    { instructions: serverInstructions(vault) },
  );
  const fresh = <T>(fn: () => T): T => {
    vault.refresh();
    return fn();
  };
  const caller = (): string | undefined => {
    const client = server.server.getClientVersion();
    return options.agent ?? agentName(client?.name, client?.title);
  };
  // Every tool runs credited to its caller, so its commits name the assistant.
  const register = server.registerTool.bind(server) as unknown as (
    name: string,
    config: object,
    cb: ToolCallback,
  ) => RegisteredTool;
  // A read-only vault lists only the tools that read: a client never sees a
  // write it can't make. Anything not marked read-only counts as a write, and
  // its result says what the write broke (a link to no note, a second "## Log"),
  // so the agent can fix it in the same session instead of a later check
  // failing on it.
  const tool = ((name: string, config: { annotations?: ToolAnnotations }, cb: ToolCallback) => {
    const reads = config.annotations?.readOnlyHint === true;
    if (vault.readOnly && !reads) return undefined;
    const run = (...args: unknown[]) => commitAs(caller(), () => cb(...args));
    if (reads) return register(name, config, run);
    return register(name, config, async (...args) => {
      const { result, writes } = await recordNoteWrites(() => run(...args));
      return withWarnings(result, formatWriteWarnings(writeWarnings(writes)));
    });
  }) as unknown as typeof server.registerTool;

  tool(
    "brain_overview",
    {
      title: "Vault overview",
      annotations: READS,
      description:
        "Orient yourself in the user's second brain: active projects with next tasks, overdue and upcoming tasks, unprocessed inbox items, and recently touched notes. Call this at the start of a session or when asked 'what am I working on?'.",
      inputSchema: {},
    },
    async () => fresh(() => text(renderOverview(vaultOverview(vault)))),
  );

  tool(
    "search_notes",
    {
      title: "Search notes",
      annotations: READS,
      description:
        "Search the vault: full-text (titles boosted, fuzzy + prefix matching), fused with local semantic search (meaning-based matches) where its add-on is installed. Filter by type (note/project/daily/person/reference/area), tag, folder prefix, frontmatter status, or when a note last changed (since/until).",
      inputSchema: {
        query: z.string().describe("Search terms"),
        type: z.string().optional().describe("Restrict to a note type, e.g. 'project'"),
        tag: z.string().optional().describe("Restrict to notes with this tag (no #)"),
        folder: z.string().optional().describe("Restrict to a folder prefix, e.g. 'reference'"),
        status: z.string().optional().describe("Restrict by frontmatter status, e.g. 'active'"),
        since: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Only notes changed on or after this date, YYYY-MM-DD"),
        until: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Only notes changed on or before this date, YYYY-MM-DD"),
        limit: z.number().int().min(1).max(50).optional().describe("Max results (default 20)"),
      },
    },
    async (args) => {
      vault.refresh();
      const results = await hybridSearch(vault, args.query, args);
      return json(
        results.map((r) => ({ path: r.path, title: r.title, type: r.type, excerpt: r.excerpt })),
      );
    },
  );

  tool(
    "related_notes",
    {
      title: "Related notes",
      annotations: READS,
      description:
        "Find notes related to a given note, with reasons: direct links, shared link-neighbors, shared (rarity-weighted) tags, unlinked title mentions, and semantic similarity where the semantic add-on is installed. Use to pull surrounding context before working on a topic, or to find where a new note should link.",
      inputSchema: {
        ref: z.string().describe("Note path, title, or alias"),
        limit: z.number().int().min(1).max(25).optional().describe("Max results (default 8)"),
      },
    },
    async ({ ref, limit }) => {
      vault.refresh();
      return json(await relatedNotes(vault, ref, { limit }));
    },
  );

  tool(
    "read_note",
    {
      title: "Read a note",
      annotations: READS,
      description:
        "Read a note by path, title, alias, or filename (case-insensitive). Returns frontmatter and full body.",
      inputSchema: { ref: z.string().describe("Path like 'projects/Foo.md', or a title/alias") },
    },
    async ({ ref }) =>
      fresh(() => {
        const note = vault.get(ref);
        if (!note) return toolError(`Note not found: ${ref}. Try search_notes first.`);
        return text(renderNote(note));
      }),
  );

  tool(
    "create_note",
    {
      title: "Create a note",
      annotations: CHANGES, // overwrite: true replaces a note
      description:
        "Create a markdown note. type decides the default folder (note→notes/, project→projects/, person→people/, reference→reference/, area→areas/, inbox→inbox/; any other type→notes/); folder overrides it. Use [[wikilinks]] in the body to connect it to related notes — always link generously.",
      inputSchema: {
        title: z.string().describe("Note title (becomes the filename)"),
        body: z.string().optional().describe("Markdown body; use [[wikilinks]] to related notes"),
        type: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Note type written to frontmatter (default 'note'); built-in types also pick the folder, custom ones (e.g. 'brag', 'client') default to notes/",
          ),
        folder: z
          .string()
          .optional()
          .describe(
            "Vault-relative folder to create the note in, e.g. 'brag'; overrides the type's folder",
          ),
        tags: z.array(z.string()).optional().describe("Tags without #"),
        frontmatter: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Extra frontmatter keys, e.g. {status:'active'} "),
        overwrite: z.boolean().optional().describe("Replace an existing note at the same path"),
      },
    },
    async (args) =>
      fresh(() => {
        const note = vault.createNote(args);
        return text(`Created ${note.path}`);
      }),
  );

  tool(
    "append_note",
    {
      title: "Append to a note",
      annotations: ADDS,
      description:
        "Append markdown to a note, optionally under a specific heading (created at the end if missing). The safe default way to add content without overwriting anything.",
      inputSchema: {
        ref: z.string().describe("Note path, title, or alias"),
        text: z.string().describe("Markdown to append"),
        heading: z.string().optional().describe("Section heading to append under, e.g. 'Log'"),
      },
    },
    async ({ ref, text: body, heading }) =>
      fresh(() => {
        const note = vault.appendToNote(ref, body, heading);
        return text(`Appended to ${note.path}${heading ? ` under '${heading}'` : ""}`);
      }),
  );

  tool(
    "update_frontmatter",
    {
      title: "Update note frontmatter",
      annotations: CHANGES,
      description:
        "Merge keys into a note's YAML frontmatter (set a key to null to remove it). Use for status, priority, due, area, tags, aliases.",
      inputSchema: {
        ref: z.string().describe("Note path, title, or alias"),
        updates: z.record(z.string(), z.unknown()).describe("Keys to set; null deletes a key"),
      },
    },
    async ({ ref, updates }) =>
      fresh(() => {
        const note = vault.updateFrontmatter(ref, updates);
        return text(`Updated frontmatter of ${note.path}`);
      }),
  );

  tool(
    "edit_note",
    {
      title: "Edit a passage in a note",
      annotations: CHANGES,
      description:
        "Replace one exact passage of a note's body with new text; the rest of the note stays as it was. old_text must appear exactly once (copy it from read_note, with enough surrounding words to be unique) unless replace_all is set. The safe way to correct or update existing text, in a note of any size; prefer it to replace_note_body.",
      inputSchema: {
        ref: z.string().describe("Note path, title, or alias"),
        old_text: z.string().describe("The exact passage to replace, copied from the note's body"),
        new_text: z.string().describe("The text to put in its place (may be empty to delete it)"),
        replace_all: z
          .boolean()
          .optional()
          .describe("Replace every occurrence instead of requiring exactly one"),
      },
    },
    async ({ ref, old_text, new_text, replace_all }) =>
      fresh(() => {
        const { note, replacements } = vault.editNote(ref, old_text, new_text, replace_all);
        return text(
          `Edited ${note.path} (${replacements} replacement${replacements === 1 ? "" : "s"})`,
        );
      }),
  );

  tool(
    "replace_note_body",
    {
      title: "Replace a note's body",
      annotations: CHANGES,
      description:
        "Rewrite a note's entire body (frontmatter preserved). Prefer append_note for additions and edit_note for changing existing text; use this only for deliberate rewrites/reorganizations.",
      inputSchema: {
        ref: z.string().describe("Note path, title, or alias"),
        body: z.string().describe("New markdown body"),
      },
    },
    async ({ ref, body }) =>
      fresh(() => {
        const note = vault.replaceBody(ref, body);
        return text(`Rewrote ${note.path}`);
      }),
  );

  tool(
    "archive_note",
    {
      title: "Archive a note",
      annotations: CHANGES,
      description:
        "Move a note into the archive folder (the non-destructive alternative to deletion). Archived notes are excluded from search and listings by default.",
      inputSchema: { ref: z.string().describe("Note path, title, or alias") },
    },
    async ({ ref }) =>
      fresh(() => {
        const note = vault.archiveNote(ref);
        return text(`Archived to ${note.path}`);
      }),
  );

  tool(
    "capture",
    {
      title: "Capture to inbox",
      annotations: ADDS,
      description:
        "Quick-capture a thought, link, or piece of information into the inbox for later processing. Use when something is worth keeping but you don't yet know where it belongs.",
      inputSchema: {
        text: z.string().describe("The content to capture (markdown ok)"),
        title: z.string().optional().describe("Optional title; derived from the text if omitted"),
      },
    },
    async ({ text: body, title }) =>
      fresh(() => {
        const t = title ?? body.replace(/\s+/g, " ").trim().slice(0, 60);
        const note = vault.createNote({
          title: `${todayISO()} ${t}`,
          type: "inbox",
          folder: vault.config.folders.inbox,
          body,
          unique: true,
        });
        return text(`Captured to ${note.path}`);
      }),
  );

  tool(
    "daily_note",
    {
      title: "Get or create the daily note",
      annotations: ADDS,
      description:
        "Return today's daily note (or a specific date's), creating it from the daily template if needed.",
      inputSchema: {
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("YYYY-MM-DD (default today)"),
      },
    },
    async ({ date }) => fresh(() => text(renderNote(getDailyNote(vault, date)))),
  );

  tool(
    "daily_log",
    {
      title: "Log to the daily note",
      annotations: ADDS,
      description:
        "Append a timestamped entry to today's daily note Log section. Use to record decisions, progress, and events as they happen — this builds the user's work journal.",
      inputSchema: { text: z.string().describe("What happened / what was decided") },
    },
    async ({ text: entry }) =>
      fresh(() => {
        const note = logToDaily(vault, entry);
        return text(`Logged to ${note.path} at ${nowStamp()}`);
      }),
  );

  tool(
    "list_notes",
    {
      title: "List notes",
      annotations: READS,
      description:
        "List notes by folder, type, or tag, most recently modified first. Use for browsing; use search_notes for content queries.",
      inputSchema: {
        folder: z.string().optional().describe("Folder prefix, e.g. 'people'"),
        type: z.string().optional().describe("Note type filter"),
        tag: z.string().optional().describe("Tag filter (no #)"),
        limit: z.number().int().min(1).max(100).optional().describe("Max results (default 30)"),
      },
    },
    async ({ folder, type, tag, limit }) =>
      fresh(() => {
        const t = tag?.replace(/^#/, "").toLowerCase();
        const f = folder?.replace(/\/+$/, "");
        const rows = vault
          .notes()
          .filter((n) => !type || n.type === type)
          .filter((n) => !f || n.path.startsWith(`${f}/`))
          .filter((n) => !t || n.tags.includes(t))
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, limit ?? 30)
          .map((n) => ({ path: n.path, title: n.title, type: n.type, excerpt: n.excerpt }));
        return json(rows);
      }),
  );

  tool(
    "note_links",
    {
      title: "Note connections",
      annotations: READS,
      description:
        "Show a note's graph neighborhood: outgoing wikilinks (resolved and broken) and backlinks from other notes. Use to explore context around a topic.",
      inputSchema: { ref: z.string().describe("Note path, title, or alias") },
    },
    async ({ ref }) =>
      fresh(() => {
        const note = vault.get(ref);
        if (!note) return toolError(`Note not found: ${ref}`);
        const outgoing = note.links.map((l) => {
          const target = vault.resolveLink(l);
          return { target: l.target, resolved: target?.path ?? null };
        });
        const backlinks = vault.backlinks(note.path).map((n) => ({ path: n.path, title: n.title }));
        return json({ note: note.path, outgoing, backlinks });
      }),
  );

  tool(
    "list_tags",
    {
      title: "List tags",
      annotations: READS,
      description: "All tags in the vault with usage counts, most used first.",
      inputSchema: {},
    },
    async () => fresh(() => json(vault.tags())),
  );

  tool(
    "list_projects",
    {
      title: "List projects",
      annotations: READS,
      description:
        "List projects with status, open/done task counts, and next tasks. Statuses: idea, active, paused, done, dropped.",
      inputSchema: {
        status: z.string().optional().describe("Filter by status, e.g. 'active'"),
      },
    },
    async ({ status }) =>
      fresh(() =>
        json(
          listProjects(vault, { status }).map((p) => ({
            path: p.path,
            title: p.title,
            status: p.status,
            area: p.area,
            due: p.due,
            openTasks: p.openTasks,
            nextTasks: p.nextTasks.map((t) => ({ id: t.id, text: t.text, due: t.due })),
          })),
        ),
      ),
  );

  tool(
    "create_project",
    {
      title: "Create a project",
      annotations: ADDS,
      description:
        "Create a project note (Goal/Tasks/Notes/Log sections) with status frontmatter. Projects are the unit of ongoing work; link related notes to them with [[wikilinks]].",
      inputSchema: {
        title: z.string().describe("Project name"),
        goal: z.string().optional().describe("One-paragraph definition of done"),
        status: z
          .enum(["idea", "active", "paused"])
          .optional()
          .describe("Initial status (default active)"),
        area: z.string().optional().describe("Life/work area this belongs to"),
        folder: z
          .string()
          .optional()
          .describe(
            "Vault-relative folder, e.g. 'life/projects' (default: the vault's projects folder)",
          ),
        due: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Target date YYYY-MM-DD"),
        tags: z.array(z.string()).optional(),
      },
    },
    async (args) =>
      fresh(() => {
        const note = createProject(vault, args);
        return text(`Created project ${note.path}`);
      }),
  );

  tool(
    "set_project_status",
    {
      title: "Set project status",
      annotations: CHANGES,
      description:
        "Change a project's status (idea/active/paused/done/dropped). 'done' stamps a completion date.",
      inputSchema: {
        ref: z.string().describe("Project path or title"),
        status: z.enum(["idea", "active", "paused", "done", "dropped"]),
      },
    },
    async ({ ref, status }) =>
      fresh(() => {
        const note = setProjectStatus(vault, ref, status);
        return text(`${note.title} → ${status}`);
      }),
  );

  tool(
    "list_tasks",
    {
      title: "List tasks",
      annotations: READS,
      description:
        "List checkbox tasks across the vault, sorted by due date then priority. Filter by status (open/done/all), project, tag, or dueBy date.",
      inputSchema: {
        status: z.enum(["open", "done", "all"]).optional().describe("Default 'open'"),
        project: z.string().optional().describe("Only tasks in this project (title or path)"),
        tag: z.string().optional(),
        dueBy: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Due on or before this date"),
      },
    },
    async (args) => fresh(() => json(listTasks(vault, args).map(taskRow))),
  );

  tool(
    "add_task",
    {
      title: "Add a task",
      annotations: ADDS,
      description:
        "Add a checkbox task to a project's Tasks section (or today's daily note if no note given). Supports due date and priority.",
      inputSchema: {
        text: z.string().describe("Task description"),
        note: z
          .string()
          .optional()
          .describe("Project/note to attach to (title or path); default today's daily note"),
        due: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("YYYY-MM-DD"),
        priority: z.enum(["high", "low"]).optional(),
        heading: z.string().optional().describe("Section to file under (default 'Tasks')"),
      },
    },
    async (args) =>
      fresh(() => {
        const task = addTask(vault, args);
        return text(`Added task ${task.id} to ${task.file}: ${task.text}`);
      }),
  );

  tool(
    "complete_task",
    {
      title: "Complete a task",
      annotations: CHANGES,
      description:
        "Mark a task done by id (from list_tasks) or by a unique text fragment. Stamps today's date.",
      inputSchema: { task: z.string().describe("Task id or unique text fragment") },
    },
    async ({ task }) =>
      fresh(() => {
        const result = completeTask(vault, task);
        return text(`Done: ${result.task.text} (${result.file})`);
      }),
  );

  tool(
    "update_task",
    {
      title: "Update a task",
      annotations: CHANGES,
      description:
        "Edit one task in place: reschedule (due), reprioritize, reword, reopen, or cancel — without rewriting the note. Matches by id (from list_tasks) or a unique text fragment, including done and cancelled tasks. Use complete_task to finish a task.",
      inputSchema: {
        task: z.string().describe("Task id or unique text fragment"),
        text: z
          .string()
          .optional()
          .describe("New description; dates and priority are kept. Include any #tags to keep"),
        due: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .nullable()
          .optional()
          .describe("New due date YYYY-MM-DD, or null to clear"),
        priority: z
          .enum(["high", "low"])
          .nullable()
          .optional()
          .describe("New priority, or null for normal"),
        status: z
          .enum(["open", "done", "cancelled"])
          .optional()
          .describe("'open' reopens, 'done' completes (stamps today), 'cancelled' drops it"),
      },
    },
    async ({ task, ...changes }) =>
      fresh(() => {
        const result = updateTask(vault, task, changes);
        const renamed = result.task.id !== result.previousId ? ` (new id ${result.task.id})` : "";
        return text(`Updated task${renamed} in ${result.file}: ${result.task.raw.trim()}`);
      }),
  );

  tool(
    "note_history",
    {
      title: "Note history",
      annotations: READS,
      description:
        "List the commits that changed a note, newest first: when, which assistant made the change (and for whom), and the commit message. Follows the note when it was moved or archived. Use it to find who changed what, then diff_note to see a change and revert_note to undo one.",
      inputSchema: {
        ref: z.string().describe("Note path, title, or alias"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe(`How many commits to list (default ${DEFAULT_HISTORY})`),
      },
    },
    async ({ ref, limit }) =>
      fresh(() => {
        const history = noteHistory(vault, ref, limit);
        const lines = history.versions.map(versionLine);
        if (history.uncommitted) lines.unshift("(uncommitted changes on disk)");
        if (lines.length === 0) return text(`${history.note.path} has no commits yet.`);
        return text(`History of ${history.note.path}, newest first:\n${lines.join("\n")}`);
      }),
  );

  tool(
    "diff_note",
    {
      title: "Show a change to a note",
      annotations: READS,
      description:
        "Show, as a unified diff, what one commit changed in a note (default: its most recent commit). With since, show everything that changed from that version to the note as it is now, edits not yet committed included. Commits come from note_history.",
      inputSchema: {
        ref: z.string().describe("Note path, title, or alias"),
        commit: z
          .string()
          .optional()
          .describe("A commit hash from note_history: show what it changed"),
        since: z
          .string()
          .optional()
          .describe("A commit hash from note_history: show what changed after it, up to now"),
      },
    },
    async ({ ref, commit, since }) =>
      fresh(() => {
        const result = noteDiff(vault, ref, { commit, since });
        const v = result.version;
        const head =
          result.mode === "since"
            ? `Changes to ${result.note.path} since ${versionLine(v)}`
            : `Change to ${result.note.path} in ${versionLine(v)}`;
        const body = result.diff.trim() === "" ? "(no differences)" : result.diff;
        const cut = result.truncated ? "\n… (diff cut to fit)" : "";
        return text(`${head}\n\n${body}${cut}`);
      }),
  );

  tool(
    "revert_note",
    {
      title: "Revert a note",
      annotations: CHANGES,
      description:
        "Put a note back exactly as it was right after a commit from note_history (frontmatter included). It is saved as a new commit, so a revert can itself be reverted; history is never rewritten. To undo one bad change, revert to the commit listed just below it. Refused while the note has edits that were never committed.",
      inputSchema: {
        ref: z.string().describe("Note path, title, or alias"),
        to: z.string().describe("A commit hash from note_history: the version to restore"),
      },
    },
    async ({ ref, to }) =>
      fresh(() => {
        const result = vault.revertNote(ref, to);
        const unsaved = result.committed
          ? ""
          : " (not committed: git.autoCommit is off or the commit failed)";
        return text(`Reverted ${result.note.path} to ${versionLine(result.version)}${unsaved}`);
      }),
  );

  tool(
    "vault_health",
    {
      title: "Vault health check",
      annotations: READS,
      description:
        "Lint the vault: broken wikilinks, duplicate titles, stale active projects, overdue tasks, orphan notes, inbox pileup. Use during reviews.",
      inputSchema: {},
    },
    async () =>
      fresh(async () => {
        // Its git blames run without blocking the server's other requests.
        const findings = await runDoctorAsync(vault);
        if (findings.length === 0) return text("Vault is healthy — no findings.");
        return json(findings);
      }),
  );

  server.registerPrompt(
    "orient",
    {
      title: "Orient in the brain",
      description: "Load the vault overview and act as a second-brain-aware assistant",
    },
    () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Call brain_overview to load my second brain, then briefly tell me: what I'm actively working on, anything overdue or due soon, and what's piled up in the inbox. Keep it to one screen.${vault.readOnly ? "" : " As we work, capture new information into the vault (capture/daily_log/append_note) and keep project statuses and tasks up to date."}`,
          },
        },
      ],
    }),
  );

  // The review and inbox prompts exist to change the vault.
  if (vault.readOnly) return server;

  server.registerPrompt(
    "weekly-review",
    {
      title: "Weekly review",
      description: "Run a guided weekly review of projects, tasks, and inbox",
    },
    () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: "Run my weekly review: 1) brain_overview and vault_health; 2) walk through each active project — recent progress (read its Log), open tasks, and ask me whether it stays active; 3) triage every inbox note into a project/note/reference or archive it; 4) list overdue tasks and help me reschedule or drop them; 5) finish by writing a short review summary to today's daily note under 'Log'. Work through it step by step with me.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "process-inbox",
    {
      title: "Process inbox",
      description: "Triage unprocessed inbox captures into the right place",
    },
    () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `List my inbox notes (list_notes folder=${JSON.stringify(vault.config.folders.inbox)}). For each one, propose where it belongs: merge into an existing note/project (append_note), become a new note with [[links]], turn into tasks, or archive. Confirm with me per item, then do it and archive the processed capture.`,
          },
        },
      ],
    }),
  );

  return server;
}
