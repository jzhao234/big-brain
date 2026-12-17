# big-brain 🧠

[![npm](https://img.shields.io/npm/v/@jzhao234/big-brain)](https://www.npmjs.com/package/@jzhao234/big-brain)
[![CI](https://github.com/jzhao234/big-brain/actions/workflows/ci.yml/badge.svg)](https://github.com/jzhao234/big-brain/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**One memory for every AI assistant you use: your notes, projects, and tasks, kept as plain markdown you own.**

Each AI tool keeps its own private memory of you, and none of them share it. big-brain flips that around. Point it at a folder of markdown (a new vault, or the Obsidian vault you already have) and Claude Code, Claude Desktop, Cursor, Codex, or any other [MCP](https://modelcontextprotocol.io) client can search it, read it, capture into it, and keep your projects and tasks current. Switch models whenever you like; your context comes with you.

<p align="center"><img src="docs/demo-ai.svg" alt="Claude Code using big-brain: it reads the overview, captures a note to the inbox, and marks a task done" width="780"></p>
<p align="center"><sub>Replay of a real Claude Code conversation with a demo vault (<a href="docs/demo-ai.json">transcript</a>, recorded by <a href="scripts/demo-ai.mjs">scripts/demo-ai.mjs</a>); timing is illustrative.</sub></p>

## 60-second start

You need Node 22.12 or newer. Then run:

```bash
npx @jzhao234/big-brain setup
```

That one command installs big-brain, creates a vault at `~/brain`, connects Claude Code, Codex, and Antigravity (`agy`) if you have them (MCP server plus the brain, capture, and weekly skills: `/brain` in Claude Code and agy, `$brain` in Codex), and prints the config to paste into Claude Desktop or Cursor. Pass a folder to use a different one, such as your Obsidian vault: `npx @jzhao234/big-brain setup ~/Obsidian`. It's safe to run again (anything already set up is left alone), and `--dry-run` shows the plan without changing anything.

Then:

1. **Restart your assistant** and ask *"what am I working on?"* or *"capture: call the dentist on Friday"*.
2. **Add the `export BIG_BRAIN_VAULT=...` line that setup prints** to your shell profile, so `big-brain` commands find the vault from any folder.
3. **Seed it (optional).** Paste the prompt in [`prompts/seed-interview.md`](prompts/seed-interview.md) into ChatGPT, Claude or Gemini, save each answer in the vault's `inbox/`, and ask your assistant to *"triage my inbox"*. See [Seed it from your existing AI history](#seed-it-from-your-existing-ai-history).

Other clients, and browser chats like claude.ai and ChatGPT, are covered in [Connect your AI tools](#connect-your-ai-tools).

Prefer to do it by hand? These four lines are what `setup` does for Claude Code:

```bash
npm install -g @jzhao234/big-brain
big-brain init ~/brain
claude mcp add --scope user big-brain -- big-brain-mcp --vault ~/brain
big-brain install-skills
```

**Already use Obsidian?** big-brain reads an existing vault as is: no config file, no migration, and none of your notes change until you ask (`setup` writes nothing into it either). Once semantic search's add-on is installed, searching keeps its index in a `.bigbrain/` cache folder that ignores itself in git. Add a `brain.config.json` later to map your folder names, one entry per folder (for example, `"folders": {"projects": "Projects", "inbox": "Inbox"}`), so projects and captures land where you keep them. See [docs/vault-spec.md](docs/vault-spec.md).

## What you get

- **Plain markdown files in a local folder.** No database, no account and no lock-in. Open the vault in Obsidian, grep it, or put it in git. Git and GitHub are optional: the vault works as an ordinary folder, note history needs only a local `git init` with no remote, and a remote is only for syncing machines.
- **An MCP server with 27 tools:** search, capture, daily logs, projects, tasks, the link graph, related notes, note history, and a vault health check.
- **A CLI for humans:** `big-brain status`, `big-brain capture`, `big-brain tasks`, and more.
- **A read-only web UI.** `big-brain ui` shows the vault as a graph, a folder tree and a link matrix, with each note's history. See [See it: the web UI](#see-it-the-web-ui).
- **Skills for Claude Code, Codex, and Antigravity** (`/brain`, `/capture`, `/weekly`; `$brain` and so on in Codex), installed with one command.
- **Projects as the unit of work.** Each project is one file with a goal, checkbox tasks, and a running log.
- **Deterministic retrieval first:** fuzzy full-text search with title boosting, `[[wikilink]]` backlinks, tags, and frontmatter filters. No API keys, and it works offline.
- **Local semantic search, on by default.** Install its add-on (`@huggingface/transformers`) and a small on-device model adds meaning-based matches, fused with full-text search by Reciprocal Rank Fusion; without the add-on, search is full-text and nothing fails. Paraphrases match, exact terms still count, and nothing leaves your machine. It also powers `related_notes`. See [docs/vault-spec.md](docs/vault-spec.md#search--embeddings-hybrid-retrieval).
- **Optional git auto-commit and push.** Turn on `git.autoCommit` and every note write from any tool commits only the files it touched; add `git.autoPush` to push in the background so your other machines stay in sync. A git failure never blocks a save: if the commit fails the note is still saved, and if the push fails the commit stays local until the next push. Each commit names the assistant that made it as git's committer (you stay the author), and `note_history`, `diff_note` and `revert_note` let any assistant see who changed a note, what changed, and put it back.
- **Limits for web clients.** Serve a connection read-only, limit it to named folders (`/mcp/personal` sees only what its scope includes), or lock a single note with `locked: true`. See [docs/mcp-setup.md](docs/mcp-setup.md#read-only-and-scoped-connections).
- **Writes that say what they broke.** When a write leaves a problem `big-brain doctor` would flag, such as a `[[link]]` to no note, a second `## Log` heading, a title another note already has, or links elsewhere left broken by a removed alias, the tool's result says so, so the agent fixes it in the same session instead of a later check failing on it. The CLI prints the same to stderr. Problems a note already had aren't repeated.
- **Edits that don't damage notes.** Writes are atomic and locked per note, keep each note's line endings, never append inside a code block or frontmatter, refuse to rewrite frontmatter they can't parse, and refuse to write anywhere that resolves outside the vault (such as through a symlink). [docs/vault-spec.md](docs/vault-spec.md#known-limits) lists the edge cases these don't cover.

big-brain is pre-1.0: it's used daily, but minor versions may still change behavior; see the [changelog](CHANGELOG.md).

## Install

`setup` above does all of this for you; these are the manual steps. Requires Node 22.12 or newer.

```bash
npm install -g @jzhao234/big-brain
```

That puts three commands on your PATH: `big-brain` (the CLI), `big-brain-mcp` (the MCP server over stdio), and `big-brain-mcp-http` (the remote preview below). To try it without installing, `npx @jzhao234/big-brain status --vault ~/brain` works too.

The base install leaves out semantic search's add-on and its native dependencies (several hundred MB). Semantic search is on by default and starts working once the add-on is installed in the same place; until then search uses full-text matching, and `big-brain doctor` says so:

```bash
npm install -g @jzhao234/big-brain @huggingface/transformers@^3.8.1
big-brain index --vault ~/brain   # optional: build the index now rather than on the first search
```

If that install fails while installing `sharp`, a system-wide libvips is the usual cause (Homebrew's `vips`, Arch's `libvips`): run it again with `SHARP_IGNORE_GLOBAL_LIBVIPS=1` in front.

To work on big-brain itself, install from source instead: `git clone https://github.com/jzhao234/big-brain.git && cd big-brain && npm install && npm run build && npm link`. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Quickstart

If you ran `setup`, your vault and skills are already in place. By hand:

```bash
big-brain init ~/brain --name "My Brain"   # scaffold a vault
cd ~/brain
big-brain status                           # look around
big-brain install-skills                   # add the /brain, /capture, /weekly skills
```

<p align="center"><img src="docs/demo.svg" alt="Terminal demo: create a vault, capture a thought, start a project, add tasks, and print the overview" width="780"></p>

Then connect an AI tool (below) and, optionally, seed the vault from your existing AI history.

## Connect your AI tools

For local clients, run `big-brain-mcp`. The vault is chosen by `--vault <dir>` or the `BIG_BRAIN_VAULT` environment variable.

**Claude Code**

```bash
claude mcp add --scope user big-brain -- big-brain-mcp --vault ~/brain
claude mcp list        # expect: big-brain ... ✔ Connected
```

**Codex**

```bash
codex mcp add big-brain -- big-brain-mcp --vault ~/brain
codex mcp list         # expect: big-brain ... enabled
```

**Antigravity CLI (`agy`)**

```bash
agy mcp add big-brain -- big-brain-mcp --vault ~/brain
agy mcp list           # expect: big-brain  stdio  enabled  ...
```

**Claude Desktop / Cursor / other MCP clients:** add to the MCP config (e.g. `claude_desktop_config.json`). `setup` prints this block with the right paths filled in. By hand, use **absolute** paths for both Node and the server: GUI apps are launched without your shell's `PATH`, so neither a bare `big-brain-mcp` nor its `#!/usr/bin/env node` line may resolve (`which node` and `which big-brain-mcp` print them).

```json
{
  "mcpServers": {
    "big-brain": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/big-brain-mcp", "--vault", "/absolute/path/to/brain"]
    }
  }
}
```

**Other local MCP clients:** any client that speaks MCP over stdio works the same way. For clients without MCP, the CLI's `--json` output makes the vault scriptable.

**Remote MCP preview:** Big Brain can expose the same 27 tools through an authenticated Streamable HTTP endpoint:

```bash
export BIG_BRAIN_MCP_TOKEN="$(openssl rand -hex 32)"
big-brain mcp-http --vault ~/brain
# endpoint: http://127.0.0.1:3333/mcp
```

It binds to localhost by default and checks `Authorization: Bearer <token>` before parsing JSON. Bodies are capped at 1 MB (larger requests get HTTP 413 with a JSON-RPC error). Requests without `Origin` are allowed; requests with one require an exact match in `--allowed-origins` / `BIG_BRAIN_MCP_ALLOWED_ORIGINS`, which defaults to empty and refuses browser origins. Keep it behind an HTTPS reverse proxy or secure tunnel; never expose the plain HTTP listener directly. The static token is not an OAuth implementation, so browser connectors that require OAuth (ChatGPT's custom MCP servers, for one) need an OAuth gateway in front: with `--auth cloudflare-access`, Cloudflare Access signs you in and Big Brain checks the JWT Access forwards instead of a token. See [docs/mcp-setup.md](docs/mcp-setup.md#remote-streamable-http-preview).

**Browser fallback (claude.ai / ChatGPT):** the zero-infrastructure option is to connect the AI to your vault's **GitHub repo** so it can read the markdown directly, and write it where the connector allows (some GitHub connectors are read-only; you also lose the computed overview/search/task tools, since it's raw file access). See [docs/browser-github-connector.md](docs/browser-github-connector.md) and paste [prompts/browser-github-instructions.md](prompts/browser-github-instructions.md).

Then teach the assistant how to use the vault: Claude Code reads the vault's `CLAUDE.md` automatically when you work inside the vault folder; elsewhere, and for other tools, paste [`prompts/agent-instructions.md`](prompts/agent-instructions.md) into their custom instructions.

## Using it: load and save

The whole point is that you never re-feed context. The assistant **loads** a small, relevant slice on demand and **saves** small pieces as you work. You just talk to it.

**Load:** orient at the start, pull details as needed:

| You want to… | In Claude Code | CLI |
| --- | --- | --- |
| "What am I working on?" | `/brain` | `big-brain status` |
| Find notes about X | *"search my brain for X"* | `big-brain search X` |
| Read one note | *"read the Auth project"* | `big-brain show "Auth"` |
| See tasks / projects | *"what's due?"* | `big-brain tasks`, `big-brain projects` |
| Pull surrounding context | *"what's related to X?"* | `big-brain related X` |

**Save** as decisions, progress, and ideas happen (append-first; never destructive):

| You want to… | In Claude Code | CLI |
| --- | --- | --- |
| Stash a stray thought | `/capture <text>` | `big-brain capture "…"` |
| Log a decision / progress | *"log that I shipped X"* | `big-brain daily --log "…"` |
| Add a task | *"add a task to project Y"* | `big-brain task add "…" --note Y` |
| Finish a task | *"mark that done"* | `big-brain task done <id>` |
| Start a project | *"new project: …"* | `big-brain project new "…"` |
| Add to a note | *"add that to the Auth note's Log"* | `big-brain append "Auth" --heading Log -- "- …"` |
| Fix a passage | *"Auth's summary is out of date, fix it"* | `big-brain edit "Auth" --old "…" --new "…"` |
| Change metadata | *"set Auth's due date to …"* | `big-brain frontmatter "Auth" due=2026-11-01` |
| Retire a note | *"archive that note"* | `big-brain archive "Auth"` |
| Undo a change | *"who changed Auth yesterday? put it back"* | `big-brain history "Auth"`, then `big-brain revert "Auth" --to <hash>` |

**Review:** `/weekly` runs a guided pass: triage the inbox, prune projects, reschedule overdue tasks, fix broken links, and **consolidate**: `big-brain doctor` flags Summaries that fell behind their Log, bloated notes and near-duplicates, and the review proposes Summary refreshes, Log trims, merges and stale-fact fixes for your approval. Capture and search keep a brain useful; consolidation keeps it trustworthy.

## Session context: the right note, before you ask

`big-brain context` prints what an agent should know about the directory it starts in, so a session-start hook can hand it over without anyone remembering to look:

1. **The repository's own note.** The directory's git remote is matched against `repos:` in note frontmatter, by its full path (`owner/repo`, or `group/sub/repo`); write an entry as a URL (`https://gitlab.example.com/group/repo`) to pin its host when the same path exists on two hosts. Exactly one owning note is loaded: its `## Summary` section (or the text before its first section), status, and open tasks. Notes that list the repo under `related_repos:` are named, not loaded. If two notes claim the same repo, none is loaded and `doctor` reports it, so one client's notes never leak into another's session.
2. **A path rule.** Otherwise the longest matching rule in `brain.config.json` decides: which notes to summarize and which folder's active projects to list.
3. **The active projects**, when nothing else matches.

```yaml
---
type: project
repos: [acme/widget]          # this note owns these repositories
related_repos: [acme/infra]   # mentioned, never loaded
---
```

```json
"context": {
  "maxChars": 4000,
  "paths": [
    { "path": "~/work", "notes": ["Estate"], "projects": "work/projects" },
    { "path": "~", "projects": "" }
  ]
}
```

Output is capped at `maxChars` (default 4000) and ends with a pointer to the vault, so the agent reads more only when it needs to. `--format claude|codex|agy` wraps the text in that agent's session-start hook output; in those formats the command reads the hook's JSON from stdin for the working directory, and on any problem it prints nothing and exits 0, so a hook can never break a session. Register it as a session-start command hook:

- **Claude Code**: a `SessionStart` hook in `agents/claude/settings.json`, which `big-brain agents install` merges into `~/.claude/settings.json`:
  ```json
  "hooks": { "SessionStart": [ { "hooks": [ { "type": "command", "command": "big-brain context --format claude" } ] } ] }
  ```
- **Codex**: a `SessionStart` command hook in `~/.codex/hooks.json` running `big-brain context --format codex`. Codex asks you to trust a new hook once per machine.
- **Antigravity**: a `SessionStart` command hook in `~/.gemini/config/hooks.json` (an `agents/agy/files/hooks.json` in the vault links there) running `big-brain context --format agy`.

Set `BIG_BRAIN_VAULT` for the hook, or add `--vault <dir>` to the command.

### Session end: a reminder to log

Saving still depends on the agent choosing to. `big-brain unlogged` closes the gap at the end of a turn: it lists the commits in the current repository, by you, that are newer than the last change to the note that owns the repository (or today's daily note when no note does). As a Claude Code `Stop` hook it asks the agent, once per batch of new commits, to add a Log line before it finishes:

```json
"hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "big-brain unlogged --format claude", "timeout": 20 } ] } ] }
```

The agent gets the commit subjects, quoted as data, and the note's name, and decides what is worth a line; "nothing to add" is a fine answer, and it is not asked again about the same commits. Only commits in the checked-out history count that you authored during the session and within the last day, never merges, other people's commits or another worktree's branch; and the vault's own repository, in any worktree, is skipped. "Recorded" means the note changed after the commit (for unowned work, today's or yesterday's daily note). The hook reads the session transcript for its start time only, writes nothing to the vault, keeps one small record per session under `$XDG_STATE_HOME/big-brain/stop-hook/`, and when anything is missing or fails it lets the agent stop. Run `big-brain unlogged` by hand to see the same list, or `--format json` for scripts.

## Skills

Three skills wrap the tools into commands, for Claude Code and Antigravity (`/brain`) and Codex (`$brain`):

- **`brain`:** load the overview and switch into brain-aware mode for the session
- **`capture`:** zero-friction capture to the inbox
- **`weekly`:** a guided weekly review

`big-brain agents install claude codex agy` installs them for each agent (see below). They are copied, not linked, since the package path changes between versions, and kept current: a copy you haven't edited is updated when big-brain ships a newer one, and an edited copy is kept and reported (`--replace` backs it up and copies big-brain's). A skill of the same name in `agents/<agent>/skills/` replaces the bundled one, and then follows the vault instead of big-brain. `big-brain install-skills` still copies the Claude versions into `~/.claude/skills` (`--force` overwrites). Each is written once in `skills/source/` and rendered for each agent the same way as your own skills (below). They're path-agnostic: they call the `big-brain` CLI / MCP tools and resolve the vault from `BIG_BRAIN_VAULT` (or `--vault`), so the same skill works on every machine.

## Agent profiles: your agent setup in the vault

Your coding agents' personal setup (skills, global instructions, hooks, the status line, a few settings) can live in the vault too, so every machine gets the same setup from one command and a change made on one machine reaches the others through git.

```
agents/claude/instructions.md   -> ~/.claude/CLAUDE.md
agents/claude/skills/<name>/    -> ~/.claude/skills/<name>   (one link per skill)
agents/claude/files/**          -> ~/.claude/**              (one link per file: statusline.sh, hooks/…)
agents/claude/settings.json     -> merged into ~/.claude/settings.json
agents/codex/instructions.md    -> ~/.codex/AGENTS.md
agents/codex/skills/<name>/     -> ~/.codex/skills/<name>
agents/codex/config.toml        -> merged into ~/.codex/config.toml
agents/agy/instructions.md      -> ~/.gemini/config/AGENTS.md
agents/agy/skills/<name>/       -> ~/.gemini/config/skills/<name>
agents/agy/files/**             -> ~/.gemini/config/**
agents/agy/settings.json        -> merged into ~/.gemini/antigravity-cli/settings.json
agents/git-hooks/<hook>         -> ~/.config/git/hooks/<hook>  (git hooks for every repository; sets core.hooksPath)
```

```bash
big-brain agents status                    # linked, missing, edited here, or only on this machine
big-brain agents install --dry-run         # show the plan
big-brain agents install                   # link everything (agents with a profile; or name them)
big-brain agents save claude statusline.sh --setting statusLine    # capture a local change
big-brain agents save codex skills/my-skill --setting tui.status_line
big-brain agents render                    # write each agent's copy of agents/skills/<name> (below)
```

How it stays safe:

- **Links, not copies.** Edit a skill or script in the vault (or through the link) and every machine has it after `git pull`. Everything else in `~/.claude` / `~/.codex` (other skills, history, credentials) is never touched.
- **Nothing unmanaged is replaced unless you say so.** A file in the way is reported; `--replace` moves it to a timestamped backup under `~/.local/state/big-brain/backups` (outside every agent folder, so a backed-up skill is never picked up) with a restore manifest, then links the vault's.
- **Settings merge three ways.** big-brain remembers what it applied on each machine: a value you edited locally is reported, not overwritten (`--replace` takes the vault's); a value you never touched follows the vault; a key dropped from the vault is removed only if it wasn't edited. A setting whose shape changes (an object here where the vault now wants a single value, or the other way round) is reported and left whole until `--replace`. Claude hooks are matched by event, matcher, and command, so changing a timeout updates the hook instead of registering it twice. TOML is edited line by line (comments, trust entries and hook hashes stay put), and any edit that would change more than the managed keys is refused.
- **Plan first, then write, and roll back on failure.** For each agent, every link and settings change is validated before the first write; a refusal leaves that agent's setup untouched (agents named together install one after another, so an earlier one stays installed), and if a step still fails midway the steps already done are undone (if even that fails, nothing is deleted and the error says where the originals are). Nothing is written through a symlinked folder, and a settings file kept as a symlink (e.g. in a dotfiles repo) stays a symlink. `--prune` removes links whose vault file was deleted.
- **`save` refuses known secret and state files.** Whole settings files, `.credentials.json`, `auth.json`, `.env` files, history, sessions, caches and databases are refused, whatever their capitals; save individual settings with `--setting`. It doesn't inspect contents, so review the files and `--setting` values you save (an `env.API_KEY` setting would be copied as is).
- **Codex hooks stay local.** Codex asks you to trust each hook on each machine, so hook registrations are not managed for Codex. Claude Code users: review new hooks with `/hooks`. Status warns when Codex's `AGENTS.override.md` overrides `AGENTS.md`.
- **Git hooks apply to every repository.** Hooks in `agents/git-hooks/` (named after the hook: `pre-commit`, `pre-push`…, and executable) are linked into the folder the global `core.hooksPath` names, so every repository on the machine runs them, whichever person or agent commits. When `core.hooksPath` is unset, big-brain uses `~/.config/git/hooks` (under `$XDG_CONFIG_HOME` when set) and sets it, but only once a hook links. A relative `core.hooksPath` is reported, never changed. With `core.hooksPath` set, git skips each repository's own `.git/hooks`, so a hook here should run the repository's hook of the same name itself (`$(git rev-parse --git-common-dir)/hooks/<name>`). A repository that sets its own `core.hooksPath` (husky, lefthook) skips these hooks. They come with a full `agents install`, not when you name agents.
- **Antigravity split layout.** agy keeps its customizations in `~/.gemini/config/` and its CLI settings next door in `~/.gemini/antigravity-cli/settings.json`, so big-brain links agy's instructions, skills, and files into `~/.gemini/config/` and merges `agents/agy/settings.json` into `~/.gemini/antigravity-cli/settings.json`; `mcp_config.json` and `config.json` are agy's own and never linked. Its `AGENTS.md` lives under `~/.gemini/config/` rather than `~/.gemini/GEMINI.md`, which the Gemini CLI also reads.

### One skill for every agent

Claude Code, Codex and Antigravity read the same kind of `SKILL.md`, but each wants something slightly different: Codex runs a skill as `$name` and reads its picker metadata from `agents/openai.yaml`, Claude Code has its own frontmatter keys (`argument-hint`, `disable-model-invocation`), and Antigravity accepts only `name` and `description`. Instead of keeping three copies that drift apart, write the skill once in `agents/skills/<name>/` and let `big-brain agents render` write each agent's copy into `agents/<agent>/skills/<name>/`, where `install` links it as usual.

```markdown
---
name: test
description: >
  Add or improve tests. Use when the user types {{/test}} or asks for tests.
agents: [claude, codex, agy]        # optional; default: every agent with a profile
invocation: explicit                # optional: only when the user asks by name
claude:
  argument-hint: "[file or module]"
codex:
  openai:                           # becomes agents/openai.yaml
    interface:
      display_name: "Test"
      short_description: "Write behavior-focused tests for a change"
      default_prompt: "Use {{/test}} to cover this change."
---

# test

...instructions, written once...

<!-- only: codex -->
A line only Codex needs.
<!-- /only -->
```

- `{{/name}}` becomes `/name`, or `$name` for Codex; `{{agent}}` is the agent's name (Claude, Codex, agy) and `{{agent.name}}` its id. Other `{{...}}` text is left alone.
- `invocation: explicit` sets `disable-model-invocation` for Claude Code and `policy.allow_implicit_invocation: false` for Codex. Antigravity has no such setting, so its description gets a sentence saying to run the skill only when the user asks for it by name.
- A map named after an agent holds frontmatter for that agent only, over the shared keys (a different `description` too). Every Markdown file in the folder is a template; scripts and other files are copied byte for byte.
- Rendering is deterministic, so a copy can be checked against its source. Each generated `SKILL.md` starts with a comment naming its source and a hash of what render wrote. A copy edited by hand (through the link in `~/.claude/skills`, say) is reported and never overwritten unless `--replace`, which backs it up first; a hand-written folder in the way is treated the same. `--prune` removes copies whose source is gone (an edited one only with `--replace` too).
- `big-brain agents render --check` writes nothing and exits 1 when any copy differs from its source, for CI. `agents status` and `install` list the same problems; `install` never renders, and render never commits, so commit the source and its copies together.
- Skills with no source in `agents/skills/` stay hand-written per agent, for a skill that really has to work differently in each one.

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` are honored. The folder name is `folders.agents` in `brain.config.json` (default `agents`), and it is never indexed as notes.

## Use it on multiple machines

Make the vault a git repo with a remote (`setup` and `init` don't do this: run `git init`, add a remote, and push), and from then on this is just git: **clone it on each machine, and each machine runs its own `big-brain-mcp` against its own clone.** Git keeps them in sync.

- **Write side: automatic.** Set `git.autoCommit` (and `git.autoPush`) in `brain.config.json` and every note write, from any tool on any machine, is committed and pushed (best-effort). See [docs/vault-spec.md](docs/vault-spec.md#auto-commit).
- **Read side: pull before you start.** Add a `SessionStart` hook so a session always opens on the latest:

  ```json
  // ~/.claude/settings.json
  "hooks": { "SessionStart": [ { "hooks": [ { "type": "command",
    "command": "git -C \"$HOME/brain\" pull --ff-only --quiet 2>/dev/null || true" } ] } ] }
  ```

  `--ff-only` means a pull never clobbers local work. (Or just `git -C ~/brain pull` by hand.)

On a fresh machine: install big-brain (above), `git clone` your vault, `big-brain agents install`, register the MCP server. Four commands and your notes, skills, instructions, hooks, and status lines match your other machines.

## Seed it from your existing AI history

An empty brain is useless; the fastest way to a useful one is extracting what your LLMs **already know about you**. Every assistant you've used heavily (ChatGPT, Claude, Gemini) has months of context about your projects, preferences, and goals sitting in its memory and chat history. Seeding pulls that out, once, into files you own.

**1. Run the seed interview in each LLM you use.** Copy the prompt from [`prompts/seed-interview.md`](prompts/seed-interview.md) into each assistant, ideally the account with the most history, with memory/personalization enabled. It's a structured export interview: profile, current projects, stack, how you like to work with AI, goals, people, routines, standing constraints, open loops, and blind spots. It instructs the model to be concrete, mark inferences `(inferred)`, and write "No data" instead of inventing, so the output is honest enough to build on.

**2. Save each output into the vault's `inbox/`** as one file per model (`inbox/seed-chatgpt.md`, `inbox/seed-claude.md`, …). Don't organize anything yet: capture first is the whole inbox philosophy.

**3. Triage.** Ask a vault-connected assistant to run the **`process-inbox`** MCP prompt (or just say *"triage my inbox"* / run `/weekly` in Claude Code). It merges duplicates across models (different LLMs know different slices of you, and they mostly complement rather than conflict), then turns the material into real structure: projects with tasks for everything in flight, `people/` notes, a preferences note your agent instructions can point at, reference notes for your stack/setup, and open loops as tasks. You confirm per item; raw exports can be kept in `archive/` for provenance.

**4. Repeat occasionally.** Models keep accumulating context about you; re-running the interview every few months and triaging the diff keeps the vault ahead of any one provider's memory.

**Leaving Mem?** Mem (mem.ai) becomes read-only on 2026-12-18 and shuts down on 2027-01-15. Export from Mem (Settings → Exports → My Computer), unzip it, and bring it in:

```bash
big-brain import mem ~/Downloads/mem-export --dry-run   # see what would happen
big-brain import mem ~/Downloads/mem-export             # notes land in imports/mem, one commit
```

Each note becomes one file named by its title, with its frontmatter kept and `imported_from: mem` added. Links between notes become `[[wikilinks]]`, links to attachments point at the copied files, and each collection becomes a tag on its notes. Mem doesn't document its file format, so anything the importer doesn't recognize stays as written, and it lists links it couldn't resolve. It never replaces a file: running it again adds only what is missing. The older single-file `export.json` works too.

Two more seeding paths worth knowing: if you already keep an **Obsidian vault**, big-brain can adopt it in place (add a `brain.config.json`, map your folder names via the `folders` config; see [docs/vault-spec.md](docs/vault-spec.md)); and a **work session with a vault-connected agent seeds as a side effect**: the agent instructions tell it to create projects and capture facts as you work, so the brain fills in from real activity even if you skip the interview.

## The vault

```
brain/
├── BRAIN.md          # index & ground rules
├── CLAUDE.md         # agent instructions (picked up by Claude Code)
├── brain.config.json
├── inbox/            # capture now, organize later
├── daily/            # one note per day: focus, log, tasks
├── projects/         # one file per project: goal, tasks, log
├── areas/            # ongoing responsibilities
├── notes/            # evergreen knowledge, densely [[linked]]
├── people/           # one note per person
├── reference/        # external facts, docs, how-tos
├── archive/          # nothing is deleted, only archived
└── templates/        # daily/project/note/person templates
```

Notes are markdown + YAML frontmatter (`type`, `tags`, `status`, `due`…). Tasks are `- [ ]` checkboxes with [Obsidian Tasks](https://publish.obsidian.md/tasks/)-style metadata: `📅 2026-03-01` due, `⏫` priority, `✅` done-date. Full details in [docs/vault-spec.md](docs/vault-spec.md).

## See it: the web UI

`big-brain ui` opens the vault in a web page at `http://127.0.0.1:3334/`: a graph of every note and the wikilinks between them, the folder tree, a matrix that counts the links between folders (or areas, or note types), and a reader for the note you pick, with its backlinks. It only reads; nothing in it changes the vault.

- **Graph.** Scroll or pinch to zoom, drag to pan, click a dot to open the note: its own links are solid lines, the notes that link to it dashed. Select a group in the legend to highlight it. Filters leave out daily notes, the archive, or notes with no links, and Show narrows the graph to the open note and its neighbors.
- **Folders.** The vault's folders, with arrow-key navigation. Search (press `/`) narrows the tree and the graph as you type, lists full-text matches under the box, and finds a tag exactly with `#tag`.
- **Matrix.** Each cell counts links from the row's notes to the column's; select one to list them. Links inside one group sit on the diagonal, on their own scale.
- **History.** The note reader lists the note's commits, newest first: when, who made the change (the assistant, for writes made through one), and what it did. Open a commit to see what it changed, with the changed words marked. There is no revert button; use `big-brain revert` or `revert_note` for that.
- **Health.** With no note open, the panel runs the vault checks `big-brain doctor` runs (broken links, overdue tasks, stale summaries…): problems first, grouped by rule and note, with suggestions folded away below them, and each path linked to its note.
- **Links you can share.** The address bar names the open note (`#note=…`), so Back, Forward and a bookmark all work, and Back returns to where you were reading.

It works on a phone too, with a tab for each pane. It listens on loopback only. To reach it from a phone or another computer, serve it from the remote MCP server behind Cloudflare Access with `--ui` ([docs/mcp-setup.md](docs/mcp-setup.md#the-web-ui-on-the-same-hostname)).

## MCP tools

| Tool | What it does |
| --- | --- |
| `brain_overview` | Orient: active projects, due/overdue tasks, inbox, recent notes |
| `search_notes` | Full-text and semantic search with type/tag/folder/status filters, and `since`/`until` for when a note last changed |
| `read_note` / `list_notes` | Read by path, title, or alias; browse by folder/type/tag |
| `create_note` / `append_note` / `edit_note` / `replace_note_body` | Write notes (append is the safe default; `edit_note` changes one exact passage, in a note of any size) |
| `update_frontmatter` / `archive_note` | Metadata changes; non-destructive delete |
| `capture` | Quick capture to inbox |
| `daily_note` / `daily_log` | Daily notes and timestamped work journal |
| `list_projects` / `create_project` / `set_project_status` | Project lifecycle |
| `list_tasks` / `add_task` / `complete_task` / `update_task` | Checkbox tasks across the vault; `update_task` reschedules, reprioritizes, rewords, reopens, or cancels one in place |
| `note_links` | Outgoing links + backlinks for a note |
| `related_notes` | Related notes with reasons: links, co-citations, rare shared tags, title mentions, semantic similarity |
| `note_history` / `diff_note` / `revert_note` | A note's commits (who, when, which assistant), what one changed, and putting a note back as it was after a commit (committed when `git.autoCommit` is on) |
| `list_tags` / `vault_health` | Tag census; broken links, frontmatter that doesn't parse, stale projects, Summaries behind their Log, bloated/duplicate notes, overdue tasks |

Plus three MCP prompts: `orient`, `weekly-review`, `process-inbox`.

Every client also gets short server instructions when it connects: read the vault before answering about your work, and save decisions, progress, action items and durable facts as they come up, without being asked, following the vault's own `AGENTS.md` or `CLAUDE.md` when it has one. Clients that pass server instructions to the model (Claude Code does) use the brain proactively with no setup; for one that doesn't, paste [prompts/agent-instructions.md](prompts/agent-instructions.md) into its custom instructions.

## CLI

```
big-brain setup [dir]           one-step install + connect
big-brain init [dir]            scaffold a vault        big-brain tasks [-p X] [-t tag] [--due-by D]
big-brain status                overview                big-brain task add|done ...
big-brain search <query>        search (hybrid if on)   big-brain projects [--status active]
big-brain show <note>           print a note            big-brain project new|status ...
big-brain new <title>           create a note           big-brain links <note>
big-brain related <note>        related notes + why     big-brain tags
big-brain capture <text>        quick capture           big-brain doctor
big-brain daily [--log "..."]   daily note / journal    big-brain index [--status|--rebuild]
big-brain append <note> <text>  append [--heading H]    big-brain frontmatter <note> k=v ...
big-brain archive <note>        archive (non-destructive delete)
big-brain history <note>        its commits: who, when, which assistant
big-brain diff <note> [--commit H | --since H]   what a commit changed, or everything since one
big-brain revert <note> --to H  put it back as it was after commit H
big-brain edit <note> --old T --new T   replace one exact passage (--all for every match)
big-brain agents status|install|save|render   agent setup from the vault (see Agent profiles)
big-brain ui                    browse the vault: graph, folders, link matrix (read-only)
big-brain context               what an agent should know in this folder (a session-start hook)
big-brain unlogged              your commits here that the vault hasn't recorded (a Stop hook)
big-brain import mem <export>   bring in a Mem export [--folder F] [--dry-run]
big-brain install-skills        add Claude Code skills  big-brain mcp   run the MCP server
big-brain mcp-http              run the remote MCP server (see Connect your AI tools)
```

`search`, `related`, `tasks`, `projects`, `history`, and `doctor` take `--json` for scripting. `task done` and `task update` take a task id or its text: a task's whole text wins over longer tasks that contain it, and an ambiguous fragment lists the candidates. Put `--` before `append` text that starts with `-` (a list item), or it is read as an option. `frontmatter` reads each value as YAML, like `key: value` in the file: `'tags=[work, llm]'` is a list, `due=2026-11-01` stays a date string, and `key=null` (or `key=`) removes the key. Quote any assignment that contains spaces, or the shell splits it into separate arguments.

## Design principles

1. **Files over databases.** Markdown you can read in 30 years beats any app.
2. **The human owns the vault; agents are guests.** Agents append and capture freely, but rewriting and archiving are deliberate acts.
3. **Deterministic beats clever.** Search + links + tags retrieves reliably and works offline; the semantic layer is fully local, falls back to full-text when it can't run, and is *fused with* exact search, never a replacement for it.
4. **Model-agnostic by construction.** Everything goes through MCP or the filesystem; nothing assumes a particular AI vendor.

## Contributing and support

Bug reports and focused pull requests are welcome; read [CONTRIBUTING.md](CONTRIBUTING.md) first, since it explains what's in scope. Report security problems privately as described in [SECURITY.md](SECURITY.md), not in a public issue.

```bash
npm install
npm run typecheck && npm run lint && npm test
npm run build
```

## Follow along

big-brain is a side project, built in the open. If it's useful to you, a star helps other people find it. To hear about new releases and whatever I build next, use **Watch → Custom → Releases** on this repo, or follow [@jzhao234](https://github.com/jzhao234) on GitHub.

MIT © Junhao Zhao
