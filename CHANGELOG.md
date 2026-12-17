# Changelog

All notable changes to big-brain. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/) (below 1.0, a minor version may change behavior).

## Unreleased

### Fixed

- The add-on install advice for a source checkout (in `doctor` and the docs) no longer says `--package-lock=false`, which re-resolved every other dependency, so a checkout's Biome and TypeScript drifted from the lockfile and its lint could fail. It's now `npm install --no-save @huggingface/transformers@^3.8.1`. The advice, the README and CONTRIBUTING also say what to do when installing sharp fails because a system-wide libvips was found: rerun with `SHARP_IGNORE_GLOBAL_LIBVIPS=1`.

## 0.6.2 (2026-12-17)

### Added

- Writes report what they broke. When an MCP write tool or a CLI write command leaves a problem that `big-brain doctor` flags (a wikilink that resolves to no note, an ambiguous link, a repeated sibling heading, a title or alias another note has, a repository another note already lists under `repos:`, or links left resolving to nothing, or to a tie between filenames, by a changed title or a removed alias), the tool result gets a second text block listing them (at most ten), and the CLI prints them to stderr. Only problems the write introduced are listed: ones the note already had are left to `doctor`, and a repeated heading counts only when the write adds copies that no earlier repeat of that heading accounts for, so renaming, moving or deleting sections doesn't warn. `big-brain import mem` reports on the notes it adds. Failed writes and read tools are unchanged.

### Changed

- js-yaml 5, set up to read and write frontmatter as js-yaml 4 did: its numbers (`0b10`, `+0x1F`; `-.5` stays text), complex keys read as strings, an empty or comment-only block read as no keys (js-yaml 5 alone refuses it), and the quotes js-yaml 4 kept on YAML 1.1 lookalikes (`'no'`, `'12:30'`) and on strings starting with `-`, `?` or `:`. Replaying the 320 frontmatter blocks of a real vault through both gives the same values and byte-identical writes, rendered skills and web UI values. One difference remains: a `<<:` merge whose override repeats a numeric key (`{<<: *b, 1: new}`) now fails to parse, a js-yaml 5 bug; doctor reports such a note as bad frontmatter. The package ships its own types, so `@types/js-yaml` is gone.
- The README says plainly that the vault is a local folder and that git and GitHub are optional.

## 0.6.1 (2026-12-15)

### Fixed

- Python's `__pycache__` folders and Finder's `.DS_Store` files are never part of a skill or an agent profile. Before, once a skill's script had been imported (by the vault's tests, or by an agent running it through its link to the vault), `agents render` copied the bytecode into every agent's copy, `agents render --check` reported those copies behind their source (or edited by hand, when the bytecode was in a copy), `agents install` linked `files/` bytecode into the agent's home, `agents save` copied it into the vault, and a `__pycache__` directly in a skills folder stopped render and install as a skill with no SKILL.md. Now they are skipped everywhere, an installed bundled skill that only gained them stays in place, `agents save` refuses one named outright, and a symlink inside one is still refused.
- One upgrade note: a copy that 0.6.0 or earlier rendered from a source that held `__pycache__` shows once as edited by hand; `agents render --replace` renders it again, backing up the old copy first.

## 0.6.0 (2026-12-15)

The first release since 0.4.0. It includes the 0.5.0 changes below, which were prepared but never published.

### Added

- `search_notes` and `big-brain search` take `since` and `until` (YYYY-MM-DD) to keep notes changed in that window, by file time, in full-text and semantic results alike.
- `big-brain import mem <export>` brings in a Mem (mem.ai) export, the unzipped folder or the older `export.json`: one note per file named by title (frontmatter kept, `imported_from: mem` and `mem_file` added), links between notes as wikilinks, attachments copied and relinked, collections as tags, `--dry-run`, and one commit. It never replaces a file, so running it again adds only what is missing, and it never follows a symlink out of the export. Mem goes read-only on 2026-12-18.
- The web UI shows a note's history (each commit: when, which assistant, what it did, and its diff on demand, with the changed words marked) and, on the overview, the vault checks `big-brain doctor` runs: problems grouped by rule and note, suggestions folded away below them, paths in a finding linked to their notes. Both are read-only, and both respect a scoped vault. New API routes: `/api/history`, `/api/diff`, `/api/health`.
- Read-only and scoped connections. `--read-only` on `mcp-http`, `mcp` and `big-brain-mcp` offers only the tools that read and refuses every write. Scopes in `brain.config.json` (`"scopes": {"personal": {"include": ["life", "inbox"]}}`) limit a connection to named folders and files: `mcp-http` serves each at `/mcp/<name>`, `mcp-http --scope <name>` serves one scope alone (for its own sign-in), and `big-brain-mcp --scope <name>` does the same over stdio. Notes outside a scope are never read, history included, and writes outside it are refused, symlinked folders included.
- `locked: true` in a note's frontmatter makes every big-brain write to that note refuse, the lock's own removal included.
- Note history over MCP and the CLI: `note_history` (`big-brain history`) lists the commits that changed a note, newest first, following it into the archive; `diff_note` (`big-brain diff`) shows what one commit changed, or everything since one, uncommitted edits included; `revert_note` (`big-brain revert --to <hash>`) puts a note back byte for byte as it was after a commit, as a new commit. Only hashes from the note's own history are accepted, and revert refuses unless the file is exactly its last committed version.
- Every commit made through an MCP tool names the assistant as git's committer (Claude Code, Codex, ChatGPT, or the name the client sends; remote clients by their User-Agent), with you as the author, so the history shows which assistant changed what. A `GIT_COMMITTER_NAME` in the server's environment still wins.
- `big-brain unlogged` lists your commits in the current repository that are newer than the last change to its owning note (or today's daily note). With `--format claude` it is a Claude Code `Stop` hook that asks the agent, once per batch of new commits, to log them before it finishes. It counts only commits you authored in the checked-out history during the session (and the last day), skips merges, other people's commits and the vault's own repository, quotes commit subjects as data, and never blocks the agent on an error or a missing session start.
- A read-only web UI: `big-brain ui` serves it on loopback, and `big-brain mcp-http --ui` serves it at `/` behind Cloudflare Access, signed in like `/mcp`. It shows the vault as a force-directed graph of notes and wikilinks (colored by folder, area or type, with a legend that highlights a group, filters for daily notes, the archive and unlinked notes, and a view of one note's neighborhood), the folder tree, a matrix of link counts between groups, and a note reader with properties, backlinks and working wikilinks, heading links included. Search narrows the graph and tree as you type, lists full-text hits, and finds a tag exactly with `#tag`. It works on a phone, with a tab per pane. Note text is rendered as text, never as HTML, under a strict Content Security Policy, and the API returns a note only by its exact path.
- `mcp-http` limits each client to 600 requests a minute on `/mcp`, and as much again on the web UI, answering 429 past that. The limit runs before the token or Access check, so credentials can't be guessed without end. Behind Cloudflare Access, where every request arrives from the tunnel's local address, a client is the address Cloudflare reports in `Cf-Connecting-IP`; otherwise it is the connection's address, since a client could forge the header.
- `big-brain agents install` sets up git hooks for every repository on the machine from `agents/git-hooks/` in the vault: it links each hook into the folder the global `core.hooksPath` names (`~/.config/git/hooks` when unset, and then sets it), with the same plan-first, backup and rollback rules as agent profiles. `agents status` reports them. Use it for a hook every commit should pass, such as a secret scan, whether you or an agent commits.
- The MCP server sends instructions when a client connects, telling the assistant to read the vault before answering about your work and to save as it goes without being asked: a dated Log line for decisions and progress (`daily_log` when no note owns it), `capture` for things with no home yet, `add_task` for action items, a linked note for durable facts, and the vault's own `AGENTS.md` or `CLAUDE.md` over these defaults. Before, an assistant with no custom instructions (a browser chat, for example) only wrote when you asked, because tool descriptions say what a tool does, not when to use it.
- Every MCP tool declares tool hints (MCP annotations): the 12 tools that only read (`brain_overview`, `search_notes`, `read_note`, `list_notes`, `list_projects`, `list_tasks`, `list_tags`, `note_links`, `related_notes`, `note_history`, `diff_note`, `vault_health`) are marked read-only, writes say whether they only add (a new note, task or line) or can change what is there (`create_note` among them, since `overwrite` replaces a note), and no tool reaches outside the vault. Clients use the hints to decide what needs your confirmation: ChatGPT treats any tool without them as a write, so before this it asked before every search.
- `big-brain mcp-http --auth cloudflare-access` runs the remote MCP server behind Cloudflare Access, so ChatGPT's custom MCP servers and other connectors that sign in with OAuth can reach your vault. Access signs you in (and runs the OAuth flow with its Managed OAuth), then forwards each request with a signed JWT; Big Brain checks its signature against your team's published keys, its issuer, its expiry, and the application's AUD tag (`--access-team-domain`, `--access-aud`), and refuses anything else with 401, so a request that bypasses Access gets nothing. The static token stays the default. Setup steps are in [docs/mcp-setup.md](docs/mcp-setup.md#behind-cloudflare-access-chatgpt).

### Changed

- Semantic search is on by default (`embeddings.enabled` now defaults to `true`, and `big-brain init` writes `true`). It runs wherever `@huggingface/transformers` is installed; without it, search and related notes use full-text and link signals with no warning, and `big-brain doctor` notes it once. `big-brain index` explains what to install rather than failing, and the first large index build says so on stderr. `BIG_BRAIN_SEMANTIC=off` turns it off for one process. The `.bigbrain/` cache folder now carries its own `.gitignore`.

### Fixed

- `big-brain agents install` no longer damages an agent's settings when the vault turns an object into a single value (`statusLine: {...}` to `statusLine: null`, or a Codex `[tui]` table to `tui = false`): before, it removed the object's keys but kept the object, leaving `{}` behind and dropping keys even from an object edited here, and `--replace` failed on Codex's TOML. Now the whole object is a conflict, nothing inside it changes, and `--replace` replaces it, its TOML sections included.
- `big-brain agents save` and `install` compare names without regard to case: `.ENV`, `prod.ENV`, `cache.DB` or `HISTORY` inside a skill are refused like their lowercase forms, and `.Credentials.json`, `Settings.json`, `Auth.json`, `Sessions/` or a `claude.md` beside `CLAUDE.md` can't slip past the checks (on macOS and Windows they are the same files as the lowercase ones).
- A scoped connection sees only big-brain's own commit messages about a note. Any other message is free text that could name notes outside its folders ("copy private/Deal.md to notes/Release.md"), so `note_history`, `diff_note` and the web UI show it as hidden.
- `vault_health` no longer holds up the MCP server: dating each note's lines with `git blame` (for the stale-summary check) now runs without blocking, so other requests are answered meanwhile.
- Reading a note's history or the vault's health no longer rewrites git's index: the status checks behind them run with `--no-optional-locks`.
- Search keeps working when semantic search can't: if the `@huggingface/transformers` add-on is missing, `search_notes` and `big-brain search` quietly return the full-text results, and if it is installed but a model fails they warn once and do the same, instead of failing every search.
- A note written through a symlink is written where it really lives, and two paths to one note (a symlinked folder) share one write lock, so concurrent appends can't lose each other's text. A write through a symlink also auto-commits the file it changed.
- Nothing is written, moved or deleted outside the vault through a symlink: the embedding cache, `big-brain index --rebuild`, the lock folder and `archive_note` now check where their path really leads, as note writes already did.
- Archiving a note that was never committed commits its archived copy instead of failing on the old path.
- Task text that is empty apart from markers such as `⏫`, or that holds a line break (including Unicode line and paragraph separators), is refused before anything is written. Before, the task was rewritten and then vanished from listings.
- One malformed frontmatter value (a mapping inside `tags:`, for example) no longer stops the whole vault from loading.
- Links and tags inside double-backtick code spans are ignored, as inside single backticks, and a link between backtick runs that don't pair up is kept.
- `daily_log` and `daily_note` write to the configured daily note, never to a note elsewhere that happens to be named after the date.
- A project or daily template keeps its frontmatter when the title contains quotes, a colon or a `#`, and a template whose YAML anchors refer to themselves works.
- Frontmatter values ending in blank lines keep them when the note is saved.
- `big-brain init --vault <dir>` scaffolds into that folder instead of the current one.
- `big-brain mcp-http`: `/health` answers local probes when `--allowed-hosts` names only the public hostname; allowed hosts match in any case, with a port, or as a bare IPv6 address, and an empty list means none was given; a token containing whitespace is refused at startup (it could never be sent in a bearer header); and every request-body error (an unsupported charset, a corrupt gzip stream) answers as JSON-RPC instead of an HTML error page.

## 0.5.0 (never published)

Prepared on 2026-11-23 but never published to npm; these changes first ship in 0.6.0.

### Added

- `big-brain agents render` writes each agent's copy of a skill from one source in `agents/skills/<name>/`, so a skill is written once instead of kept in three copies that drift apart. It handles what differs between agents: `{{/name}}` becomes `/name` or Codex's `$name`, `{{agent}}` names the agent, `<!-- only: codex -->` blocks hold text for some agents, per-agent frontmatter maps (Codex's `agents/openai.yaml` included) sit over the shared keys, and `invocation: explicit` becomes Claude Code's `disable-model-invocation`, Codex's `allow_implicit_invocation: false`, or a sentence in Antigravity's description, since Antigravity accepts only `name` and `description`. Rendering is deterministic, and each copy carries a hash of what render wrote: a copy edited by hand, or a hand-written folder in the way, is reported and kept unless `--replace` (which backs it up first), `--prune` removes copies whose source is gone, and `--check` exits 1 on any difference, for CI. `agents status` and `install` report the same problems, and `agents save` refuses to write over a rendered skill.

- `edit_note` (MCP) and `big-brain edit <note> --old … --new …` replace one exact passage of a note's body and leave the rest of the note as it was. The passage must match exactly once, overlapping matches included (`replace_all` / `--all` replaces every match), so a stale or ambiguous edit fails instead of landing in the wrong place. It never touches the frontmatter (use `update_frontmatter`) and works on a note whose YAML doesn't parse. Before, changing existing text meant `replace_note_body`, which has the agent retype the whole note, a risk of silently dropping facts in a long note.
- `doctor` reports `stale-summary` (info) when Log entries were added on a later day than the note's Summary (or Overview, or Goal) last changed, the section session context shows. It dates lines with `git blame`, so it runs only in a git vault and skips untracked notes.

### Changed

- `doctor`'s `possible-duplicate` compares runs of five consecutive words instead of the sets of words two notes use, so notes built from one template or about one topic are no longer reported, while copied passages still are. It also runs on vaults of any size: before, it silently skipped vaults with more than 200 notes.
- `big-brain agents install` keeps big-brain's bundled skills current. It records what it copied, so a copy you haven't edited is updated (and backed up) when big-brain ships a newer version, while an edited copy is still kept and reported; `--replace` now also backs up an edited copy and copies big-brain's. Before, an existing copy was never updated, so `/brain`, `/capture` and `/weekly` stayed at whatever version was first installed.
- big-brain's bundled `brain`, `capture` and `weekly` skills are each written once and rendered for Claude Code, Codex and agy. Codex's copies now carry the same instructions as the others, and every copy gains the guardrails only Codex's had: never store secrets, keep frontmatter, tags, tasks and links intact, ask before changing a project's status, and don't commit an auto-committed write a second time.
- The bundled `/brain` and `/weekly` skills (Claude Code, Codex and agy) fix existing text with `edit_note` and keep the Summary current when a Log line changes what it says. `/weekly` refreshes stale Summaries, and for a bloated note it proposes moving old Log entries to an archive note, splitting out only a section that covers a separate topic; the `bloated-note` message says the same.

## 0.4.0 (2026-11-20)

### Changed

- big-brain now requires Node 22.12 or newer. Node 20 reached end of life in April 2026, and current releases of `commander` and `vitest` no longer support it. CI tests Node 22 and 24.

### Security

- Dependencies updated so `npm audit` is clean again: zod 4.6 (memory exhaustion validating oversized collections), body-parser 2.4 (denial of service), hono, @hono/node-server, qs, fast-uri, ip-address and the MCP SDK; dev tooling moves to vitest 5 and Biome 2.

### Added

- Antigravity (`agy`) support. `big-brain setup` registers the MCP server with `agy mcp add` and installs `/brain`, `/capture`, and `/weekly` into `~/.gemini/config/skills` when `agy` is on PATH (`--no-agy` skips it). It checks `agy mcp list` first and never registers when that fails, since `agy mcp add` overwrites a server of the same name.
- `big-brain agents` manages an `agents/agy/` profile: `instructions.md` links to `~/.gemini/config/AGENTS.md`, skills and files link under `~/.gemini/config/`, and `settings.json` merges three ways into `~/.gemini/antigravity-cli/settings.json`.
- `create_note` (MCP) accepts any note type and an optional `folder`, and `big-brain new` takes `--folder`. Built-in types still pick their folder; a custom type such as `brag` or `client` defaults to `notes/` unless a folder is given. Before, the MCP tool rejected every type outside six built-ins and had no way to choose a folder.
- `create_project` (MCP) and `big-brain project new` accept a `folder` (`--folder`), so a vault that keeps projects in more than one place (say `work/projects` and `life/projects`) can file each where it belongs. Without it, projects still go to `folders.projects`.
- `big-brain context` prints what an agent should know about a directory, for session-start hooks: the one note whose `repos:` frontmatter owns the directory's git repository (summary, status, open tasks, and the names of notes listing it under `related_repos:`), else the longest matching `context.paths` rule in `brain.config.json`, else the active projects. `--format claude|codex|agy` emits each agent's hook output; hook formats read the working directory from the hook's stdin and never fail the session. Output is capped by `context.maxChars` (default 4000). `doctor` adds `shared-repo` for a repository claimed by two notes, which loads neither.
- `big-brain doctor` checks three more things: `ambiguous-link` (a wikilink that only matches the filenames of several notes, such as two `fleet.md` in different folders), `duplicate-heading` (two sibling sections with the same heading, where appends only ever reach the first), and `uncommitted-changes` (files left uncommitted in an auto-commit vault).

### Fixed

- A wikilink now resolves to the note whose title or alias matches before a note that only shares its filename: `[[Fleet]]` reaches `projects/Fleet.md` (title "Fleet") rather than a shorter `brag/fleet.md` titled "Fleet brag sheet". After that, non-archived notes win, then shorter paths, then path order, so exact ties no longer depend on scan order.
- Auto-commit retries for up to about two seconds while another git process holds the index lock. Before, the second of two simultaneous writes left its note saved but uncommitted.

## 0.3.2 (2026-10-14)

### Fixed

- `npm audit` reports no vulnerabilities in the installed package. `fast-glob` (which pulled in `micromatch` and `braces`) is replaced by `tinyglobby`, and `gray-matter` (which pulled in an old `js-yaml`, `argparse`, and `sprintf-js`) is no longer used; notes are written byte for byte as before.
- A vault containing a symlink back to one of its own folders no longer runs out of memory while scanning.

### Changed

- An `ignore` pattern ending in a slash (`"private/"`) now hides that folder; before, it matched nothing.

## 0.3.1 (2026-10-13)

### Added

- `big-brain setup [dir]`: one command (`npx @jzhao234/big-brain setup`) installs big-brain globally, creates or adopts a vault, registers the MCP server and skills with Claude Code and Codex when they're installed, and prints config for Claude Desktop and Cursor. Rerunning it changes nothing; `--dry-run` shows the plan.

## 0.3.0 (2026-10-12)

First release on npm: `npm install -g @jzhao234/big-brain`.

### Added

- Authenticated Streamable HTTP MCP server (`big-brain-mcp-http`), a preview for remote clients.
- `update_task` tool and `big-brain task update` to reschedule, reword, reopen, or cancel a task in place.
- CLI commands `archive`, `append`, and `frontmatter`, and `tasks --tag`.
- Agent profiles: keep Claude Code and Codex skills, instructions, hooks, and settings in the vault and install them on any machine (`big-brain agents`).
- `vault_health` / `big-brain doctor` reports notes whose frontmatter doesn't parse.
- Registry metadata (`server.json`) for the official MCP Registry.

### Changed

- `brain.config.json` is validated when the vault opens; a wrong type or an absolute folder path stops with an error naming the field.
- Git auto-commit only commits the notes a write touched, and pushes run in the background.
- Semantic search re-embeds the vault once after upgrading (oversized paragraphs are now split into chunks).

### Fixed

- Note writes are atomic, locked per note, keep line endings, and refuse to land outside the vault, inside code blocks, or inside frontmatter.
- Frontmatter is split on whole-line `---` delimiters, so a body that starts with `---` is no longer lost.
- Obsidian's table-escaped link alias (`[[target\|alias]]`) resolves to its target.
- Dozens of smaller fixes to dates, tasks, templates, related notes, and shutdown behavior; see the commit history.

## 0.2.0 (2026-07-08)

- Optional local hybrid search (full-text plus on-device embeddings), `related_notes`, and the consolidation checks in `doctor`.

## 0.1.0 (2026-07-07)

- First version: markdown vault, MCP server, CLI, git auto-commit, and the `/brain`, `/capture`, and `/weekly` skills.
