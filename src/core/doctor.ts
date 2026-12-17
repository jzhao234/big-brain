import { noteRepos, type RepoRef, sameRepo, summaryHeading } from "./context.js";
import { ADDON_INSTALL, embeddingsAddOnInstalled } from "./embeddings.js";
import {
  isGitRepo,
  lineChangeTimes,
  lineChangeTimesAsync,
  repoPrefix,
  uncommittedFiles,
} from "./git.js";
import type { NoteWrite } from "./note-writes.js";
import { projectStatus } from "./projects.js";
import type { DoctorFinding, Heading, Note } from "./types.js";
import { fencedLines, nameKey, todayISO } from "./util.js";
import { refNameKey, sameRank, type Vault } from "./vault.js";

/** Lint the vault: broken links, duplicate names, stale projects, overdue tasks, hygiene. */
/** When each line of a note was last committed (ms), by `git blame`. */
type LineTimes = (vaultDir: string, note: Note) => number[] | undefined;

const blameNow: LineTimes = (vaultDir, note) => lineChangeTimes(vaultDir, note.path);

/**
 * runDoctor for a server: the one slow step, dating the lines of every note
 * with a Summary and a Log (a `git blame` each), runs without blocking, a few
 * at a time, so the server answers other requests meanwhile.
 */
export async function runDoctorAsync(vault: Vault): Promise<DoctorFinding[]> {
  // Each note's line dates, with the version of the note they were taken for.
  const dated = new Map<Note, number[] | undefined>();
  if (isGitRepo(vault.dir)) {
    const queue = vault
      .notes(false)
      .filter((n) => n.type !== "daily" && staleSummaryInput(n) !== undefined);
    const worker = async () => {
      for (let note = queue.shift(); note !== undefined; note = queue.shift()) {
        dated.set(note, await lineChangeTimesAsync(vault.dir, note.path));
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
  }
  // A note written meanwhile (another request) is a new version: its old
  // dates would not match its lines, and dating it now would block, so it
  // waits for the next run.
  return runDoctor(vault, (_dir, note) => dated.get(note));
}

export function runDoctor(vault: Vault, lineTimes: LineTimes = blameNow): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  const notes = vault.notes(true);
  const active = notes.filter((n) => !n.archived);
  const activePaths = new Set(active.map((n) => n.path));

  // Resolve links once and build inbound edges in one pass. Backlinks-per-note
  // repeatedly scans the vault and becomes cubic when name resolution is linear.
  const incoming = new Set<string>();
  for (const note of notes) {
    const found = linkFindings(vault, note, (target) => {
      if (target.path !== note.path) incoming.add(target.path);
    });
    if (activePaths.has(note.path)) findings.push(...found);
  }

  for (const note of active) findings.push(...frontmatterFindings(note));

  // Duplicate titles/aliases (ambiguous wikilink targets).
  const byName = new Map<string, string[]>();
  for (const note of active) {
    const names = [note.title, ...note.aliases];
    for (const name of names) {
      const key = nameKey(name);
      byName.set(key, [...(byName.get(key) ?? []), note.path]);
    }
  }
  for (const [name, paths] of byName) {
    const unique = [...new Set(paths)];
    if (unique.length > 1) {
      findings.push({
        severity: "warning",
        rule: "duplicate-name",
        message: duplicateNameMessage(name, unique),
      });
    }
  }

  for (const note of active) findings.push(...headingFindings(note));

  // Semantic search is on but can't run: say so once here, since search
  // itself falls back quietly.
  if (vault.config.embeddings.enabled && !embeddingsAddOnInstalled()) {
    findings.push({
      severity: "info",
      rule: "semantic-search-off",
      message: `Search uses full-text matching only: semantic search needs @huggingface/transformers, which isn't installed (${ADDON_INSTALL}). Set embeddings.enabled to false to stop this note.`,
    });
  }

  // Uncommitted notes in an auto-commit vault: a commit that failed (e.g. a
  // held index.lock) or an edit made outside big-brain.
  if (vault.config.git.autoCommit) {
    // A scoped vault reports only files in its own folders (git lists paths
    // from the repository's root).
    const prefix = vault.include ? repoPrefix(vault.dir) : "";
    const dirty = uncommittedFiles(vault.dir).filter(
      (p) =>
        vault.include === undefined ||
        (prefix !== undefined && p.startsWith(prefix) && vault.inScope(p.slice(prefix.length))),
    );
    if (dirty.length > 0) {
      findings.push({
        severity: "warning",
        rule: "uncommitted-changes",
        message: `${dirty.length} file${dirty.length === 1 ? " has" : "s have"} uncommitted changes (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}); commit them, or check why an auto-commit failed`,
      });
    }
  }

  // One repository, one owning note: `big-brain context` loads the owner at
  // session start and refuses to guess between two. Entries overlap when
  // their paths match and they don't name two different hosts.
  const claims = active.flatMap((note) =>
    noteRepos(note, "repos").map((ref) => ({ ref, path: note.path })),
  );
  const reported = new Set<string>();
  for (const [i, claim] of claims.entries()) {
    const label = repoLabel(claim.ref);
    if (reported.has(label)) continue;
    const holders = new Set([claim.path]);
    for (const other of claims.slice(i + 1)) {
      if (sameRepo(claim.ref, other.ref)) holders.add(other.path);
    }
    if (holders.size > 1) {
      reported.add(label);
      findings.push({
        severity: "warning",
        rule: "shared-repo",
        message: sharedRepoMessage(label, [...holders]),
      });
    }
  }

  // Stale active projects.
  const staleMs = vault.config.staleProjectDays * 24 * 60 * 60 * 1000;
  const now = Date.now();
  for (const note of active.filter((n) => n.type === "project")) {
    if (projectStatus(note) === "active" && now - note.mtimeMs > staleMs) {
      const days = Math.floor((now - note.mtimeMs) / (24 * 60 * 60 * 1000));
      findings.push({
        severity: "info",
        rule: "stale-project",
        message: `Active project untouched for ${days} days — still active, or should it be paused/done?`,
        path: note.path,
      });
    }
  }

  // Overdue tasks.
  const today = todayISO();
  for (const note of active) {
    for (const t of note.tasks) {
      if (!t.done && !t.cancelled && t.due !== undefined && t.due < today) {
        findings.push({
          severity: "warning",
          rule: "overdue-task",
          message: `Overdue task (due ${t.due}): ${t.text}`,
          path: note.path,
        });
      }
    }
  }

  // Inbox pileup.
  const inboxCount = active.filter((n) =>
    n.path.startsWith(`${vault.config.folders.inbox}/`),
  ).length;
  if (inboxCount >= 10) {
    findings.push({
      severity: "info",
      rule: "inbox-pileup",
      message: `${inboxCount} unprocessed inbox notes — worth a triage pass`,
    });
  }

  // Notes with no frontmatter type and no links either way (likely dumped, never wired in).
  for (const note of active) {
    if (note.type === "daily" || note.type === "inbox") continue;
    if (!note.path.includes("/")) continue; // root-level meta files (BRAIN.md, CLAUDE.md)
    const hasOutgoing = note.links.length > 0;
    const hasIncoming = incoming.has(note.path);
    if (!hasOutgoing && !hasIncoming) {
      findings.push({
        severity: "info",
        rule: "orphan-note",
        message: "No links in or out — connect it to a project, area, or related note",
        path: note.path,
      });
    }
  }

  // Bloated notes: consolidation candidates (daily notes exempt: they're logs
  // and are allowed to grow).
  for (const note of active) {
    if (note.type === "daily") continue;
    const lines = note.body.split("\n").length;
    if (note.body.length > 8000 || lines > 250) {
      findings.push({
        severity: "info",
        rule: "bloated-note",
        message: `${Math.round(note.body.length / 1000)}KB / ${lines} lines; move old Log entries verbatim to an archive note, or split out a section that covers a separate topic`,
        path: note.path,
      });
    }
  }

  // Possible duplicates: two active notes sharing most of their text.
  findings.push(...possibleDuplicates(active));

  // Summaries behind their Log: session context shows a note's Summary (or
  // Overview, or Goal), so Log entries added on a later day than the Summary
  // last changed may have left it stale.
  if (isGitRepo(vault.dir)) {
    for (const note of active) {
      if (note.type === "daily") continue;
      const finding = staleSummary(vault.dir, note, lineTimes);
      if (finding) findings.push(finding);
    }
  }

  const order = { error: 0, warning: 1, info: 2 };
  return findings.sort((a, b) => order[a.severity] - order[b.severity]);
}

/**
 * Broken and ambiguous wikilinks in one note. `onResolved` sees the target of
 * every link that resolves, so a vault-wide pass can collect inbound links
 * without resolving each link twice.
 */
function linkFindings(
  vault: Vault,
  note: Note,
  onResolved?: (target: Note) => void,
  only?: (target: string) => boolean,
): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  const ambiguous = new Set<string>();
  for (const link of note.links) {
    if (only && !only(link.target)) continue;
    const target = vault.resolveLink(link);
    if (target) {
      onResolved?.(target);
      // Title and alias ties are reported as duplicate-name; a tie between
      // bare filename stems (two `fleet.md` in different folders) is only
      // visible from the link that hits it.
      const candidates = vault.nameCandidates(link.target);
      const best = candidates[0];
      const tied = best ? candidates.filter((c) => sameRank(c, best)) : [];
      const key = nameKey(link.target);
      if (best?.by === "stem" && tied.length > 1 && !ambiguous.has(key)) {
        ambiguous.add(key);
        findings.push({
          severity: "warning",
          rule: "ambiguous-link",
          message: `[[${link.target}]] matches the filename of ${tied.length} notes (${tied.map((c) => c.note.path).join(", ")}) and resolves to ${best.note.path}; link by path or give the intended note that title or alias`,
          path: note.path,
        });
      }
    } else if (!isAttachmentTarget(link.target)) {
      findings.push(brokenLink(note, link.target));
    }
  }
  return findings;
}

function brokenLink(note: Note, target: string): DoctorFinding {
  return {
    severity: "warning",
    rule: "broken-link",
    message: `[[${target}]] does not resolve to any note`,
    path: note.path,
  };
}

/**
 * Frontmatter that didn't parse: its metadata reads as empty, and rewrites
 * that would re-serialize it refuse until the YAML is fixed.
 */
function frontmatterFindings(note: Note): DoctorFinding[] {
  if (note.frontmatterError === undefined) return [];
  return [
    {
      severity: "warning",
      rule: "bad-frontmatter",
      message: `Frontmatter doesn't parse (${note.frontmatterError}); its metadata is ignored until the YAML is fixed`,
      path: note.path,
    },
  ];
}

/**
 * Repeated sibling headings (two "## Log" sections): append_note targets the
 * first, so the second never receives entries. Repeats under different
 * parents, such as the same sub-headings in every dated entry, are a normal
 * structure and are not flagged.
 */
function headingFindings(note: Note): DoctorFinding[] {
  return repeatedHeadings(note).map((repeat) => headingFinding(note, repeat));
}

interface HeadingGroup {
  text: string;
  count: number;
  /** Where the group sits, by text: the headings above it (outermost first) and its own text. */
  path: string;
}

/** Each heading among its siblings, with how many siblings share its text. */
function headingGroups(note: Note): HeadingGroup[] {
  const groups = new Map<string, HeadingGroup>();
  // Parents are identified by line, not text: two "## Log" sections are
  // different parents even though they share a name.
  const parents: Array<{ depth: number; line: number; text: string }> = [];
  for (const h of note.headings) {
    while (parents.length > 0 && parents[parents.length - 1]!.depth >= h.depth) parents.pop();
    const id = `${parents[parents.length - 1]?.line ?? -1}\0${nameKey(h.text)}`;
    const path = [...parents.map((p) => nameKey(p.text)), nameKey(h.text)].join("\0");
    const group = groups.get(id) ?? { text: h.text, count: 0, path };
    group.count++;
    groups.set(id, group);
    parents.push({ depth: h.depth, line: h.line, text: h.text });
  }
  return [...groups.values()];
}

/** Headings repeated among their siblings, with how many times. */
function repeatedHeadings(note: Note): HeadingGroup[] {
  return headingGroups(note).filter((g) => g.count > 1);
}

/**
 * Repeated headings a write made worse. Each repeat in the new version is
 * matched to a group at the same place in the old one (same headings above
 * it, same text) with at least as many copies; several groups can share a
 * place (two "## Work" sections), so they're matched as a pool, smallest
 * sufficient count first. A repeat whose place has no such group gained
 * copies. One whose place didn't exist before (its section was renamed or
 * moved) is matched the same way against old groups whose place is gone.
 * Lines shifting, parents renamed and repeats removed elsewhere therefore
 * don't count; a new or grown repeat always does.
 */
function worseHeadings(before: Note | undefined, after: Note): HeadingGroup[] {
  if (after.archived) return [];
  const was = before && !before.archived ? headingGroups(before) : [];
  const now = headingGroups(after);
  const nowPaths = new Set(now.map((g) => g.path));
  const pools = new Map<string, number[]>();
  const vanished: HeadingGroup[] = [];
  for (const g of was) {
    if (nowPaths.has(g.path)) pools.set(g.path, [...(pools.get(g.path) ?? []), g.count]);
    else vanished.push(g);
  }
  for (const pool of pools.values()) pool.sort((a, b) => a - b);
  vanished.sort((a, b) => a.count - b.count);
  const claim = (pool: number[], count: number) => {
    const i = pool.findIndex((c) => c >= count);
    if (i !== -1) pool.splice(i, 1);
    return i !== -1;
  };
  const worse = new Set<HeadingGroup>();
  const unplaced: HeadingGroup[] = [];
  for (const g of now.filter((r) => r.count > 1).sort((a, b) => a.count - b.count)) {
    const pool = pools.get(g.path);
    if (pool === undefined) unplaced.push(g);
    else if (!claim(pool, g.count)) worse.add(g);
  }
  for (const g of unplaced) {
    const i = vanished.findIndex((v) => nameKey(v.text) === nameKey(g.text) && v.count >= g.count);
    if (i === -1) worse.add(g);
    else vanished.splice(i, 1);
  }
  return now.filter((g) => worse.has(g));
}

function headingFinding(note: Note, repeat: HeadingGroup): DoctorFinding {
  return {
    severity: "warning",
    rule: "duplicate-heading",
    message: `Heading "${repeat.text}" appears ${repeat.count} times in the same section; appends under it go to the first one, so merge or rename the others`,
    path: note.path,
  };
}

function duplicateNameMessage(name: string, paths: string[]): string {
  return `"${name}" is the title/alias of ${paths.length} notes: ${paths.join(", ")}`;
}

function repoLabel(ref: RepoRef): string {
  return ref.host ? `${ref.host}/${ref.path}` : ref.path;
}

function sharedRepoMessage(label: string, paths: string[]): string {
  return `${label} is listed under repos: by ${paths.length} notes (${paths.join(", ")}), so session context loads none of them; keep it in one note and use related_repos: in the others`;
}

function noteNames(note: Note): Set<string> {
  return new Set([note.title, ...note.aliases].map(nameKey));
}

/**
 * The doctor findings that belong to one note, checked against the rest of
 * the vault as it is now: its links, frontmatter and headings, and a title,
 * alias or repository it shares with another note. An archived note has none,
 * as in a full run.
 */
export function noteFindings(vault: Vault, note: Note): DoctorFinding[] {
  if (note.archived) return [];
  const findings = [
    ...linkFindings(vault, note),
    ...frontmatterFindings(note),
    ...headingFindings(note),
  ];
  const others = (n: Note) => !n.archived && n.path !== note.path;
  for (const name of noteNames(note)) {
    const holders = vault
      .notesNamed(name)
      .filter(others)
      .map((o) => o.path);
    if (holders.length > 0) {
      findings.push({
        severity: "warning",
        rule: "duplicate-name",
        message: duplicateNameMessage(name, [note.path, ...holders]),
        path: note.path,
      });
    }
  }
  for (const ref of noteRepos(note, "repos")) {
    const holders = vault
      .notes(false)
      .filter((o) => others(o) && noteRepos(o, "repos").some((r) => sameRepo(ref, r)))
      .map((o) => o.path);
    if (holders.length > 0) {
      findings.push({
        severity: "warning",
        rule: "shared-repo",
        message: sharedRepoMessage(repoLabel(ref), [note.path, ...holders]),
        path: note.path,
      });
    }
  }
  return findings;
}

/**
 * Links that pointed at a note by a name it no longer has (a changed title or
 * a removed alias) and now resolve to nothing, or only to a tie between
 * filenames: in other notes, and in the note itself, whose own copy of such a
 * link its earlier state can't show as new.
 */
function linksLeftBroken(vault: Vault, before: Note, after: Note): DoctorFinding[] {
  const kept = noteNames(after);
  const lost = new Set([...noteNames(before)].filter((name) => !kept.has(name)));
  if (lost.size === 0) return [];
  // Such a link resolved to this note by that name, so it was neither broken
  // nor ambiguous before; now it may be either.
  const byLostName = (target: string) => lost.has(refNameKey(target));
  return vault.notes(false).flatMap((n) => linkFindings(vault, n, undefined, byLostName));
}

/**
 * What a set of writes broke: findings on each written note that it didn't
 * have before, plus links elsewhere that a rename or a removed alias left
 * pointing at nothing. Problems a note already had are left to doctor, so an
 * agent appending to an untidy note isn't told about it on every write.
 */
export function writeWarnings(writes: NoteWrite[]): DoctorFinding[] {
  // Several writes to one note in a call (a daily note created, then logged
  // to) compare its first state with its last.
  const byPath = new Map<string, NoteWrite>();
  for (const w of writes) {
    const seen = byPath.get(w.after.path);
    byPath.set(w.after.path, seen ? { ...seen, after: w.after } : w);
  }
  const key = (f: DoctorFinding) => `${f.rule}\0${f.path ?? ""}\0${f.message}`;
  const warnings: DoctorFinding[] = [];
  const reported = new Set<string>();
  for (const { vault, before, after } of byPath.values()) {
    const had = new Set((before ? noteFindings(vault, before) : []).map(key));
    const found = [
      ...noteFindings(vault, after).filter(
        (f) => f.rule !== "duplicate-heading" && !had.has(key(f)),
      ),
      ...worseHeadings(before, after).map((r) => headingFinding(after, r)),
      ...(before ? linksLeftBroken(vault, before, after) : []),
    ];
    for (const f of found) {
      if (reported.has(key(f))) continue;
      reported.add(key(f));
      warnings.push(f);
    }
  }
  return warnings;
}

const MAX_WRITE_WARNINGS = 10;

/** Write warnings as text to show after a write's result, or undefined when there are none. */
export function formatWriteWarnings(warnings: DoctorFinding[]): string | undefined {
  if (warnings.length === 0) return undefined;
  const lines = warnings.slice(0, MAX_WRITE_WARNINGS).map((f) => {
    const hint =
      f.rule === "broken-link"
        ? " (link an existing note, or put text that isn't meant as a link in `backticks`)"
        : "";
    return `- ${f.rule}${f.path ? ` in ${f.path}` : ""}: ${f.message}${hint}`;
  });
  const more = warnings.length - lines.length;
  if (more > 0) lines.push(`- …and ${more} more (run vault_health or \`big-brain doctor\`)`);
  const count = warnings.length === 1 ? "a problem" : `${warnings.length} problems`;
  return `Saved, but this write left ${count} that the vault's health check flags. Fix ${warnings.length === 1 ? "it" : "them"} now:\n${lines.join("\n")}`;
}

/**
 * Unresolved wikilinks with a file extension (`![[diagram.png]]`) point at
 * attachments, not notes. The extension must look like one (a letter then up
 * to 9 alphanumerics) so titles such as "Release 1.2" or "Meeting w. Bob" are
 * still checked as note links.
 */
function isAttachmentTarget(target: string): boolean {
  const basename = target.split(/[\\/]/).pop() ?? target;
  const extension = /\.([A-Za-z][A-Za-z0-9]{0,9})$/.exec(basename)?.[1]?.toLowerCase();
  return extension !== undefined && extension !== "md";
}

/** Words per shingle: long enough that notes sharing a template or a topic's vocabulary don't match. */
const SHINGLE_WORDS = 5;
const DUPLICATE_SIMILARITY = 0.5;
/** A shingle in more notes than this is boilerplate (a shared footer), not evidence of a copy. */
const COMMON_SHINGLE_NOTES = 50;

/**
 * Pairs of notes whose runs of consecutive words mostly coincide (Jaccard
 * similarity of their word shingles). Comparing word runs instead of word sets
 * keeps notes built from one template, or about one topic, apart while copied
 * passages still match. Candidate pairs come from an inverted index, then
 * each is scored on its full shingle sets. A shingle in more than
 * COMMON_SHINGLE_NOTES notes nominates no pairs, since it would pair every
 * note with every other at quadratic cost; two notes made almost entirely of
 * such boilerplate are therefore not compared.
 */
function possibleDuplicates(active: Note[]): DoctorFinding[] {
  const docs = active
    .filter((n) => n.type !== "daily" && n.body.length > 200)
    .map((n) => ({ path: n.path, shingles: bodyShingles(n.body) }))
    .filter((d) => d.shingles.size > 0);
  const postings = new Map<string, number[]>();
  docs.forEach((doc, i) => {
    for (const s of doc.shingles) {
      const list = postings.get(s);
      if (list) list.push(i);
      else postings.set(s, [i]);
    }
  });
  const candidates = new Set<number>();
  for (const list of postings.values()) {
    if (list.length > COMMON_SHINGLE_NOTES) continue;
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) candidates.add(list[a]! * docs.length + list[b]!);
    }
  }
  const findings: Array<DoctorFinding & { key: number }> = [];
  for (const key of candidates) {
    const a = docs[Math.floor(key / docs.length)]!;
    const b = docs[key % docs.length]!;
    const [small, large] =
      a.shingles.size <= b.shingles.size ? [a.shingles, b.shingles] : [b.shingles, a.shingles];
    // Jaccard can't reach the threshold when one set is under that share of the other.
    if (small.size < large.size * DUPLICATE_SIMILARITY) continue;
    let inter = 0;
    for (const s of small) if (large.has(s)) inter++;
    const sim = inter / (a.shingles.size + b.shingles.size - inter);
    if (sim >= DUPLICATE_SIMILARITY) {
      findings.push({
        key,
        severity: "info",
        rule: "possible-duplicate",
        message: `${Math.round(sim * 100)}% of the text overlaps with ${b.path}; merge them or make them distinct`,
        path: a.path,
      });
    }
  }
  return findings.sort((x, y) => x.key - y.key).map(({ key: _key, ...finding }) => finding);
}

/** Distinct runs of SHINGLE_WORDS consecutive words in a note body. */
function bodyShingles(body: string): Set<string> {
  const words = body.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const shingles = new Set<string>();
  for (let i = 0; i + SHINGLE_WORDS <= words.length; i++) {
    shingles.add(words.slice(i, i + SHINGLE_WORDS).join(" "));
  }
  return shingles;
}

/** A list item: a bullet or a numbered item, indented at most three spaces. */
const LIST_ITEM_MARKER = /^ {0,3}(?:[-*+]|\d{1,9}[.)])\s+/;
const LIST_ITEM = new RegExp(`${LIST_ITEM_MARKER.source}\\S`);

/**
 * A finding when Log entries were added on a later day than the note's Summary
 * (or Overview, or Goal) last changed, dated line by line with `git blame`.
 * It compares the days lines were committed, not the dates written in Log
 * lines, which are whatever the writer typed. A fix that only deletes Summary
 * lines leaves no trace in blame, so the finding stays until a line changes.
 */
function staleSummary(
  vaultDir: string,
  note: Note,
  lineTimes: LineTimes,
): DoctorFinding | undefined {
  const input = staleSummaryInput(note);
  if (!input) return undefined;
  const { summary, lines, summaryLines, entries } = input;
  const times = lineTimes(vaultDir, note);
  if (!times) return undefined;
  const at = (i: number): number | undefined => times[note.bodyLine + i];
  const summaryTimes = summaryLines.map(at);
  if (summaryTimes.some((t) => t === undefined)) return undefined;
  const changed = todayISO(new Date(Math.max(...(summaryTimes as number[]))));
  const newer = entries.filter((i) => {
    const t = at(i);
    return t !== undefined && todayISO(new Date(t)) > changed;
  });
  if (newer.length === 0) return undefined;
  // The most recently added entry; among entries added together, the last in the note.
  const latestLine = newer.reduce((a, b) => ((at(b) ?? 0) >= (at(a) ?? 0) ? b : a));
  const latest = lines[latestLine]!.replace(LIST_ITEM_MARKER, "").trim();
  const quoted = latest.length > 100 ? `${latest.slice(0, 99)}…` : latest;
  const count = newer.length === 1 ? "1 Log entry was" : `${newer.length} Log entries were`;
  return {
    severity: "info",
    rule: "stale-summary",
    message: `${summary.text.trim()} last changed ${changed}, and ${count} added after it (latest: "${quoted}"). Session context shows the ${summary.text.trim()}: update it, or refresh its as-of date if it still holds`,
    path: note.path,
  };
}

/**
 * What the stale-summary check compares: the Summary's lines and the Log's
 * entries. Undefined when the note has no such pair, so needs no blame.
 */
function staleSummaryInput(note: Note) {
  const summary = summaryHeading(note);
  const log = note.headings.find((h) => h.text.trim().toLowerCase() === "log");
  if (!summary || !log) return undefined;
  const lines = note.body.split("\n");
  // Every Summary line counts, as session context shows them all; Log entries
  // are list items outside code fences.
  const fenced = fencedLines(lines);
  const summaryLines = sectionRange(note, summary, lines.length).filter((i) => lines[i]!.trim());
  const entries = sectionRange(note, log, lines.length).filter(
    (i) => !fenced[i] && LIST_ITEM.test(lines[i]!),
  );
  if (summaryLines.length === 0 || entries.length === 0) return undefined;
  return { summary, lines, summaryLines, entries };
}

/** Body line indexes inside a heading's section, up to the next heading of the same or higher level. */
function sectionRange(note: Note, heading: Heading, lineCount: number): number[] {
  const next = note.headings.find((h) => h.line > heading.line && h.depth <= heading.depth);
  const end = next?.line ?? lineCount;
  return Array.from(
    { length: Math.max(0, end - heading.line - 1) },
    (_, k) => heading.line + 1 + k,
  );
}
