import {
  CORE_SCHEMA,
  DEFAULT_SCALAR_STYLE_RULES,
  defineMappingTag,
  defineScalarTag,
  dump,
  floatCoreTag,
  intCoreTag,
  legacyMapTag,
  loadAll,
  mergeTag,
  NOT_RESOLVED,
  SCALAR_STYLE,
  type ScalarLayout,
} from "js-yaml";

/*
 * Integers and floats as js-yaml 4 read them, so moving to js-yaml 5 changes
 * no note's values: a sign is allowed on 0x/0o/0b forms and 0b binary counts
 * (YAML 1.2's core schema has neither), and a float needs a digit before its
 * point when it has a sign (`-.5` stays text).
 */
const INT_V4 = /^[-+]?(?:0|0b[01]+|0x[0-9a-fA-F]+|0o[0-7]+|[0-9]+)$/;
const FLOAT_V4 =
  /^(?:[-+]?[0-9]+(?:\.[0-9]*)?(?:[eE][-+]?[0-9]+)?|\.[0-9]+(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;

function parseIntV4(source: string): number {
  const sign = source[0] === "-" ? -1 : 1;
  const digits = /^[-+]/.test(source) ? source.slice(1) : source;
  if (digits === "0") return 0; // js-yaml 4 read -0 as 0
  const radix = { b: 2, x: 16, o: 8 }[digits[1] ?? ""];
  return (
    sign * (digits[0] === "0" && radix ? parseInt(digits.slice(2), radix) : parseInt(digits, 10))
  );
}

const intTag = defineScalarTag("tag:yaml.org,2002:int", {
  implicit: true,
  implicitFirstChars: ["-", "+", ..."0123456789"],
  resolve: (source) => {
    if (!INT_V4.test(source)) return NOT_RESOLVED;
    const value = parseIntV4(source);
    return Number.isFinite(value) ? value : NOT_RESOLVED;
  },
  identify: intCoreTag.identify,
  represent: intCoreTag.represent,
});

const floatTag = defineScalarTag("tag:yaml.org,2002:float", {
  implicit: true,
  implicitFirstChars: ["-", "+", ".", ..."0123456789"],
  resolve: (source) => {
    if (!FLOAT_V4.test(source)) return NOT_RESOLVED;
    const lower = source.toLowerCase();
    const sign = lower[0] === "-" ? -1 : 1;
    const body = /^[-+]/.test(lower) ? lower.slice(1) : lower;
    if (body === ".inf") return sign * Number.POSITIVE_INFINITY;
    if (body === ".nan") return Number.NaN;
    const value = sign * parseFloat(body);
    return Number.isFinite(value) ? value : NOT_RESOLVED;
  },
  identify: floatCoreTag.identify,
  represent: floatCoreTag.represent,
});

/**
 * A mapping key as js-yaml 4 stored it: a sequence key joined with commas in
 * full (js-yaml 5's legacy map cuts it off after 20 items or 256 characters,
 * and a rewrite would then save the shortened key), a mapping key as
 * "[object Object]", anything else as its string. Null when it can't be one.
 */
function v4Key(key: unknown): string | null {
  const isObject = (v: unknown) => Object.prototype.toString.call(v) === "[object Object]";
  if (Array.isArray(key)) {
    if (key.some(Array.isArray)) return null;
    return key.map((item) => (isObject(item) ? "[object Object]" : item)).join(",");
  }
  return isObject(key) ? "[object Object]" : String(key);
}

const mapTag = defineMappingTag("tag:yaml.org,2002:map", {
  create: legacyMapTag.create,
  identify: legacyMapTag.identify,
  represent: legacyMapTag.represent,
  keys: legacyMapTag.keys,
  get: legacyMapTag.get,
  addPair: (container, key, value) => {
    const name = v4Key(key);
    if (name === null) return "nested arrays are not supported inside keys";
    // Defined, not assigned: assigning __proto__ would replace the prototype.
    Object.defineProperty(container, name, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return "";
  },
  has: (container, key) => {
    const name = v4Key(key);
    return name !== null && Object.hasOwn(container, name);
  },
});

/**
 * YAML schema for frontmatter: the core schema with js-yaml 4's numbers,
 * `<<: *anchor` merges, and js-yaml 4's mappings (a complex key such as
 * `? [a, b]` becomes the string "a,b" instead of failing the whole block).
 * It has no timestamp type, so `2026-01-05` stays the string the user wrote;
 * a Date would re-serialize as `2026-01-05T00:00:00.000Z` on the next write
 * and stringify as a locale date when read.
 */
const SCHEMA = CORE_SCHEMA.withTags(intTag, floatTag, mergeTag, mapTag);

/*
 * Strings a YAML 1.1 reader would take as a boolean (`no`) or a base-60
 * number (`12:30`) keep their quotes when written, as js-yaml 4 wrote them,
 * so tools on older YAML still read them as text. So do strings starting with
 * `-`, `?` or `:`, which js-yaml 4 always quoted: rewriting a note's
 * frontmatter after the upgrade then changes only the keys it set.
 */
const YAML11_BOOLEANS = new Set(
  ["y", "Y", "yes", "Yes", "YES", "on", "On", "ON"].concat([
    "n",
    "N",
    "no",
    "No",
    "NO",
    "off",
    "Off",
    "OFF",
  ]),
);
const YAML11_BASE60 = /^[-+]?[0-9_]+(?::[0-9_]+)+(?:\.[0-9_]*)?$/;

function quoteYaml11Lookalikes(layout: ScalarLayout): void {
  if (layout.style !== SCALAR_STYLE.PLAIN || layout.node.tagged) return;
  if (layout.node.tag !== layout.presenterOptions.schema.defaultScalarTag.tagName) return;
  const value = layout.node.value;
  if (!YAML11_BOOLEANS.has(value) && !YAML11_BASE60.test(value) && !/^[-?:]/.test(value)) return;
  const single = (layout.allowedStylesMask & (1 << SCALAR_STYLE.SINGLE_QUOTED)) !== 0;
  layout.style = single ? SCALAR_STYLE.SINGLE_QUOTED : SCALAR_STYLE.DOUBLE_QUOTED;
}

// js-yaml 5's own rules, with that one added before the last two (which
// quote whatever still can't be written plain).
const { quoteInvalidPlain, fallbackToDoubleQuoted } = DEFAULT_SCALAR_STYLE_RULES;
const SCALAR_STYLE_RULES = [
  ...Object.values(DEFAULT_SCALAR_STYLE_RULES).filter(
    (rule) => rule !== quoteInvalidPlain && rule !== fallbackToDoubleQuoted,
  ),
  quoteYaml11Lookalikes,
  quoteInvalidPlain,
  fallbackToDoubleQuoted,
];

/**
 * Parse one YAML document. Empty or comment-only text is no document
 * (js-yaml 5's load refuses it; js-yaml 4 returned undefined), and two
 * documents are an error.
 */
function loadOne(text: string): unknown {
  const documents = loadAll(text, { schema: SCHEMA });
  if (documents.length > 1)
    throw new Error("expected a single document in the stream, but found more");
  return documents[0];
}

const yamlEngine = {
  parse: (input: string): object => {
    const data = loadOne(input);
    if (data === null || data === undefined) return {};
    // A scalar or list has no keys to keep: reading it as {} would let the
    // next frontmatter write silently replace whatever the user wrote there.
    if (typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Frontmatter must be a YAML mapping (key: value lines)");
    }
    return data;
  },
  stringify: (data: object): string =>
    dump(data, { schema: SCHEMA, scalarStyleRules: SCALAR_STYLE_RULES }),
};

export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  content: string;
}

const DELIMITER_RE = /^---[ \t]*\r?$/;

/**
 * Locate a frontmatter block: the YAML between a first line of `---` (after
 * an optional BOM) and the next line that is exactly `---`, and the offset
 * where the body starts. Undefined when the file has none. Unlike
 * gray-matter, which this replaced, a delimiter must be a whole
 * line (`----`, `---yaml`, and `--- text` are not delimiters, so a closing
 * line with text after it can't start the body mid-line), and an opener with
 * no closing line is not frontmatter: a note that merely begins with a `---`
 * rule keeps its text as body instead of having all of it read as YAML.
 */
function frontmatterBlock(raw: string): { yaml: string; end: number } | undefined {
  const start = raw.charCodeAt(0) === 0xfeff ? 1 : 0;
  let lineStart = start;
  let yamlStart: number | undefined;
  for (;;) {
    const newline = raw.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? raw.length : newline;
    const isDelimiter = DELIMITER_RE.test(raw.slice(lineStart, lineEnd));
    if (yamlStart === undefined) {
      if (!isDelimiter || newline === -1) return undefined;
      yamlStart = newline + 1;
    } else if (isDelimiter) {
      // A closing line at the very end of the file has no newline to skip.
      return {
        yaml: raw.slice(yamlStart, lineStart),
        end: newline === -1 ? raw.length : newline + 1,
      };
    } else if (newline === -1) {
      return undefined;
    }
    lineStart = newline + 1;
  }
}

/** Offset in `raw` where the body starts after a frontmatter block, or undefined when it has none. */
export function frontmatterEnd(raw: string): number | undefined {
  return frontmatterBlock(raw)?.end;
}

/** Split a markdown file into frontmatter data and body. Throws on malformed YAML. */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const block = frontmatterBlock(raw);
  if (block === undefined) {
    return { data: {}, content: raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw };
  }
  const data = yamlEngine.parse(block.yaml) as Record<string, unknown>;
  return { data, content: raw.slice(block.end) };
}

function withNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}

/** Serialize a body and frontmatter data back into a markdown file. */
export function stringifyNote(body: string, data: Record<string, unknown>): string {
  // Same layout gray-matter wrote, so existing notes don't churn: the YAML
  // between `---` lines (no block when there are no keys), then the body
  // with a final newline added when it lacks one.
  // Drop only the final newline: a `|+` block's trailing blank lines are
  // part of its value.
  const yamlText = yamlEngine.stringify(data).replace(/\n$/, "");
  const block = yamlText === "{}" ? "" : `---\n${yamlText}\n---\n`;
  const out = block + withNewline(body);
  // With no keys, no block is written; keep an empty one when the body would
  // otherwise read back as frontmatter.
  return Object.keys(data).length === 0 && frontmatterEnd(out) !== undefined
    ? `---\n---\n${out}`
    : out;
}

// YAML's own null spellings, plus nothing at all. `nUlL` is a string in YAML.
const NULL_TEXT = new Set(["", "~", "null", "Null", "NULL"]);

/**
 * Read one command-line frontmatter value the way the vault reads `key: value`
 * (same schema, so `2026-01-05` stays a string). `null`, `Null`, `NULL`, `~`,
 * or nothing means null, which deletes the key. Text that YAML would turn into
 * something the user didn't type as such stays plain text: `Note: see X` is
 * not a mapping, `- a` is not a list, and `#work` is not a comment.
 */
export function parseFrontmatterValue(text: string): unknown {
  const t = text.trim();
  if (NULL_TEXT.has(t)) return null;
  let value: unknown;
  try {
    value = loadOne(t);
  } catch {
    return t;
  }
  if (value === null || value === undefined) return t;
  if (Array.isArray(value)) return t.startsWith("[") ? value : t;
  if (typeof value === "object") return t.startsWith("{") ? value : t;
  return value;
}

/** Parse `key=value` arguments into frontmatter updates (split at the first `=`). */
export function parseFrontmatterAssignments(args: string[]): Record<string, unknown> {
  // No prototype, so `__proto__=…` is stored as a key instead of replacing the prototype.
  const updates: Record<string, unknown> = Object.create(null);
  for (const arg of args) {
    const eq = arg.indexOf("=");
    const key = eq === -1 ? "" : arg.slice(0, eq).trim();
    if (!key) throw new Error(`Invalid frontmatter assignment: ${arg} (want key=value)`);
    updates[key] = parseFrontmatterValue(arg.slice(eq + 1));
  }
  return updates;
}
