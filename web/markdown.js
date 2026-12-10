// @ts-check
/**
 * A small markdown reader for the note panel. It returns plain objects, and
 * app.js builds DOM nodes from them with textContent, so no note text is ever
 * parsed as HTML. It covers what vault notes use: headings, paragraphs,
 * nested and task lists, quotes, fenced code, rules, pipe tables, and inline
 * code, emphasis, [[wikilinks]], links, bare URLs and #tags.
 */

/**
 * @typedef {{ kind: "text", text: string }
 *   | { kind: "code", text: string }
 *   | { kind: "strong" | "em" | "del", children: Inline[] }
 *   | { kind: "wikilink", target: string, heading?: string, label: string }
 *   | { kind: "link", href: string, children: Inline[] }
 *   | { kind: "tag", tag: string }} Inline
 */

/**
 * @typedef {{ kind: "heading", depth: number, inline: Inline[] }
 *   | { kind: "paragraph", inline: Inline[] }
 *   | { kind: "list", ordered: boolean, items: ListItem[] }
 *   | { kind: "code", lang: string, text: string }
 *   | { kind: "quote", blocks: Block[] }
 *   | { kind: "rule" }
 *   | { kind: "table", header: Inline[][], rows: Inline[][][] }} Block
 */

/** @typedef {{ task?: "open" | "done" | "cancelled", inline: Inline[], children: Block[] }} ListItem */

const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
// A backtick fence's line has no other backticks; otherwise ```code``` is inline.
const FENCE_RE = /^\s{0,3}(`{3,}(?=[^`]*$)|~{3,})\s*(\S*)/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>/;
const TABLE_RULE_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/**
 * How deep quotes and lists nest before deeper levels are kept flat. A note
 * of 100,000 `>` would otherwise recurse until the browser's stack runs out.
 */
const MAX_NESTING = 16;

/** Links are only followed to these schemes; anything else stays plain text. */
const SAFE_HREF_RE = /^(?:https?:\/\/|mailto:)/i;

const INLINE_RE = new RegExp(
  [
    "(?<code>(?<!`)(?<tick>`+)(?!`)[^\\n]*?(?<!`)\\k<tick>(?!`))",
    "(?<wiki>!?\\[\\[[^\\[\\]\\n]+\\]\\])",
    '(?<link>\\[[^\\[\\]\\n]+\\]\\([^()\\s]+(?:\\s+"[^"\\n]*")?\\))',
    "(?<url>https?:\\/\\/[^\\s<>()\\[\\]]*[^\\s<>()\\[\\].,;:!?'\"*_~`])",
    "(?<strong>\\*\\*[^*\\n]+?\\*\\*|__[^_\\n]+?__)",
    "(?<del>~~[^~\\n]+?~~)",
    "(?<em>\\*[^*\\s][^*\\n]*?\\*|(?<![\\p{L}\\p{N}_])_[^_\\s][^_\\n]*?_(?![\\p{L}\\p{N}_]))",
    // The vault's own tag rule (src/core/parse.ts), so a tag shown here is one search finds.
    "(?<tag>(?<![^\\s(])#[A-Za-z][\\w/-]*)",
  ].join("|"),
  "gu",
);

/**
 * Width of a line's indentation, with a tab counted as four spaces.
 * @param {string} line
 */
function indentOf(line) {
  const lead = /^[ \t]*/.exec(line)?.[0] ?? "";
  return lead.replace(/\t/g, "    ").length;
}

/** @param {string} line */
function isBlank(line) {
  return line.trim() === "";
}

/**
 * Split a pipe-table row into cells, keeping escaped pipes (`\|`, which
 * Obsidian needs inside wikilinks in tables) inside their cell.
 * @param {string} row
 */
export function splitRow(row) {
  let text = row.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  /** @type {string[]} */
  const cells = [];
  let cell = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && text[i + 1] === "|") {
      cell += "\\|";
      i++;
    } else if (ch === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

/**
 * @param {string[]} lines
 * @param {number} i
 */
function startsTable(lines, i) {
  const next = lines[i + 1];
  return (
    lines[i]?.includes("|") === true &&
    next !== undefined &&
    TABLE_RULE_RE.test(next) &&
    next.includes("-")
  );
}

/**
 * @param {string[]} lines
 * @param {number} i
 */
function startsBlock(lines, i) {
  const line = lines[i] ?? "";
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    RULE_RE.test(line) ||
    QUOTE_RE.test(line) ||
    LIST_RE.test(line) ||
    startsTable(lines, i)
  );
}

/**
 * Parse a list whose first item is at `start`; nested lists (deeper
 * indentation) become children of the item above them, up to MAX_NESTING.
 * @param {string[]} lines
 * @param {number} start
 * @param {number} depth
 * @returns {[Block, number]}
 */
function parseList(lines, start, depth) {
  const first = LIST_RE.exec(lines[start] ?? "");
  const indent = indentOf(lines[start] ?? "");
  const ordered = /\d/.test(first?.[2] ?? "");
  /** @type {{ task?: ListItem["task"], text: string, children: Block[] }[]} */
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const match = LIST_RE.exec(line);
    if (!match) {
      const last = items[items.length - 1];
      if (isBlank(line)) {
        const next = lines[i + 1] ?? "";
        const nextItem = LIST_RE.exec(next);
        if (nextItem && (indentOf(next) > indent || /\d/.test(nextItem[2] ?? "") === ordered)) {
          i++;
          continue;
        }
        break;
      }
      if (last && indentOf(line) > indent) {
        last.text += `\n${line.trim()}`;
        i++;
        continue;
      }
      break;
    }
    const lead = indentOf(line);
    if (lead < indent) break;
    // A numbered item after bullets (or the reverse) starts a new list.
    if (lead === indent && /\d/.test(match[2] ?? "") !== ordered) break;
    const last = items[items.length - 1];
    if (lead > indent && last && depth < MAX_NESTING) {
      const [child, next] = parseList(lines, i, depth + 1);
      last.children.push(child);
      i = next;
      continue;
    }
    let text = match[3] ?? "";
    /** @type {ListItem["task"]} */
    let task;
    const box = /^\[([ xX-])\](?:\s+|$)(.*)$/.exec(text);
    if (box) {
      task = box[1] === " " ? "open" : box[1] === "-" ? "cancelled" : "done";
      text = box[2] ?? "";
    }
    items.push({ task, text, children: [] });
    i++;
  }
  return [
    {
      kind: "list",
      ordered,
      items: items.map((item) => ({
        task: item.task,
        inline: parseInline(item.text),
        children: item.children,
      })),
    },
    i,
  ];
}

/**
 * The closing line for a fence: the same character, at least as many of
 * them, indented at most three spaces, and nothing after it but spaces.
 * @param {string} marker the opening run of backticks or tildes
 */
function closingFence(marker) {
  const char = marker.startsWith("~") ? "~" : "`";
  return new RegExp(`^ {0,3}${char}{${marker.length},}[ \\t]*$`);
}

/**
 * @param {string[]} lines
 * @param {number} [depth] how many quotes or lists enclose these lines
 * @returns {Block[]}
 */
function parseBlocks(lines, depth = 0) {
  /** @type {Block[]} */
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (isBlank(line)) {
      i++;
      continue;
    }
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const closer = closingFence(fence[1] ?? "```");
      /** @type {string[]} */
      const body = [];
      i++;
      while (i < lines.length && !closer.test(lines[i] ?? "")) {
        body.push(lines[i] ?? "");
        i++;
      }
      i++;
      blocks.push({ kind: "code", lang: fence[2] ?? "", text: body.join("\n") });
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({
        kind: "heading",
        depth: (heading[1] ?? "#").length,
        inline: parseInline(heading[2] ?? ""),
      });
      i++;
      continue;
    }
    if (RULE_RE.test(line)) {
      blocks.push({ kind: "rule" });
      i++;
      continue;
    }
    if (QUOTE_RE.test(line)) {
      /** @type {string[]} */
      const inner = [];
      while (i < lines.length && QUOTE_RE.test(lines[i] ?? "")) {
        inner.push((lines[i] ?? "").replace(/^\s{0,3}>\s?/, ""));
        i++;
      }
      blocks.push({
        kind: "quote",
        blocks:
          depth < MAX_NESTING
            ? parseBlocks(inner, depth + 1)
            : [{ kind: "paragraph", inline: parseInline(inner.join("\n")) }],
      });
      continue;
    }
    if (startsTable(lines, i)) {
      const header = splitRow(line).map(parseInline);
      i += 2;
      /** @type {Inline[][][]} */
      const rows = [];
      while (i < lines.length && !isBlank(lines[i] ?? "") && (lines[i] ?? "").includes("|")) {
        rows.push(splitRow(lines[i] ?? "").map(parseInline));
        i++;
      }
      blocks.push({ kind: "table", header, rows });
      continue;
    }
    if (LIST_RE.test(line)) {
      const [list, next] = parseList(lines, i, depth);
      blocks.push(list);
      i = next;
      continue;
    }
    /** @type {string[]} */
    const para = [line.trim()];
    i++;
    while (i < lines.length && !isBlank(lines[i] ?? "") && !startsBlock(lines, i)) {
      para.push((lines[i] ?? "").trim());
      i++;
    }
    blocks.push({ kind: "paragraph", inline: parseInline(para.join("\n")) });
  }
  return blocks;
}

/**
 * Parse a note body into blocks.
 * @param {string} source
 * @returns {Block[]}
 */
export function parseMarkdown(source) {
  return parseBlocks(source.replace(/\r\n?/g, "\n").split("\n"));
}

/**
 * The parts of a `[[target#heading|alias]]` wikilink (the alias pipe may be
 * escaped, as in tables).
 * @param {string} raw the whole match, with brackets and an optional `!`
 * @returns {Inline}
 */
function wikilink(raw) {
  const inner = raw.replace(/^!?\[\[/, "").replace(/\]\]$/, "");
  const match = /^([^#|\\]*?)(?:#([^|\\]*?))?(?:\\?\|(.*))?$/.exec(inner);
  const target = (match?.[1] ?? inner).trim();
  const heading = match?.[2]?.trim() || undefined;
  const alias = match?.[3]?.trim();
  const label = alias || (heading ? (target ? `${target} › ${heading}` : heading) : target);
  return heading
    ? { kind: "wikilink", target, heading, label }
    : { kind: "wikilink", target, label };
}

/**
 * Parse inline markdown into tokens.
 * @param {string} text
 * @returns {Inline[]}
 */
export function parseInline(text) {
  /** @type {Inline[]} */
  const out = [];
  let last = 0;
  /** @param {string} t */
  const pushText = (t) => {
    if (t === "") return;
    const unescaped = t.replace(/\\\|/g, "|");
    const prev = out[out.length - 1];
    if (prev?.kind === "text") prev.text += unescaped;
    else out.push({ kind: "text", text: unescaped });
  };
  for (const match of text.matchAll(INLINE_RE)) {
    const raw = match[0];
    const start = match.index ?? 0;
    pushText(text.slice(last, start));
    last = start + raw.length;
    const groups = match.groups ?? {};
    if (groups.code) {
      const ticks = groups.tick?.length ?? 1;
      const inner = raw.slice(ticks, -ticks);
      // As in CommonMark, one space of padding on both sides is dropped.
      const padded = inner.length > 2 && inner.startsWith(" ") && inner.endsWith(" ");
      out.push({ kind: "code", text: padded ? inner.slice(1, -1) : inner });
    } else if (groups.wiki) {
      out.push(wikilink(raw));
    } else if (groups.link) {
      const parts = /^\[([^\]]+)\]\(([^()\s]+)/.exec(raw);
      const label = parts?.[1] ?? raw;
      const href = parts?.[2] ?? "";
      if (SAFE_HREF_RE.test(href)) {
        out.push({ kind: "link", href, children: parseInline(label) });
      } else {
        for (const token of parseInline(label)) {
          if (token.kind === "text") pushText(token.text);
          else out.push(token);
        }
      }
    } else if (groups.url) {
      out.push({ kind: "link", href: raw, children: [{ kind: "text", text: raw }] });
    } else if (groups.strong) {
      out.push({ kind: "strong", children: parseInline(raw.slice(2, -2)) });
    } else if (groups.del) {
      out.push({ kind: "del", children: parseInline(raw.slice(2, -2)) });
    } else if (groups.em) {
      out.push({ kind: "em", children: parseInline(raw.slice(1, -1)) });
    } else if (groups.tag) {
      out.push({ kind: "tag", tag: raw.slice(1) });
    } else {
      pushText(raw);
    }
  }
  pushText(text.slice(last));
  return out;
}

/**
 * The text a reader sees for inline tokens, without the markup.
 * @param {Inline[]} tokens
 * @returns {string}
 */
export function plainText(tokens) {
  return tokens
    .map((token) => {
      switch (token.kind) {
        case "text":
        case "code":
          return token.text;
        case "wikilink":
          return token.label;
        case "tag":
          return `#${token.tag}`;
        default:
          return plainText(token.children);
      }
    })
    .join("");
}
