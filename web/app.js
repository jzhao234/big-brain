// @ts-check
/**
 * Big Brain's read-only web UI: a folder tree, a force-directed graph of
 * notes and wikilinks (or a matrix of links between groups), and a note
 * panel. Note text is only ever placed with textContent; see markdown.js.
 */
import { Simulation } from "./layout.js";
import { parseMarkdown, plainText } from "./markdown.js";

/**
 * @typedef {import("./markdown.js").Block} Block
 * @typedef {import("./markdown.js").Inline} Inline
 * @typedef {{ id: string, title: string, type: string, folder: string, area?: string,
 *   status?: string, tags: string[], archived: boolean, unresolved: number }} GraphNode
 * @typedef {{ source: string, target: string }} GraphLink
 * @typedef {{ name: string, nodes: GraphNode[], links: GraphLink[] }} Graph
 * @typedef {{ target: string, path?: string, title?: string }} NoteLinkView
 * @typedef {{ path: string, title: string, type: string, status?: string, area?: string,
 *   tags: string[], aliases: string[], archived: boolean, properties: { key: string, value: string }[],
 *   body: string, modified: string, links: NoteLinkView[],
 *   backlinks: { path: string, title: string }[] }} NoteView
 * @typedef {{ path: string, title: string, type: string, excerpt: string }} SearchHit
 * @typedef {GraphNode & { x: number, y: number, vx: number, vy: number,
 *   fx?: number | null, fy?: number | null, degree: number }} VNode
 * @typedef {"folder" | "area" | "type"} GroupBy
 * @typedef {{ commit: string, date: string, author: string, committer: string, message: string,
 *   change: string, path: string, previousPath?: string }} NoteVersion
 * @typedef {{ git: boolean, uncommitted: boolean, versions: NoteVersion[], limit: number }} HistoryView
 * @typedef {{ commit: string, diff: string, truncated: boolean }} DiffView
 * @typedef {{ severity: "error" | "warning" | "info", rule: string, message: string,
 *   path?: string }} Finding
 * @typedef {{ total: number, counts: Record<Finding["severity"], number>,
 *   findings: Finding[] }} HealthView
 */

const PALETTE_SIZE = 10;
const PREFS_KEY = "big-brain-ui";
const STALE_MS = 60_000;
/** Labels for this many of the most linked notes show at any zoom. */
const HUB_LABELS = 12;
/** Time the first layout may take before the first frame; the rest animates. */
const WARMUP_MS = 120;

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
function byId(id) {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing #${id}`);
  return found;
}

/**
 * Create an element; text and children are set as text and nodes, never HTML.
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {{ className?: string, text?: string, title?: string, attrs?: Record<string, string> }} [props]
 * @param {(Node | string | null | undefined | false)[]} [children]
 * @returns {HTMLElementTagNameMap[K]}
 */
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  if (props.className) node.className = props.className;
  if (props.text !== undefined) node.textContent = props.text;
  if (props.title) node.title = props.title;
  for (const [key, value] of Object.entries(props.attrs ?? {})) node.setAttribute(key, value);
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

/**
 * The children given, leaving out those that are false, null or undefined
 * (`cond && el(...)`), for replaceChildren.
 * @param {(Node | string | null | undefined | false)[]} children
 * @returns {(Node | string)[]}
 */
function present(...children) {
  return children.filter(
    /** @returns {c is Node | string} */ (c) => c !== null && c !== undefined && c !== false,
  );
}

/* ------------------------------------------------------------------ state */

const state = {
  /** @type {Graph | null} */
  graph: null,
  /** @type {Map<string, GraphNode>} */
  nodes: new Map(),
  /** Undirected neighbors, from the whole graph. @type {Map<string, Set<string>>} */
  adjacency: new Map(),
  /** @type {string | null} */
  selected: null,
  /** @type {string | null} */
  hovered: null,
  query: "",
  /** @type {GroupBy} */
  groupBy: "folder",
  scope: 0,
  showDaily: true,
  showArchive: false,
  showOrphans: true,
  view: "graph",
  /** Groups the legend highlights, for the current grouping. @type {Set<string>} */
  highlight: new Set(),
  /** The phone tab a note was opened from, to return to when it closes. */
  tabBeforeNote: { pane: "center", view: "graph" },
  /** Show every group in the legend, not just the largest. */
  legendAll: false,
  /** Side panels put away on a wide screen. */
  hideFolders: false,
  hideNote: false,
  /** @type {Set<string>} */
  expanded: new Set(),
  /** False until the folder state is saved once; then top folders start open. */
  expandedSaved: false,
  /** @type {Map<string, number>} group -> palette index */
  colorIndex: new Map(),
  /** @type {Map<string, string>} node id -> fill color, for the current grouping and theme */
  nodeColor: new Map(),
  /** @type {Map<string, string>} node id -> lowercased title, path and #tags, for filtering */
  searchKey: new Map(),
  /** Notes the full-text search found for the current query. @type {Set<string> | null} */
  searchHits: null,
  loadedAt: 0,
  /**
   * Bumped per request of each kind, so a slow answer can't replace a newer
   * one (or reopen results the user already cleared).
   */
  noteRequest: 0,
  graphRequest: 0,
  searchRequest: 0,
  /** The vault checks, asked for once per load of the graph. @type {Promise<HealthView> | null} */
  health: null,
  /** Health groups the reader opened or closed, kept across re-renders. @type {Map<string, boolean>} */
  healthOpen: new Map(),
};

function loadPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}");
    if (["folder", "area", "type"].includes(saved.groupBy)) state.groupBy = saved.groupBy;
    if (typeof saved.showDaily === "boolean") state.showDaily = saved.showDaily;
    if (typeof saved.showArchive === "boolean") state.showArchive = saved.showArchive;
    if (typeof saved.showOrphans === "boolean") state.showOrphans = saved.showOrphans;
    if (typeof saved.hideFolders === "boolean") state.hideFolders = saved.hideFolders;
    if (typeof saved.hideNote === "boolean") state.hideNote = saved.hideNote;
    if (Array.isArray(saved.expanded)) {
      state.expandedSaved = true;
      state.expanded = new Set(
        saved.expanded.filter((/** @type {unknown} */ f) => typeof f === "string"),
      );
    }
  } catch {
    // Private windows and blocked storage: defaults are fine.
  }
}

function savePrefs() {
  try {
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({
        groupBy: state.groupBy,
        showDaily: state.showDaily,
        showArchive: state.showArchive,
        showOrphans: state.showOrphans,
        hideFolders: state.hideFolders,
        hideNote: state.hideNote,
        expanded: [...state.expanded],
      }),
    );
  } catch {
    // Not essential.
  }
}

/* ------------------------------------------------------------- data */

/** The sign-in in front of the UI (Cloudflare Access) has expired. */
class SignInError extends Error {}

/** The API answered with an error status. */
class ApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   */
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/**
 * GET a JSON API path. Cloudflare Access answers an expired session with a
 * redirect to its sign-in page, which a fetch can't follow, so that and a
 * 401 both mean "sign in again".
 * @param {string} url
 */
async function api(url) {
  /** @type {Response} */
  let res;
  try {
    res = await fetch(url, { headers: { accept: "application/json" }, redirect: "manual" });
  } catch {
    throw new Error("Could not reach the vault. Check the connection and reload.");
  }
  if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) {
    throw new SignInError("Your sign-in has expired. Reload the page to sign in again.");
  }
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body && typeof body.error === "string") message = body.error;
    } catch {
      // keep the status line
    }
    throw new ApiError(message, res.status);
  }
  return res.json();
}

/** @param {unknown} error */
function showError(error) {
  byId("error-text").textContent = error instanceof Error ? error.message : String(error);
  // Only a page load can follow Access's redirect to its sign-in page.
  byId("error-reload").hidden = !(error instanceof SignInError);
  byId("error").hidden = false;
}

function hideError() {
  byId("error").hidden = true;
}

/** @param {GraphNode} node */
function isDaily(node) {
  return node.type === "daily" || node.folder === "daily" || node.folder.startsWith("daily/");
}

/** @param {GraphNode} node */
function searchKeyOf(node) {
  return `${node.title}\n${node.id}\n${node.tags.map((t) => `#${t}`).join(" ")}`.toLowerCase();
}

/** @param {GraphNode} node */
function matchesQuery(node) {
  if (!state.query) return true;
  if (state.searchHits?.has(node.id)) return true;
  // "#tag" alone means that exact tag, as the search API reads it.
  const tag = /^#([^\s#]+)$/.exec(state.query)?.[1];
  if (tag) return node.tags.includes(tag);
  return (state.searchKey.get(node.id) ?? searchKeyOf(node)).includes(state.query);
}

/**
 * The group a node is colored and counted by.
 * @param {GraphNode} node
 * @param {GroupBy} [by]
 */
function groupOf(node, by = state.groupBy) {
  if (by === "type") return node.type || "note";
  if (node.archived) return "archive";
  const parts = node.folder.split("/").filter(Boolean);
  if (by === "area") return node.area ?? parts[0] ?? "(root)";
  return parts.slice(0, 2).join("/") || "(root)";
}

/** Assign palette slots, most common group first, so colors stay stable, then color every node. */
function assignColors() {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const node of state.nodes.values()) {
    const group = groupOf(node);
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  const groups = [...counts.entries()]
    .filter(([group]) => group !== "archive")
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  state.colorIndex = new Map(groups.map(([group], i) => [group, i]));
  state.nodeColor = new Map([...state.nodes.values()].map((node) => [node.id, groupColor(node)]));
}

/** @type {{ palette: string[], dark: boolean, archive: string, edge: string, edgeHot: string, label: string, halo: string, accent: string, canvas: string, font: string } | null} */
let colors = null;

function readColors() {
  const style = getComputedStyle(document.documentElement);
  const v = (/** @type {string} */ name) => style.getPropertyValue(name).trim();
  colors = {
    palette: Array.from({ length: PALETTE_SIZE }, (_, i) => v(`--c${i}`)),
    archive: v("--node-archive"),
    edge: v("--edge"),
    edgeHot: v("--edge-hot"),
    label: v("--label"),
    halo: v("--halo"),
    accent: v("--accent"),
    canvas: v("--canvas"),
    dark: window.matchMedia("(prefers-color-scheme: dark)").matches,
    font: getComputedStyle(document.body).fontFamily,
  };
  return colors;
}

/** @param {GraphNode} node */
function colorOf(node) {
  return state.nodeColor.get(node.id) ?? groupColor(node);
}

/** @param {GraphNode} node */
function groupColor(node) {
  const c = colors ?? readColors();
  const group = groupOf(node);
  if (group === "archive") return c.archive;
  const index = state.colorIndex.get(group) ?? 0;
  const named = c.palette[index];
  if (named) return named;
  // Past the named palette: spread further hues by the golden angle.
  return `hsl(${Math.round((index * 137.508 + 20) % 360)} 55% ${c.dark ? 66 : 44}%)`;
}

/**
 * Whether the Daily and Archive filters let a note through. The open note
 * always passes, so it stays in the tree and graph whatever they say.
 * @param {GraphNode} node
 * @param {string | null} [selected]
 */
function passesFilters(node, selected = state.selected) {
  return node.id === selected || passesOwnFilters(node);
}

/** @param {GraphNode} node */
function passesOwnFilters(node) {
  return (state.showArchive || !node.archived) && (state.showDaily || !isDaily(node));
}

/**
 * The ids the graph and matrix show, after the filters and the scope.
 * @param {string | null} [selected] the open note (the current one by default)
 */
function visibleIds(selected = state.selected) {
  const graph = state.graph;
  if (!graph) return new Set();
  /** @type {Set<string>} */
  let ids = new Set(graph.nodes.filter((n) => passesFilters(n, selected)).map((n) => n.id));
  // The selected note anchors the scope even when a filter hides notes like it.
  if (state.scope > 0 && selected && state.nodes.has(selected)) {
    const keep = new Set([selected]);
    let frontier = [selected];
    for (let depth = 0; depth < state.scope; depth++) {
      /** @type {string[]} */
      const next = [];
      for (const id of frontier) {
        for (const neighbor of state.adjacency.get(id) ?? []) {
          if (ids.has(neighbor) && !keep.has(neighbor)) {
            keep.add(neighbor);
            next.push(neighbor);
          }
        }
      }
      frontier = next;
    }
    ids = keep;
  }
  if (!state.showOrphans) {
    const linked = new Set();
    for (const link of graph.links) {
      if (ids.has(link.source) && ids.has(link.target)) {
        linked.add(link.source);
        linked.add(link.target);
      }
    }
    ids = new Set([...ids].filter((id) => linked.has(id) || id === selected));
  }
  return ids;
}

/**
 * Whether opening note b instead of a changes which notes the graph or the
 * tree shows. The open note is kept past every filter and the search, so
 * opening or closing one can add or drop it, or move the scope.
 * @param {string | null} a
 * @param {string | null} b
 */
function viewsDiffer(a, b) {
  if (a === b) return false;
  const x = visibleIds(a);
  const y = visibleIds(b);
  if (x.size !== y.size || [...x].some((id) => !y.has(id))) return true;
  return [a, b].some((id) => {
    const node = id ? state.nodes.get(id) : undefined;
    return node !== undefined && (!passesOwnFilters(node) || !matchesQuery(node));
  });
}

/* ------------------------------------------------------------- graph view */

class GraphView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {HTMLElement} tooltip
   */
  constructor(canvas, tooltip) {
    this.canvas = canvas;
    this.tooltip = tooltip;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("This browser can't draw on a canvas");
    this.ctx = ctx;
    this.transform = { x: 0, y: 0, k: 1 };
    /** True once the user pans or zooms; until then a resize refits the graph. */
    this.userMoved = false;
    /** @type {VNode[]} */
    this.nodes = [];
    /** @type {{ source: VNode, target: VNode }[]} */
    this.links = [];
    /** @type {Map<string, VNode>} */
    this.index = new Map();
    /** Last known positions, so filtering keeps the layout steady. @type {Map<string, { x: number, y: number }>} */
    this.positions = new Map();
    /** @type {Simulation | null} */
    this.sim = null;
    this.refitWhenSettled = false;
    /** Height of the legend over the canvas's bottom edge, kept clear of labels. */
    this.legendHeight = 0;
    this.frame = 0;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.labelDegree = Infinity;
    /** The most linked nodes, whose labels show at any zoom. @type {Set<string>} */
    this.hubs = new Set();
    /** Ids matching the query the last frame drew. @type {{ query: string, ids: Set<string> } | null} */
    this.matches = null;
    /** Size of the tooltip for the node it shows. @type {{ id: string, w: number, h: number } | null} */
    this.tip = null;
    /** @type {Map<number, { x: number, y: number }>} */
    this.pointers = new Map();
    /** @type {{ kind: "node", node: VNode, startX: number, startY: number, moved: boolean } | { kind: "pan", startX: number, startY: number, tx: number, ty: number, moved: boolean } | { kind: "pinch", distance: number, k: number, cx: number, cy: number, tx: number, ty: number } | null} */
    this.gesture = null;
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.bindEvents();
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    // Hidden (the matrix is showing): keep the size and view it had.
    if (rect.width === 0 || rect.height === 0) return;
    const first = this.width === 0;
    this.width = rect.width;
    this.height = rect.height;
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.round(rect.width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(rect.height * this.dpr));
    // Keep the whole graph in view while the page settles (a phone's toolbar
    // wraps after the first layout), but never undo the user's own view.
    if ((first || !this.userMoved) && this.nodes.length > 0) this.fit();
    this.schedule();
  }

  /**
   * Show these nodes and the links among them.
   * @param {GraphNode[]} nodes
   * @param {GraphLink[]} links
   * @param {{ fit?: boolean }} [options]
   */
  setData(nodes, links, options = {}) {
    for (const node of this.nodes) this.positions.set(node.id, { x: node.x, y: node.y });
    /** @type {Map<string, number>} */
    const degree = new Map();
    for (const link of links) {
      degree.set(link.source, (degree.get(link.source) ?? 0) + 1);
      degree.set(link.target, (degree.get(link.target) ?? 0) + 1);
    }
    let known = 0;
    this.nodes = nodes.map((node) => {
      const pos = this.positions.get(node.id);
      if (pos) known++;
      return {
        ...node,
        x: pos?.x ?? Number.NaN,
        y: pos?.y ?? Number.NaN,
        vx: 0,
        vy: 0,
        degree: degree.get(node.id) ?? 0,
      };
    });
    this.index = new Map(this.nodes.map((n, i) => [n.id, /** @type {VNode} */ (this.nodes[i])]));
    /** @type {{ source: VNode, target: VNode }[]} */
    const pairs = [];
    /** @type {{ source: number, target: number }[]} */
    const simLinks = [];
    const ordinal = new Map(this.nodes.map((n, i) => [n.id, i]));
    for (const link of links) {
      const s = ordinal.get(link.source);
      const t = ordinal.get(link.target);
      if (s === undefined || t === undefined) continue;
      simLinks.push({ source: s, target: t });
      pairs.push({
        source: /** @type {VNode} */ (this.nodes[s]),
        target: /** @type {VNode} */ (this.nodes[t]),
      });
    }
    this.links = pairs;
    const degrees = this.nodes.map((n) => n.degree).sort((a, b) => b - a);
    this.labelDegree = Math.max(3, degrees[Math.floor(degrees.length * 0.06)] ?? Infinity);
    this.hubs = new Set(
      [...this.nodes]
        .filter((n) => n.degree > 0)
        .sort((a, b) => b.degree - a.degree)
        .slice(0, HUB_LABELS)
        .map((n) => n.id),
    );
    this.matches = null;

    this.sim = new Simulation(this.nodes, simLinks);
    const mostlyKnown = this.nodes.length > 0 && known / this.nodes.length > 0.8;
    if (mostlyKnown) {
      this.sim.alpha = 0.35;
    } else {
      // Settle most of the layout before the first frame, so it doesn't
      // explode open; a big vault finishes settling on screen.
      const start = performance.now();
      for (let i = 0; i < 160 && this.sim.running && performance.now() - start < WARMUP_MS; i++) {
        this.sim.tick();
      }
    }
    if (options.fit || !mostlyKnown) this.fit();
    // The layout keeps spreading after the first frame: fit again when it
    // settles, unless the user has moved the view by then.
    this.refitWhenSettled = options.fit || !mostlyKnown;
    byId("graph-empty").hidden = this.nodes.length > 0;
    this.schedule();
  }

  /** Draw on the next frame, and keep animating while the layout moves. */
  schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.sim?.running) {
        this.sim.tick();
        this.schedule();
      } else if (this.refitWhenSettled) {
        this.refitWhenSettled = false;
        if (!this.userMoved) this.fit();
      }
      this.draw();
    });
  }

  fit() {
    if (this.nodes.length === 0 || this.width === 0) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of this.nodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x);
      maxY = Math.max(maxY, n.y);
    }
    // Room for labels at the sides, the buttons on top, and the legend below.
    const pad = 60;
    const legend = document.getElementById("legend");
    const bottom = legend && !legend.hidden ? Math.max(pad, legend.offsetHeight + 36) : pad;
    const top = pad;
    const w = Math.max(maxX - minX, 1);
    const h = Math.max(maxY - minY, 1);
    const k = Math.max(
      Math.min((this.width - pad * 2) / w, (this.height - top - bottom) / h, 2.2),
      0.05,
    );
    this.userMoved = false;
    this.transform = {
      k,
      x: this.width / 2 - ((minX + maxX) / 2) * k,
      y: top + (this.height - top - bottom) / 2 - ((minY + maxY) / 2) * k,
    };
    this.schedule();
  }

  /**
   * Bring a node into view: left alone when it is already well inside the
   * window, otherwise centered (zooming in to at least 1x).
   * @param {string} id
   */
  focus(id) {
    const node = this.index.get(id);
    if (!node) return false;
    const { x, y, k: current } = this.transform;
    const px = node.x * current + x;
    const py = node.y * current + y;
    const margin = 60;
    if (
      current >= 0.5 &&
      px > margin &&
      px < this.width - margin &&
      py > margin &&
      py < this.height - Math.max(margin, this.legendHeight)
    ) {
      this.schedule();
      return true;
    }
    const k = Math.max(current, 1);
    this.userMoved = true;
    // Centered in the part of the canvas the legend leaves free.
    const midY = (this.height - this.legendHeight) / 2;
    this.transform = { k, x: this.width / 2 - node.x * k, y: midY - node.y * k };
    this.schedule();
    return true;
  }

  /** @param {VNode} node */
  radius(node) {
    return (
      (3.2 + Math.sqrt(node.degree) * 1.5) *
      Math.min(Math.max(Math.sqrt(this.transform.k), 0.7), 1.8)
    );
  }

  /**
   * The node under a canvas point, if any.
   * @param {number} sx
   * @param {number} sy
   * @param {number} [slop] how far outside a dot still counts (more for a finger)
   */
  nodeAt(sx, sy, slop = 5) {
    const { x, y, k } = this.transform;
    let best = null;
    let bestDist = Infinity;
    for (const node of this.nodes) {
      const dx = node.x * k + x - sx;
      const dy = node.y * k + y - sy;
      const dist = Math.hypot(dx, dy);
      if (dist <= this.radius(node) + slop && dist < bestDist) {
        best = node;
        bestDist = dist;
      }
    }
    return best;
  }

  /** @param {MouseEvent} event */
  point(event) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  /**
   * Zoom by a factor around a canvas point.
   * @param {number} factor
   * @param {number} cx
   * @param {number} cy
   */
  zoomAt(factor, cx, cy) {
    const { x, y, k } = this.transform;
    const next = Math.min(Math.max(k * factor, 0.05), 8);
    const ratio = next / k;
    this.userMoved = true;
    this.transform = { k: next, x: cx - (cx - x) * ratio, y: cy - (cy - y) * ratio };
    this.schedule();
  }

  bindEvents() {
    const canvas = this.canvas;
    canvas.addEventListener("pointerdown", (event) => {
      canvas.setPointerCapture(event.pointerId);
      const p = this.point(event);
      this.pointers.set(event.pointerId, p);
      this.hideTooltip();
      if (this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        if (!a || !b) return;
        if (this.gesture?.kind === "node") this.release(this.gesture.node);
        this.gesture = {
          kind: "pinch",
          distance: Math.hypot(a.x - b.x, a.y - b.y) || 1,
          k: this.transform.k,
          cx: (a.x + b.x) / 2,
          cy: (a.y + b.y) / 2,
          tx: this.transform.x,
          ty: this.transform.y,
        };
        return;
      }
      const node = this.nodeAt(p.x, p.y, event.pointerType === "touch" ? 14 : 5);
      if (node) {
        this.gesture = { kind: "node", node, startX: p.x, startY: p.y, moved: false };
      } else {
        this.gesture = {
          kind: "pan",
          startX: p.x,
          startY: p.y,
          tx: this.transform.x,
          ty: this.transform.y,
          moved: false,
        };
      }
      canvas.classList.add("dragging");
    });

    canvas.addEventListener("pointermove", (event) => {
      const p = this.point(event);
      if (this.pointers.has(event.pointerId)) this.pointers.set(event.pointerId, p);
      const gesture = this.gesture;
      if (!gesture) {
        this.hover(p.x, p.y);
        return;
      }
      if (gesture.kind === "pinch") {
        const [a, b] = [...this.pointers.values()];
        if (!a || !b) return;
        const distance = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const k = Math.min(Math.max((gesture.k * distance) / gesture.distance, 0.05), 8);
        const cx = (a.x + b.x) / 2;
        const cy = (a.y + b.y) / 2;
        const ratio = k / gesture.k;
        this.userMoved = true;
        this.transform = {
          k,
          x: cx - (gesture.cx - gesture.tx) * ratio,
          y: cy - (gesture.cy - gesture.ty) * ratio,
        };
        this.schedule();
        return;
      }
      if (!gesture.moved && Math.hypot(p.x - gesture.startX, p.y - gesture.startY) < 4) return;
      gesture.moved = true;
      if (gesture.kind === "node") {
        const { x, y, k } = this.transform;
        gesture.node.fx = (p.x - x) / k;
        gesture.node.fy = (p.y - y) / k;
        this.sim?.reheat(0.25);
      } else {
        this.userMoved = true;
        this.transform = {
          ...this.transform,
          x: gesture.tx + p.x - gesture.startX,
          y: gesture.ty + p.y - gesture.startY,
        };
      }
      this.schedule();
    });

    const end = (/** @type {PointerEvent} */ event) => {
      this.pointers.delete(event.pointerId);
      const gesture = this.gesture;
      if (gesture?.kind === "pinch") {
        if (this.pointers.size === 0) this.gesture = null;
        return;
      }
      this.gesture = null;
      canvas.classList.remove("dragging");
      if (gesture?.kind === "node") {
        this.release(gesture.node);
        if (!gesture.moved && event.type === "pointerup")
          selectNote(gesture.node.id, { focus: false });
      } else if (gesture?.kind === "pan" && !gesture.moved && event.type === "pointerup") {
        // A tap on the empty background lets go of the open note, or else of
        // the legend's highlight.
        if (state.selected) closeNote();
        else if (state.highlight.size > 0) {
          state.highlight.clear();
          renderLegend();
          renderStats();
          this.schedule();
        }
      }
    };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    canvas.addEventListener("pointerleave", () => {
      if (!this.gesture) this.setHovered(null);
    });

    canvas.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        const p = this.point(event);
        const scale = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 400 : 1;
        this.zoomAt(Math.exp(-event.deltaY * scale * 0.0015), p.x, p.y);
      },
      { passive: false },
    );

    canvas.addEventListener("dblclick", (event) => {
      const p = this.point(event);
      if (!this.nodeAt(p.x, p.y)) this.fit();
    });
  }

  /** @param {VNode} node */
  release(node) {
    node.fx = null;
    node.fy = null;
    this.sim?.reheat(0.1);
    this.schedule();
  }

  /**
   * @param {number} sx
   * @param {number} sy
   */
  hover(sx, sy) {
    const node = this.nodeAt(sx, sy);
    this.setHovered(node?.id ?? null);
    if (!node) return;
    const tip = this.tooltip;
    if (this.tip?.id !== node.id || tip.hidden) {
      // Rebuild and measure only when the note changes, not on every move.
      tip.replaceChildren(
        el("strong", { text: node.title }),
        el("small", { text: node.folder || "(vault root)" }),
      );
      tip.hidden = false;
      this.tip = { id: node.id, w: tip.offsetWidth, h: tip.offsetHeight };
    }
    const left = Math.min(sx + 14, this.width - this.tip.w - 8);
    const top = Math.min(sy + 14, this.height - this.tip.h - 8);
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.max(8, top)}px`;
  }

  hideTooltip() {
    this.tooltip.hidden = true;
    this.tip = null;
  }

  /** Ids matching the current query, recomputed only when it changes. */
  matched() {
    if (this.matches?.query !== state.query) {
      this.matches = {
        query: state.query,
        ids: new Set(this.nodes.filter((n) => matchesQuery(n)).map((n) => n.id)),
      };
    }
    return this.matches.ids;
  }

  /** @param {string | null} id */
  setHovered(id) {
    if (id === null) this.hideTooltip();
    if (state.hovered === id) return;
    state.hovered = id;
    this.canvas.classList.toggle("over-node", id !== null);
    this.schedule();
  }

  draw() {
    const { ctx, dpr, width, height } = this;
    const c = colors ?? readColors();
    const { x: tx, y: ty, k } = this.transform;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (this.nodes.length === 0) return;

    const focus = state.hovered ?? state.selected;
    const focusSet =
      focus && this.index.has(focus)
        ? new Set([focus, ...(state.adjacency.get(focus) ?? [])])
        : null;
    const query = state.query;
    const matched = query ? this.matched() : null;
    const highlight = state.highlight.size > 0 ? state.highlight : null;
    const filtering = matched !== null || highlight !== null;
    /**
     * Bright: the open note, its neighbors (or the hovered note's), and what
     * the search and the legend pick out. The rest is dimmed.
     * @param {VNode} node
     */
    const bright = (node) => {
      const picked =
        (matched === null || matched.has(node.id)) &&
        (highlight === null || highlight.has(groupOf(node)));
      if (node.id === state.selected) return true;
      if (focusSet) return focusSet.has(node.id) || (filtering && picked);
      return picked;
    };
    const dimAny = focusSet !== null || filtering;
    const sx = (/** @type {VNode} */ n) => n.x * k + tx;
    const sy = (/** @type {VNode} */ n) => n.y * k + ty;

    // Links: the quiet ones first, then those touching the focused note on
    // top: solid for its own links, dashed for notes that link to it.
    ctx.lineWidth = 1;
    ctx.strokeStyle = c.edge;
    ctx.globalAlpha = dimAny ? 0.45 : 1;
    ctx.beginPath();
    /** @type {{ source: VNode, target: VNode }[]} */
    const out = [];
    /** @type {{ source: VNode, target: VNode }[]} */
    const incoming = [];
    for (const link of this.links) {
      if (focus && link.source.id === focus) {
        out.push(link);
        continue;
      }
      if (focus && link.target.id === focus) {
        incoming.push(link);
        continue;
      }
      ctx.moveTo(sx(link.source), sy(link.source));
      ctx.lineTo(sx(link.target), sy(link.target));
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = c.edgeHot;
    ctx.lineWidth = 1.4;
    for (const [list, dash] of /** @type {const} */ ([
      [out, []],
      [incoming, [4, 3]],
    ])) {
      if (list.length === 0) continue;
      ctx.setLineDash(dash);
      ctx.beginPath();
      for (const link of list) {
        ctx.moveTo(sx(link.source), sy(link.source));
        ctx.lineTo(sx(link.target), sy(link.target));
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Nodes.
    for (const node of this.nodes) {
      ctx.globalAlpha = bright(node) ? 1 : 0.2;
      ctx.fillStyle = colorOf(node);
      ctx.beginPath();
      ctx.arc(sx(node), sy(node), this.radius(node), 0, Math.PI * 2);
      ctx.fill();
      if (node.id === state.selected) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = c.accent;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(sx(node), sy(node), this.radius(node) + 3.5, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // Labels: everything once zoomed in, otherwise the most linked notes and
    // whatever is in focus. Higher-priority labels claim their space first,
    // trying below, above, right and left of the dot; one with no free spot
    // is skipped. A placed label's dot is kept clear for the labels after it.
    const size = k > 2.5 ? 13 : 12;
    ctx.font = `${size}px ${c.font}`;
    ctx.textBaseline = "top";
    ctx.lineJoin = "round";
    /** @type {{ node: VNode, rank: number, dim: boolean }[]} */
    const labels = [];
    for (const node of this.nodes) {
      const isBright = bright(node);
      const isHub = this.hubs.has(node.id);
      const inFocus = focusSet?.has(node.id) ?? false;
      const show =
        k >= 1.5 ||
        (dimAny && isBright) ||
        isHub ||
        node.id === state.selected ||
        (node.degree >= this.labelDegree && k >= 0.55);
      if (!show) continue;
      const dim = dimAny && !isBright;
      if (dim && k < 1.5) continue;
      const x = sx(node);
      const y = sy(node);
      if (x < -200 || x > width + 200 || y < -40 || y > height + 40) continue;
      const rank =
        node.id === state.selected
          ? 0
          : node.id === focus
            ? 1
            : inFocus || (filtering && isBright)
              ? 2
              : isHub
                ? 3
                : 4;
      labels.push({ node, rank, dim });
    }
    labels.sort((a, b) => a.rank - b.rank || b.node.degree - a.node.degree);
    /** Placed boxes, bucketed by 64px cells. @type {Map<string, [number, number, number, number][]>} */
    const placed = new Map();
    const cellKey = (/** @type {number} */ cx, /** @type {number} */ cy) => `${cx},${cy}`;
    /** @param {[number, number, number, number]} box */
    const clashes = (box) => {
      const [x0, y0, x1, y1] = box;
      for (let cx = Math.floor(x0 / 64); cx <= Math.floor(x1 / 64); cx++) {
        for (let cy = Math.floor(y0 / 64); cy <= Math.floor(y1 / 64); cy++) {
          for (const [ox0, oy0, ox1, oy1] of placed.get(cellKey(cx, cy)) ?? []) {
            if (x0 < ox1 && x1 > ox0 && y0 < oy1 && y1 > oy0) return true;
          }
        }
      }
      return false;
    };
    /** @param {[number, number, number, number]} box */
    const reserve = (box) => {
      const [x0, y0, x1, y1] = box;
      for (let cx = Math.floor(x0 / 64); cx <= Math.floor(x1 / 64); cx++) {
        for (let cy = Math.floor(y0 / 64); cy <= Math.floor(y1 / 64); cy++) {
          const key = cellKey(cx, cy);
          const list = placed.get(key);
          if (list) list.push(box);
          else placed.set(key, [box]);
        }
      }
    };
    /** @param {VNode} node */
    const dotBox = (node) => {
      const r = this.radius(node) + 1;
      return /** @type {[number, number, number, number]} */ ([
        sx(node) - r,
        sy(node) - r,
        sx(node) + r,
        sy(node) + r,
      ]);
    };
    // Every bright dot on screen, in the same buckets, so labels can avoid them.
    /** @type {Map<string, { id: string, box: [number, number, number, number] }[]>} */
    const dots = new Map();
    for (const node of this.nodes) {
      if (dimAny && !bright(node)) continue;
      const box = dotBox(node);
      if (box[2] < 0 || box[0] > width || box[3] < 0 || box[1] > height) continue;
      for (let cx = Math.floor(box[0] / 64); cx <= Math.floor(box[2] / 64); cx++) {
        for (let cy = Math.floor(box[1] / 64); cy <= Math.floor(box[3] / 64); cy++) {
          const key = cellKey(cx, cy);
          const list = dots.get(key);
          if (list) list.push({ id: node.id, box });
          else dots.set(key, [{ id: node.id, box }]);
        }
      }
    }
    /**
     * How many other dots a label box would cover.
     * @param {[number, number, number, number]} box
     * @param {string} own the label's own dot, which it sits beside
     */
    const dotsCovered = (box, own) => {
      const [x0, y0, x1, y1] = box;
      /** @type {Set<string>} */
      const hit = new Set();
      for (let cx = Math.floor(x0 / 64); cx <= Math.floor(x1 / 64); cx++) {
        for (let cy = Math.floor(y0 / 64); cy <= Math.floor(y1 / 64); cy++) {
          for (const dot of dots.get(cellKey(cx, cy)) ?? []) {
            if (dot.id === own) continue;
            const [ox0, oy0, ox1, oy1] = dot.box;
            if (x0 < ox1 && x1 > ox0 && y0 < oy1 && y1 > oy0) hit.add(dot.id);
          }
        }
      }
      return hit.size;
    };
    // Labels stay above the legend.
    const floor = height - this.legendHeight;
    for (const id of [state.selected, focus]) {
      const node = id ? this.index.get(id) : undefined;
      if (node) reserve(dotBox(node));
    }
    for (const { node, rank, dim } of labels) {
      const text = node.title.length > 42 ? `${node.title.slice(0, 40)}…` : node.title;
      const x = sx(node);
      const y = sy(node);
      const r = this.radius(node);
      const w = ctx.measureText(text).width + 6;
      const h = size + 3;
      /** Text box candidates: below, above, right, left. @type {[number, number, number, number][]} */
      const candidates = [
        [x - w / 2, y + r + 4, x + w / 2, y + r + 4 + h],
        [x - w / 2, y - r - 4 - h, x + w / 2, y - r - 4],
        [x + r + 4, y - h / 2, x + r + 4 + w, y + h / 2],
        [x - r - 4 - w, y - h / 2, x - r - 4, y + h / 2],
      ];
      // Slide a box that runs off the side back into the window.
      const spots = candidates.map(([x0, y0, x1, y1]) => {
        const shift = x0 < 4 ? 4 - x0 : x1 > width - 4 ? width - 4 - x1 : 0;
        return /** @type {[number, number, number, number]} */ ([x0 + shift, y0, x1 + shift, y1]);
      });
      const free = spots.filter((spot) => spot[1] >= 2 && spot[3] <= floor && !clashes(spot));
      // The spot covering the fewest other dots wins (the first of a tie). Only
      // the open or hovered note, or a hub when nothing is picked out, takes
      // a spot over a dot rather than go unlabeled.
      let box;
      let fewest = Number.POSITIVE_INFINITY;
      for (const spot of free) {
        const covered = dotsCovered(spot, node.id);
        if (covered < fewest) {
          box = spot;
          fewest = covered;
        }
        if (covered === 0) break;
      }
      const mayCover = rank <= 1 || (rank === 3 && !focusSet && !filtering);
      if (!box || (fewest > 0 && !mayCover)) continue;
      reserve(box);
      reserve(dotBox(node));
      ctx.globalAlpha = dim ? 0.3 : 1;
      ctx.textAlign = "center";
      const cx = (box[0] + box[2]) / 2;
      ctx.strokeStyle = c.halo;
      ctx.lineWidth = 4;
      ctx.strokeText(text, cx, box[1] + 1.5);
      ctx.fillStyle = c.label;
      ctx.fillText(text, cx, box[1] + 1.5);
    }
    ctx.globalAlpha = 1;
  }
}

/* ------------------------------------------------------------- views */

/** @type {GraphView} */
let graphView;

function renderGraph(options = {}) {
  const graph = state.graph;
  if (!graph) return;
  const ids = visibleIds();
  const nodes = graph.nodes.filter((n) => ids.has(n.id));
  const links = graph.links.filter((l) => ids.has(l.source) && ids.has(l.target));
  graphView.setData(nodes, links, options);
  renderLegend();
  renderStats();
  renderScopePill();
  if (state.view === "matrix") renderMatrix();
}

/** Notes and links on screen, and how many of them match the search. */
function renderStats() {
  const graph = state.graph;
  if (!graph) return;
  const shown = graphView.nodes.length;
  const links = graphView.links.length;
  const base = `${shown} of ${graph.nodes.length} notes · ${links} link${links === 1 ? "" : "s"}`;
  const picked = state.highlight.size
    ? graphView.nodes.filter((n) => state.highlight.has(groupOf(n))).length
    : 0;
  const prefix = [
    state.query ? `${graphView.matched().size} match` : "",
    state.highlight.size ? `${picked} highlighted` : "",
  ].filter(Boolean);
  byId("stats").textContent = [...prefix, base].join(" · ");
}

/** The legend groups the notes the filters let through; a group can be highlighted. */
function renderLegend() {
  /** @type {Map<string, { count: number, node: GraphNode }>} */
  const groups = new Map();
  for (const node of state.graph?.nodes ?? []) {
    if (!passesFilters(node)) continue;
    const group = groupOf(node);
    const entry = groups.get(group);
    if (entry) entry.count++;
    else groups.set(group, { count: 1, node });
  }
  const sorted = [...groups.entries()].sort(
    (a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]),
  );
  const LIMIT = 12;
  // Highlighted groups always show, so they can be turned off.
  const shown = state.legendAll
    ? sorted
    : sorted.filter(([group], i) => i < LIMIT || state.highlight.has(group));
  const legend = byId("legend");
  const buttons = shown.map(([group, { count, node }]) => {
    const swatch = el("i");
    swatch.style.background = colorOf(node);
    const on = state.highlight.has(group);
    return el(
      "button",
      {
        title: on ? `Stop highlighting ${group}` : `Highlight ${group}`,
        attrs: { type: "button", "data-group": group, "aria-pressed": String(on) },
      },
      [swatch, `${group} ${count}`],
    );
  });
  if (sorted.length > LIMIT) {
    buttons.push(
      el("button", {
        className: "more",
        text: state.legendAll ? "Fewer" : `+${sorted.length - shown.length} more`,
        attrs: { type: "button", "data-more": "" },
      }),
    );
  }
  legend.replaceChildren(...buttons);
  legend.hidden = groups.size === 0;
  graphView.legendHeight = legend.hidden ? 0 : legend.offsetHeight + 16;
}

/** A pill on the canvas while the graph shows one note's neighborhood. */
function renderScopePill() {
  const pill = byId("scope-pill");
  const node = state.selected ? state.nodes.get(state.selected) : undefined;
  pill.hidden = !(state.scope > 0 && node);
  if (node) {
    byId("scope-text").textContent =
      `${node.title} and ${state.scope === 1 ? "its links" : "two steps out"}`;
  }
}

/** Back to the whole vault. */
function clearScope() {
  state.scope = 0;
  /** @type {HTMLSelectElement} */ (byId("scope")).value = "0";
  markFilters();
  renderGraph({ fit: true });
}

/* Folder tree */

/** @typedef {{ name: string, path: string, folders: Map<string, TreeFolder>, notes: GraphNode[], count: number }} TreeFolder */

function buildTree() {
  /** @type {TreeFolder} */
  const root = { name: "", path: "", folders: new Map(), notes: [], count: 0 };
  for (const node of state.graph?.nodes ?? []) {
    if (!passesFilters(node) || (!matchesQuery(node) && node.id !== state.selected)) continue;
    let folder = root;
    folder.count++;
    for (const part of node.folder.split("/").filter(Boolean)) {
      const path = folder.path ? `${folder.path}/${part}` : part;
      let next = folder.folders.get(part);
      if (!next) {
        next = { name: part, path, folders: new Map(), notes: [], count: 0 };
        folder.folders.set(part, next);
      }
      next.count++;
      folder = next;
    }
    folder.notes.push(node);
  }
  return root;
}

/**
 * @param {TreeFolder} folder
 * @param {boolean} openAll
 * @returns {HTMLElement[]}
 */
function renderFolderChildren(folder, openAll) {
  /** @type {HTMLElement[]} */
  const folderItems = [];
  /** @type {HTMLElement[]} */
  const archive = [];
  const folders = [...folder.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const sub of folders) {
    const open = openAll || state.expanded.has(sub.path);
    const groupId = `tree-${++treeIds}`;
    const row = el(
      "button",
      {
        className: "row folder-row",
        attrs: {
          type: "button",
          role: "treeitem",
          "data-folder": sub.path,
          "aria-expanded": String(open),
          "aria-owns": groupId,
        },
      },
      [
        el("span", { className: "caret", text: "▸", attrs: { "aria-hidden": "true" } }),
        el("span", { className: "label", text: sub.name }),
        el("span", { className: "count", text: String(sub.count) }),
      ],
    );
    const children = el(
      "div",
      { className: "children", attrs: { role: "group", id: groupId } },
      renderFolderChildren(sub, openAll),
    );
    // The archive goes last, after the loose notes: it mirrors the live folders.
    (sub.path === "archive" ? archive : folderItems).push(
      el("div", { className: "tree-folder", attrs: { role: "none", "data-open": String(open) } }, [
        row,
        children,
      ]),
    );
  }
  /** @type {HTMLElement[]} */
  const items = folderItems;
  // Daily notes are named by date: newest first.
  const daily = folder.notes.length > 0 && folder.notes.every(isDaily);
  const notes = [...folder.notes].sort((a, b) =>
    daily ? b.title.localeCompare(a.title) : a.title.localeCompare(b.title),
  );
  for (const node of notes) {
    const dot = el("span", { className: "dot", attrs: { "aria-hidden": "true" } });
    dot.style.background = colorOf(node);
    items.push(
      el(
        "button",
        {
          className: "row note-row",
          title: node.id,
          attrs: {
            type: "button",
            role: "treeitem",
            "data-path": node.id,
            "aria-current": String(node.id === state.selected),
          },
        },
        [dot, el("span", { className: "label", text: node.title })],
      ),
    );
  }
  items.push(...archive);
  return items;
}

/** Ids for the tree's folder groups, unique per page. */
let treeIds = 0;

function renderTree() {
  const tree = byId("tree");
  const root = buildTree();
  if (root.count === 0) {
    tree.replaceChildren(
      el("p", {
        className: "empty",
        text: state.query ? "No notes match." : "The vault has no notes.",
      }),
    );
    return;
  }
  tree.replaceChildren(...renderFolderChildren(root, state.query !== ""));
  // One tab stop for the whole tree; arrow keys move within it.
  for (const row of tree.querySelectorAll(".row")) row.setAttribute("tabindex", "-1");
  const selected = tree.querySelector('.note-row[aria-current="true"]');
  const current = selected && isReachable(selected) ? selected : tree.querySelector(".row");
  current?.setAttribute("tabindex", "0");
}

/**
 * True unless the row sits inside a closed folder. Reads the tree's state,
 * not layout, so it holds while the folders pane is hidden on a phone.
 * @param {Element} row
 */
function isReachable(row) {
  for (
    let group = row.closest(".children");
    group;
    group = group.parentElement?.closest(".children") ?? null
  ) {
    if (group.parentElement?.getAttribute("data-open") === "false") return false;
  }
  return true;
}

/** Rows a keyboard user can reach: those not inside a closed folder. */
function visibleRows() {
  return /** @type {HTMLElement[]} */ ([...byId("tree").querySelectorAll(".row")]).filter(
    isReachable,
  );
}

/** @param {HTMLElement} row */
function focusRow(row) {
  for (const other of byId("tree").querySelectorAll('.row[tabindex="0"]')) {
    other.setAttribute("tabindex", "-1");
  }
  row.setAttribute("tabindex", "0");
  row.focus();
}

/**
 * Open or close a folder row's folder.
 * @param {Element} row
 * @param {boolean} [open] the state to set; toggles when absent
 */
function toggleFolder(row, open) {
  const folder = row.getAttribute("data-folder");
  const item = row.parentElement;
  if (folder === null || !item) return;
  const next = open ?? item.getAttribute("data-open") !== "true";
  item.setAttribute("data-open", String(next));
  row.setAttribute("aria-expanded", String(next));
  if (next) state.expanded.add(folder);
  else state.expanded.delete(folder);
  // Closing a folder must not hide the tree's only tab stop inside it.
  const stop = byId("tree").querySelector('.row[tabindex="0"]');
  if (!next && stop && !isReachable(stop)) {
    stop.setAttribute("tabindex", "-1");
    row.setAttribute("tabindex", "0");
  }
  savePrefs();
}

/** Open every folder above a note so it shows in the tree. @param {string} id */
function expandTo(id) {
  const parts = id.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) state.expanded.add(parts.slice(0, i).join("/"));
}

/** @param {boolean} [focus] move keyboard focus to the selected row */
function markTreeSelection(focus = false) {
  const tree = byId("tree");
  for (const row of tree.querySelectorAll(".note-row")) {
    const current = row.getAttribute("data-path") === state.selected;
    row.setAttribute("aria-current", String(current));
    if (current && isReachable(row)) {
      row.scrollIntoView({ block: "nearest" });
      if (focus) focusRow(/** @type {HTMLElement} */ (row));
      else {
        for (const other of tree.querySelectorAll('.row[tabindex="0"]')) {
          other.setAttribute("tabindex", "-1");
        }
        row.setAttribute("tabindex", "0");
      }
    }
  }
}

/* Matrix */

/** @type {{ row: string, col: string } | null} */
let matrixCell = null;

function renderMatrix() {
  const graph = state.graph;
  const host = byId("matrix");
  if (!graph) return;
  const ids = visibleIds();
  /** @type {Map<string, number>} */
  const totals = new Map();
  /** @type {Map<string, GraphLink[]>} */
  const cells = new Map();
  const key = (/** @type {string} */ a, /** @type {string} */ b) => `${a}\u0000${b}`;
  for (const link of graph.links) {
    if (!ids.has(link.source) || !ids.has(link.target)) continue;
    const s = state.nodes.get(link.source);
    const t = state.nodes.get(link.target);
    if (!s || !t) continue;
    const a = groupOf(s);
    const b = groupOf(t);
    totals.set(a, (totals.get(a) ?? 0) + 1);
    if (b !== a) totals.set(b, (totals.get(b) ?? 0) + 1);
    const list = cells.get(key(a, b));
    if (list) list.push(link);
    else cells.set(key(a, b), [link]);
  }
  const groups = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([g]) => g);
  if (groups.length === 0) {
    host.replaceChildren(
      el("p", { className: "hint", text: "No links among the notes these filters show." }),
    );
    byId("matrix-detail").hidden = true;
    return;
  }
  // Links inside a group usually far outnumber those between groups, so the
  // diagonal gets its own scale; otherwise it washes the bridges out.
  let max = 1;
  let maxSelf = 1;
  for (const [cellKey, list] of cells) {
    const [a, b] = cellKey.split("\u0000");
    if (a === b) maxSelf = Math.max(maxSelf, list.length);
    else max = Math.max(max, list.length);
  }
  const head = el("tr", {}, [
    el("th", { className: "corner", text: "from ↓ · to →" }),
    ...groups.map((g) =>
      el("th", { title: g, attrs: { scope: "col" } }, [el("span", { text: g })]),
    ),
  ]);
  const rows = groups.map((row) =>
    el("tr", {}, [
      el("th", { text: row, attrs: { scope: "row" } }),
      ...groups.map((col) => {
        const count = cells.get(key(row, col))?.length ?? 0;
        const self = row === col;
        const weight = count === 0 ? 0 : 0.12 + 0.88 * Math.sqrt(count / (self ? maxSelf : max));
        const button = el("button", {
          text: count ? String(count) : "·",
          title: `${count} link${count === 1 ? "" : "s"} from ${row} to ${col}`,
          attrs: {
            type: "button",
            "data-row": row,
            "data-col": col,
            "aria-pressed": String(matrixCell?.row === row && matrixCell?.col === col),
          },
        });
        button.style.setProperty("--w", weight.toFixed(3));
        if (weight > 0.55) button.classList.add("heavy");
        if (self) button.classList.add("self");
        if (count === 0) button.disabled = true;
        return el("td", {}, [button]);
      }),
    ]),
  );
  host.replaceChildren(el("table", {}, [el("thead", {}, [head]), el("tbody", {}, rows)]));
  renderMatrixDetail(cells, key);
}

/**
 * @param {Map<string, GraphLink[]>} cells
 * @param {(a: string, b: string) => string} key
 */
function renderMatrixDetail(cells, key) {
  const detail = byId("matrix-detail");
  const links = matrixCell ? cells.get(key(matrixCell.row, matrixCell.col)) : undefined;
  if (!matrixCell || !links) {
    detail.replaceChildren();
    detail.hidden = true;
    return;
  }
  const title = (/** @type {string} */ id) => state.nodes.get(id)?.title ?? id;
  const close = el("button", {
    className: "text-btn",
    text: "Close",
    attrs: { type: "button", "data-close-detail": "" },
  });
  // One line per note linked to, with every note in the row's group that
  // links to it: a hub shows once, not once per note pointing at it.
  /** @type {Map<string, string[]>} */
  const byTarget = new Map();
  for (const link of links) {
    const sources = byTarget.get(link.target);
    if (sources) sources.push(link.source);
    else byTarget.set(link.target, [link.source]);
  }
  const groups = [...byTarget.entries()].sort(
    (a, b) => b[1].length - a[1].length || title(a[0]).localeCompare(title(b[0])),
  );
  detail.hidden = false;
  detail.replaceChildren(
    el("div", { className: "matrix-detail-head" }, [
      el("h3", {
        text: `${matrixCell.row} → ${matrixCell.col}: ${links.length} link${links.length === 1 ? "" : "s"} to ${groups.length} note${groups.length === 1 ? "" : "s"}`,
      }),
      close,
    ]),
    el(
      "ul",
      { className: "link-list" },
      groups.map(([target, sources]) => {
        const from = sources
          .sort((a, b) => title(a).localeCompare(title(b)))
          .flatMap((id, i) =>
            i === 0 ? [noteLink(id, title(id))] : [", ", noteLink(id, title(id))],
          );
        return el("li", {}, [
          noteLink(target, title(target)),
          el("span", { className: "from", text: " ← " }),
          ...from,
        ]);
      }),
    ),
  );
}

/* Note panel */

/**
 * A link that opens a note in the panel, optionally at one of its headings.
 * @param {string} path
 * @param {string} label
 * @param {string} [heading]
 */
function noteLink(path, label, heading) {
  return el("a", {
    text: label,
    className: "wikilink",
    attrs: {
      href: `#note=${encodeURIComponent(path)}${heading ? `&heading=${encodeURIComponent(heading)}` : ""}`,
      "data-path": path,
      ...(heading ? { "data-heading": heading } : {}),
    },
  });
}

/**
 * Scroll the note panel to a heading, matched by its text.
 * @param {string} heading
 */
function scrollToHeading(heading) {
  const want = heading.trim().toLowerCase();
  for (const h of byId("note").querySelectorAll(".md h2, .md h3, .md h4, .md h5, .md h6")) {
    if ((h.textContent ?? "").trim().toLowerCase() === want) {
      h.scrollIntoView({ block: "start" });
      return;
    }
  }
  // The note's leading H1 is shown as the panel title.
  const title = byId("note").querySelector(".note-head h1");
  if ((title?.textContent ?? "").trim().toLowerCase() === want) byId("note").scrollTop = 0;
}

/**
 * @param {Inline[]} tokens
 * @param {(target: string) => string | undefined} resolve
 * @returns {DocumentFragment}
 */
function renderInline(tokens, resolve) {
  const frag = document.createDocumentFragment();
  for (const token of tokens) {
    switch (token.kind) {
      case "text":
        frag.append(document.createTextNode(token.text));
        break;
      case "code":
        frag.append(el("code", { text: token.text }));
        break;
      case "strong":
      case "em":
      case "del": {
        const node = el(token.kind === "strong" ? "strong" : token.kind === "em" ? "em" : "del");
        node.append(renderInline(token.children, resolve));
        frag.append(node);
        break;
      }
      case "wikilink": {
        // An empty target ([[#Heading]]) is a link within this note.
        const path = resolve(token.target);
        if (path) frag.append(noteLink(path, token.label, token.heading));
        else
          frag.append(
            el("span", {
              className: "wikilink broken",
              text: token.label,
              title: `No note named “${token.target}”`,
            }),
          );
        break;
      }
      case "link": {
        const link = el("a", {
          attrs: { href: token.href, rel: "noopener noreferrer", target: "_blank" },
        });
        link.append(renderInline(token.children, resolve));
        frag.append(link);
        break;
      }
      case "tag":
        frag.append(
          el("button", {
            className: "tag",
            text: `#${token.tag}`,
            title: `Find notes tagged #${token.tag}`,
            attrs: { type: "button", "data-tag": token.tag },
          }),
        );
        break;
    }
  }
  return frag;
}

/**
 * @param {Block[]} blocks
 * @param {(target: string) => string | undefined} resolve
 * @param {number} [shift] levels to add to each heading, so none outranks the title
 * @returns {DocumentFragment}
 */
function renderBlocks(blocks, resolve, shift = 1) {
  const frag = document.createDocumentFragment();
  for (const block of blocks) {
    switch (block.kind) {
      case "heading": {
        const level = Math.min(Math.max(block.depth + shift, 2), 6);
        const tag = /** @type {"h2" | "h3" | "h4" | "h5" | "h6"} */ (`h${level}`);
        const h = el(tag);
        h.append(renderInline(block.inline, resolve));
        frag.append(h);
        break;
      }
      case "paragraph": {
        const p = el("p");
        p.append(renderInline(block.inline, resolve));
        frag.append(p);
        break;
      }
      case "list": {
        const list = el(block.ordered ? "ol" : "ul");
        for (const item of block.items) {
          const li = el("li");
          const text = el("span", { className: "text" });
          text.append(renderInline(item.inline, resolve));
          if (item.task) {
            li.className = `task task-${item.task}`;
            const box = item.task === "done" ? "☑" : item.task === "cancelled" ? "⊟" : "☐";
            li.append(
              el("span", { className: "box", text: box, attrs: { "aria-hidden": "true" } }),
            );
          }
          li.append(text);
          li.append(renderBlocks(item.children, resolve, shift));
          list.append(li);
        }
        frag.append(list);
        break;
      }
      case "code":
        frag.append(el("pre", {}, [el("code", { text: block.text })]));
        break;
      case "quote": {
        const quote = el("blockquote");
        quote.append(renderBlocks(block.blocks, resolve, shift));
        frag.append(quote);
        break;
      }
      case "rule":
        frag.append(el("hr"));
        break;
      case "table": {
        const cell = (/** @type {"th" | "td"} */ tag, /** @type {Inline[]} */ inline) => {
          const c = el(tag);
          c.append(renderInline(inline, resolve));
          return c;
        };
        frag.append(
          el("div", { className: "table-wrap" }, [
            el("table", {}, [
              el("thead", {}, [
                el(
                  "tr",
                  {},
                  block.header.map((h) => cell("th", h)),
                ),
              ]),
              el(
                "tbody",
                {},
                block.rows.map((row) =>
                  el(
                    "tr",
                    {},
                    row.map((c) => cell("td", c)),
                  ),
                ),
              ),
            ]),
          ]),
        );
        break;
      }
    }
  }
  return frag;
}

/** @param {NoteView} note */
function renderNote(note) {
  const host = byId("note");
  /** @type {Map<string, string>} */
  const targets = new Map();
  /** @type {Map<string, string>} */
  const folded = new Map();
  for (const link of note.links) {
    if (!link.path) continue;
    targets.set(link.target, link.path);
    folded.set(link.target.toLowerCase(), link.path);
  }
  const resolve = (/** @type {string} */ target) =>
    target.trim() === ""
      ? note.path
      : (targets.get(target) ??
        folded.get(target.toLowerCase()) ??
        folded.get(target.trim().toLowerCase()));

  const chips = [
    el("span", { className: "chip", text: note.type }),
    note.status && el("span", { className: `chip status-${note.status}`, text: note.status }),
    note.area && el("span", { className: "chip", text: note.area }),
    note.archived && el("span", { className: "chip archived", text: "archived" }),
    ...note.tags.map((tag) =>
      el("button", {
        className: "chip tag",
        text: `#${tag}`,
        title: `Find notes tagged #${tag}`,
        attrs: { type: "button", "data-tag": tag },
      }),
    ),
  ];

  const blocks = parseMarkdown(note.body);
  const first = blocks[0];
  // The panel already shows the title; skip a leading H1 only when it repeats it.
  if (
    first?.kind === "heading" &&
    first.depth === 1 &&
    plainText(first.inline).trim().toLowerCase() === note.title.trim().toLowerCase()
  ) {
    blocks.shift();
  }

  // A phone shows the graph on another tab; on a wide screen it is beside the note.
  const focusButton = el("button", {
    className: "text-btn show-in-graph",
    text: "Show in graph",
    attrs: { type: "button" },
  });
  focusButton.addEventListener("click", () => {
    setView("graph");
    showPane("center");
    if (!graphView.focus(note.path)) showError("This note is hidden by the graph's filters.");
  });
  const linked = (state.adjacency.get(note.path)?.size ?? 0) > 0;
  const localButton = el("button", {
    className: "text-btn",
    text: "Graph of its links",
    title: linked ? "Show only this note and the notes it links with" : "No links either way",
    attrs: { type: "button" },
  });
  localButton.disabled = !linked;
  localButton.addEventListener("click", () => {
    state.scope = 1;
    /** @type {HTMLSelectElement} */ (byId("scope")).value = "1";
    markFilters();
    setView("graph");
    showPane("center");
    renderGraph({ fit: true });
  });

  const close = el("button", {
    className: "note-close",
    text: "×",
    title: "Close the note",
    attrs: { type: "button", "aria-label": "Close the note" },
  });
  close.addEventListener("click", closeNote);

  // Headings sit under the title: shift them down a level only if the body
  // has its own top-level heading.
  const hasH1 = blocks.some((b) => b.kind === "heading" && b.depth === 1);

  const broken = note.links.filter((l) => !l.path);
  const resolved = note.links.filter((l) => l.path);
  const backlinksTitle = el("h2", {
    className: "section-title",
    text: `Backlinks (${note.backlinks.length})`,
  });
  const linksTitle = el("h2", {
    className: "section-title",
    text: `Links (${resolved.length}${broken.length ? `, ${broken.length} broken` : ""})`,
  });
  const historyTitle = el("h2", { className: "section-title", text: "History" });
  const historyBody = el("div", { className: "history" }, [
    el("p", { className: "empty", text: "Loading its commits…" }),
  ]);
  /**
   * @param {string} label
   * @param {HTMLElement} target
   */
  const jump = (label, target) => {
    const button = el("button", { text: label, attrs: { type: "button" } });
    button.addEventListener("click", () => target.scrollIntoView({ block: "start" }));
    return button;
  };
  const historyJump = jump("history", historyTitle);
  host.replaceChildren(
    el("div", { className: "note-head" }, [el("h1", { text: note.title }), close]),
    el("div", { className: "path", text: note.path }),
    el("div", { className: "note-jumps" }, [
      jump(
        `${note.backlinks.length} backlink${note.backlinks.length === 1 ? "" : "s"}`,
        backlinksTitle,
      ),
      " · ",
      jump(`${resolved.length} link${resolved.length === 1 ? "" : "s"}`, linksTitle),
      " · ",
      historyJump,
    ]),
    el("div", { className: "chips" }, chips),
    el("div", { className: "note-actions" }, [focusButton, localButton]),
    note.properties.length > 0
      ? el(
          "table",
          { className: "props" },
          note.properties.map(({ key, value }) =>
            el("tr", {}, [el("th", { text: key }), el("td", { text: value })]),
          ),
        )
      : "",
    (() => {
      const md = el("div", { className: "md" });
      md.append(renderBlocks(blocks, resolve, hasH1 ? 1 : 0));
      return md;
    })(),
    backlinksTitle,
    note.backlinks.length > 0
      ? el(
          "ul",
          { className: "link-list" },
          note.backlinks.map((b) =>
            el("li", {}, [
              noteLink(b.path, b.title),
              el("span", { className: "where", text: folderOf(b.path) }),
            ]),
          ),
        )
      : el("p", { className: "empty", text: "No other note links here." }),
    linksTitle,
    note.links.length > 0
      ? el(
          "ul",
          { className: "link-list" },
          [...resolved, ...broken].map((l) =>
            el("li", {}, [
              l.path
                ? noteLink(l.path, l.title ?? l.target)
                : el("span", { className: "broken", text: `${l.target} (no such note)` }),
            ]),
          ),
        )
      : el("p", { className: "empty", text: "This note links to nothing." }),
    historyTitle,
    historyBody,
    el("p", {
      className: "modified",
      text: `Modified ${new Date(note.modified).toLocaleString()}`,
    }),
  );
  host.scrollTop = 0;
  void loadHistory(note.path, historyTitle, historyBody, historyJump);
}

/** What a commit did to the note, in words. */
const CHANGE_WORDS = /** @type {Record<string, string>} */ ({
  A: "created",
  M: "edited",
  R: "moved",
  C: "copied",
  D: "deleted",
  T: "changed type",
});

/** big-brain's own commit messages ("big-brain: append notes/X.md"), in words. */
const OPERATION_WORDS = /** @type {Record<string, string>} */ ({
  append: "appended",
  edit: "edited",
  rewrite: "rewrote",
  "update frontmatter": "updated properties",
  "complete task in": "completed a task",
  "update task in": "updated a task",
  create: "created",
  archive: "archived",
  revert: "reverted",
});

/**
 * Fill the note panel's History section: the note's commits, newest first,
 * each opening to what it changed. Read-only: there is nothing to revert here.
 * @param {string} path
 * @param {HTMLElement} title
 * @param {HTMLElement} host
 * @param {HTMLButtonElement} jumpButton
 */
async function loadHistory(path, title, host, jumpButton) {
  const request = state.noteRequest;
  /** @type {HistoryView} */
  let history;
  try {
    history = await api(`api/history?path=${encodeURIComponent(path)}`);
  } catch (error) {
    if (request !== state.noteRequest) return;
    if (error instanceof SignInError) showError(error);
    host.replaceChildren(
      el("p", { className: "empty", text: error instanceof Error ? error.message : String(error) }),
    );
    return;
  }
  // Another note is open by now.
  if (request !== state.noteRequest) return;
  if (!history.git) {
    host.replaceChildren(
      el("p", { className: "empty", text: "The vault isn't in git, so there is no history." }),
    );
    return;
  }
  const count = `${history.versions.length}${history.versions.length >= history.limit ? "+" : ""}`;
  title.textContent = `History (${count})`;
  jumpButton.textContent = `history (${count})`;
  host.replaceChildren(
    ...present(
      history.uncommitted &&
        el("p", {
          className: "history-note",
          text: "Changed since its last commit: the newest edit isn't listed yet.",
        }),
      history.versions.length > 0
        ? el(
            "ol",
            // list-style: none drops the list from VoiceOver unless the role says so.
            { className: "history-list", attrs: { role: "list" } },
            history.versions.map((v) => historyRow(path, v)),
          )
        : el("p", { className: "empty", text: "No commits yet." }),
      history.versions.length >= history.limit &&
        el("p", { className: "empty" }, [
          `The ${history.limit} most recent. `,
          el("code", { text: "big-brain history" }),
          " lists older ones.",
        ]),
    ),
  );
}

/**
 * What a commit did, in words, and its message when that says more:
 * big-brain's own messages ("big-brain: append notes/X.md") only repeat the
 * note's path, so they become the action ("appended").
 * @param {NoteVersion} v
 */
function describeCommit(v) {
  let action = CHANGE_WORDS[v.change.charAt(0)] ?? v.change;
  let message = v.message;
  if (v.change === "R" && v.previousPath) {
    const same = folderOf(v.previousPath) === folderOf(v.path);
    action = same
      ? `renamed from ${v.previousPath.slice(v.previousPath.lastIndexOf("/") + 1).replace(/\.md$/i, "")}`
      : `moved from ${folderOf(v.previousPath) || "the top folder"}`;
  }
  const own = /^big-brain: (.+)$/.exec(v.message)?.[1];
  for (const path of own ? [v.path, v.previousPath] : []) {
    const at = path ? (own?.indexOf(` ${path}`) ?? -1) : -1;
    if (!path || !own || at <= 0) continue;
    const operation = own.slice(0, at);
    // What follows the path: " to abc1234" for a revert.
    const rest = own.slice(at + 1 + path.length);
    const words = OPERATION_WORDS[operation] ?? operation;
    action =
      operation === "archive" || v.change !== "R" ? `${words}${rest}` : `${words}, ${action}`;
    message = "";
    break;
  }
  return { action, message };
}

let historyRows = 0;

/**
 * One commit in a note's history, opening to its diff.
 * @param {string} path
 * @param {NoteVersion} v
 */
function historyRow(path, v) {
  // Writes made through an assistant are committed as the assistant, on the
  // owner's behalf: show who made the change.
  const who = v.committer && v.committer !== v.author ? v.committer : v.author;
  const when = new Date(v.date);
  const { action, message } = describeCommit(v);
  const diffId = `history-diff-${++historyRows}`;
  const summary = el(
    "summary",
    {
      className: "history-row",
      title: `${v.commit}\n${who === v.author ? v.author : `${who} for ${v.author}`}\n${when.toLocaleString()}`,
      attrs: { "aria-controls": diffId },
    },
    // The spaces keep the parts apart when read aloud; the grid ignores them.
    [
      el("span", { className: "history-when", text: shortDate(when) }),
      " ",
      el("span", { className: "history-who", text: who }),
      " ",
      el("span", { className: `history-change change-${v.change.charAt(0)}`, text: action }),
      message && " ",
      message && el("span", { className: "history-msg", text: message }),
    ],
  );
  const diff = el("div", { className: "history-diff", attrs: { id: diffId } });
  // The hash and exact time, readable and copyable on touch and keyboard
  // too (for big-brain revert), not only in the tooltip.
  const meta = el("p", { className: "history-meta" }, [
    el("code", { text: v.commit.slice(0, 7) }),
    ` · ${when.toLocaleString()} · ${who === v.author ? who : `${who} for ${v.author}`}`,
  ]);
  const item = el("details", { className: "history-item" }, [summary, diff]);
  let loaded = false;
  item.addEventListener("toggle", async () => {
    if (!item.open || loaded) return;
    loaded = true;
    diff.replaceChildren(meta, el("p", { className: "empty", text: "Loading the change…" }));
    try {
      /** @type {DiffView} */
      const d = await api(
        `api/diff?path=${encodeURIComponent(path)}&commit=${encodeURIComponent(v.commit)}`,
      );
      const hide = el("button", {
        className: "history-hide",
        text: "Hide this change",
        attrs: { type: "button" },
      });
      hide.addEventListener("click", () => {
        item.open = false;
        summary.scrollIntoView({ block: "nearest" });
        summary.focus();
      });
      const { body, actions } = renderDiff(d);
      diff.replaceChildren(
        meta,
        body,
        el("div", { className: "diff-actions" }, [...actions, hide]),
      );
    } catch (error) {
      loaded = false;
      if (error instanceof SignInError) showError(error);
      diff.replaceChildren(
        meta,
        el("p", {
          className: "empty",
          text: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  });
  return el("li", {}, [item]);
}

/**
 * A diff as lines marked added, removed or unchanged, from its first hunk on
 * (the file headers repeat what the row already says). A removed line
 * followed by its replacement marks the words that changed: notes are prose,
 * and a paragraph is one long line.
 * @param {DiffView} d
 * @returns {{ body: HTMLElement, actions: HTMLElement[] }}
 */
function renderDiff(d) {
  const lines = d.diff.replace(/\n$/, "").split("\n");
  const start = lines.findIndex((l) => l.startsWith("@@"));
  const body = start === -1 ? [] : lines.slice(start);
  if (body.length === 0) {
    return {
      body: el("p", { className: "empty", text: "No text changes (a move, or a binary file)." }),
      actions: [],
    };
  }
  /** @type {Node[]} */
  const out = [];
  let longContext = false;
  for (let i = 0; i < body.length; i++) {
    const line = body[i] ?? "";
    if (line.startsWith("@@")) {
      const at = /\+(\d+)/.exec(line)?.[1];
      out.push(el("span", { className: "diff-hunk", text: at ? `line ${at}` : "⋯" }));
      continue;
    }
    if (line.startsWith("-")) {
      // A run of removed lines, then the run of lines that replaced them.
      let end = i;
      while (body[end]?.startsWith("-")) end++;
      let addEnd = end;
      while (body[addEnd]?.startsWith("+")) addEnd++;
      const removed = body.slice(i, end).map((r) => r.slice(1));
      const added = body.slice(end, addEnd).map((a) => a.slice(1));
      /** @type {(ReturnType<typeof wordDiff> | undefined)[]} */
      const before = [];
      /** @type {(ReturnType<typeof wordDiff> | undefined)[]} */
      const after = [];
      // Pair a removed line with a later added line only when they share
      // most of their words: a new bullet above an edited paragraph is not
      // that paragraph's replacement.
      let next = 0;
      removed.forEach((r, k) => {
        for (let c = next; c < Math.min(added.length, next + 5); c++) {
          const words = wordDiff(r, added[c] ?? "");
          if (words.similarity >= 0.5) {
            before[k] = words;
            after[c] = words;
            next = c + 1;
            break;
          }
        }
      });
      removed.forEach((r, k) => {
        out.push(diffLine("del", "-", before[k]?.before ?? [r]));
      });
      added.forEach((a, k) => {
        out.push(diffLine("add", "+", after[k]?.after ?? [a]));
      });
      i = addEnd - 1;
      continue;
    }
    const kind = line.startsWith("+") ? "add" : line.startsWith("\\") ? "meta" : "ctx";
    // Two wrapped lines hold about 80 characters on a phone.
    if (kind === "ctx" && line.length > 80) longContext = true;
    out.push(el("span", { className: `diff-${kind}`, text: line }));
  }
  const pre = el("pre", { className: "diff" }, out);
  /** @type {HTMLElement[]} */
  const actions = [];
  if (longContext) {
    // Unchanged lines show their start; the reader can ask for all of them.
    const more = el("button", {
      className: "diff-more",
      text: "Show unchanged lines in full",
      attrs: { type: "button" },
    });
    more.addEventListener("click", () => {
      pre.classList.add("diff-full");
      more.remove();
    });
    actions.push(more);
  }
  if (!d.truncated) return { body: pre, actions };
  return {
    body: el("div", {}, [
      pre,
      el("p", { className: "empty", text: "Cut short: the change is too long to show in full." }),
    ]),
    actions,
  };
}

/**
 * One added or removed line, its changed words marked.
 * @param {"add" | "del"} kind
 * @param {string} sign
 * @param {(string | { changed: string })[]} parts
 */
function diffLine(kind, sign, parts) {
  return el("span", { className: `diff-${kind}` }, [
    sign,
    ...parts.map((part) =>
      typeof part === "string" ? part : el(kind === "add" ? "ins" : "del", { text: part.changed }),
    ),
  ]);
}

/**
 * The words that differ between a line and its replacement, by the longest
 * common run of words. Long lines fall back to the common start and end.
 * @param {string} a
 * @param {string} b
 * @returns {{ before: (string | { changed: string })[], after: (string | { changed: string })[],
 *   similarity: number }}
 */
function wordDiff(a, b) {
  const x = a.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
  const y = b.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
  /** @type {boolean[]} */
  const keepX = new Array(x.length).fill(false);
  /** @type {boolean[]} */
  const keepY = new Array(y.length).fill(false);
  if (x.length * y.length <= 250_000) {
    // Longest common subsequence, filled from the end.
    const width = y.length + 1;
    const table = new Uint16Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        table[i * width + j] =
          x[i] === y[j]
            ? (table[(i + 1) * width + j + 1] ?? 0) + 1
            : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
      }
    }
    for (let i = 0, j = 0; i < x.length && j < y.length; ) {
      if (x[i] === y[j]) {
        keepX[i++] = true;
        keepY[j++] = true;
      } else if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) i++;
      else j++;
    }
  } else {
    let head = 0;
    while (head < x.length && head < y.length && x[head] === y[head]) {
      keepX[head] = keepY[head] = true;
      head++;
    }
    for (
      let i = x.length - 1, j = y.length - 1;
      i >= head && j >= head && x[i] === y[j];
      i--, j--
    ) {
      keepX[i] = keepY[j] = true;
    }
  }
  /**
   * @param {string[]} words
   * @param {boolean[]} keep
   */
  const runs = (words, keep) => {
    /** @type {(string | { changed: string })[]} */
    const parts = [];
    words.forEach((word, i) => {
      const last = parts[parts.length - 1];
      // A space between two changed words is part of the change.
      const between = i > 0 && i < words.length - 1 && !keep[i - 1] && !keep[i + 1];
      const changed = !keep[i] || (between && /^\s+$/.test(word));
      if (changed) {
        if (last && typeof last !== "string") last.changed += word;
        else parts.push({ changed: word });
      } else if (typeof last === "string") parts[parts.length - 1] = last + word;
      else parts.push(word);
    });
    return parts;
  };
  // The share of characters the two lines have in common.
  const common = x.reduce((n, word, i) => n + (keepX[i] ? word.length : 0), 0);
  const similarity = common / Math.max(1, a.length, b.length);
  return { before: runs(x, keepX), after: runs(y, keepY), similarity };
}

/**
 * A date the way a list shows it: the time today, the day this year, else the full date.
 * @param {Date} when
 */
function shortDate(when) {
  const now = new Date();
  if (when.toDateString() === now.toDateString()) {
    return when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  return when.toLocaleDateString(
    undefined,
    when.getFullYear() === now.getFullYear()
      ? { month: "short", day: "numeric" }
      : { year: "2-digit", month: "numeric", day: "numeric" },
  );
}

/** What the note panel shows before a note is open: the vault at a glance. */
function renderOverview() {
  const graph = state.graph;
  if (!graph) return;
  const live = graph.nodes.filter((n) => !n.archived);
  const hubs = live
    .map((n) => ({ node: n, links: state.adjacency.get(n.id)?.size ?? 0 }))
    .filter((h) => h.links > 0)
    .sort((a, b) => b.links - a.links || a.node.title.localeCompare(b.node.title))
    .slice(0, 8);
  const liveIds = new Set(live.map((n) => n.id));
  const liveLinks = graph.links.filter((l) => liveIds.has(l.source) && liveIds.has(l.target));
  const tips = [
    "Scroll or pinch to zoom; drag the background to pan, or a dot to move it. Tap the background to let go of a note.",
    "Click a dot or a name in the folder list to read the note here. Its links are solid lines; notes that link to it are dashed.",
    "Press / to search: the graph and folders narrow to matching titles, and full-text matches list under the box. #tag finds a tag.",
    "Select a group in the legend to highlight it.",
    "Matrix counts the links between folders.",
  ];
  const healthBody = el("div", { className: "health" }, [
    el("p", { className: "empty", text: "Running the vault checks…" }),
  ]);
  void loadHealth(healthBody);
  byId("note").replaceChildren(
    el("h1", { text: graph.name || "Big Brain" }),
    el("p", {
      className: "path",
      text: `${live.length} notes · ${liveLinks.length} links · ${graph.nodes.length - live.length} archived`,
    }),
    el("h2", { className: "section-title", text: "Most linked" }),
    hubs.length > 0
      ? el(
          "ul",
          { className: "link-list" },
          hubs.map((h) =>
            el("li", {}, [
              noteLink(h.node.id, h.node.title),
              el("span", { className: "where", text: `${h.links} links` }),
            ]),
          ),
        )
      : el("p", { className: "empty", text: "No links yet." }),
    el("h2", { className: "section-title", text: "Health" }),
    healthBody,
    el("h2", { className: "section-title", text: "Tips" }),
    el(
      "ul",
      { className: "tips" },
      tips.map((tip) => el("li", { text: tip })),
    ),
  );
}

const SEVERITY_ORDER = /** @type {Record<string, number>} */ ({ error: 0, warning: 1, info: 2 });

/** Doctor's rules, in words (the rule's id stays in the tooltip). */
const RULE_NAMES = /** @type {Record<string, string>} */ ({
  "ambiguous-link": "Links that could mean several notes",
  "bad-frontmatter": "Properties that can't be read",
  "bloated-note": "Very long notes",
  "broken-link": "Links to missing notes",
  "duplicate-heading": "Repeated headings",
  "duplicate-name": "Names shared by several notes",
  "inbox-pileup": "Inbox piling up",
  "orphan-note": "Notes nothing links to",
  "overdue-task": "Overdue tasks",
  "possible-duplicate": "Possible duplicate notes",
  "semantic-search-off": "Semantic search",
  "shared-repo": "Repositories claimed by several notes",
  "stale-project": "Projects gone quiet",
  "stale-summary": "Summaries behind their Log",
  "uncommitted-changes": "Changes not committed",
});

/**
 * A finding's message, shorter where the group already says it.
 * @param {Finding} f
 */
function findingText(f) {
  if (f.rule === "overdue-task")
    return f.message.replace(/^Overdue task \(due ([^)]+)\): /, "due $1: ");
  return f.message;
}

/**
 * Text with every vault path in it made a link to its note.
 * @param {string} text
 * @returns {(Node | string)[]}
 */
function linkPaths(text) {
  if (!text.includes(".md")) return [text];
  /** @type {(Node | string)[]} */
  const parts = [];
  let from = 0;
  // Each ".md" ends a path if some note's path ends there; the longest wins.
  for (let end = text.indexOf(".md", from); end !== -1; end = text.indexOf(".md", end + 3)) {
    const stop = end + 3;
    let start = -1;
    for (let i = Math.max(from, stop - 400); i < stop; i++) {
      // Not the tail of a longer path: "old-notes/Plan.md" is not notes/Plan.md.
      const boundary = i === 0 || /[\s(,:;"'[]/.test(text.charAt(i - 1));
      if (boundary && state.nodes.has(text.slice(i, stop))) {
        start = i;
        break;
      }
    }
    if (start === -1) continue;
    const path = text.slice(start, stop);
    if (start > from) parts.push(text.slice(from, start));
    parts.push(noteLink(path, path));
    from = stop;
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

/**
 * Fill the overview's Health section with the vault checks (`big-brain
 * doctor`): problems first, each rule a group of its notes; suggestions
 * (info) folded away below them.
 * @param {HTMLElement} host
 */
async function loadHealth(host) {
  /** @type {HealthView} */
  let health;
  try {
    state.health ??= api("api/health");
    health = await state.health;
  } catch (error) {
    state.health = null;
    if (!host.isConnected) return;
    if (error instanceof SignInError) showError(error);
    host.replaceChildren(
      el("p", { className: "empty", text: error instanceof Error ? error.message : String(error) }),
    );
    return;
  }
  // The overview was replaced (a note opened) while the checks ran.
  if (!host.isConnected) return;
  if (health.total === 0) {
    host.replaceChildren(el("p", { className: "empty", text: "Every check passes." }));
    return;
  }
  /** @type {Map<string, Finding[]>} */
  const byRule = new Map();
  for (const f of health.findings) {
    const list = byRule.get(f.rule) ?? [];
    list.push(f);
    byRule.set(f.rule, list);
  }
  /** @param {number} n @param {string} severity */
  const counted = (n, severity) =>
    `${n} ${severity === "info" ? "suggestion" : severity}${n === 1 ? "" : "s"}`;
  const summary = /** @type {const} */ (["error", "warning", "info"])
    .filter((sev) => health.counts[sev] > 0)
    .map((sev) => counted(health.counts[sev], sev))
    .join(" · ");
  const groups = [...byRule.entries()].sort(
    ([, a], [, b]) =>
      (SEVERITY_ORDER[a[0]?.severity ?? "info"] ?? 2) -
        (SEVERITY_ORDER[b[0]?.severity ?? "info"] ?? 2) || b.length - a.length,
  );
  /**
   * A group that remembers whether the reader opened or closed it.
   * @param {string} key
   * @param {boolean} openByDefault
   * @param {string} className
   * @param {(Node | string)[]} head
   * @param {Node[]} body
   */
  const group = (key, openByDefault, className, head, body) => {
    const details = el("details", { className }, [el("summary", {}, head), ...body]);
    details.open = state.healthOpen.get(key) ?? openByDefault;
    details.addEventListener("toggle", () => state.healthOpen.set(key, details.open));
    return details;
  };
  const ruleGroup = (/** @type {[string, Finding[]]} */ [rule, findings]) => {
    const severity = findings[0]?.severity ?? "info";
    // One entry per note: a note with three overdue tasks is listed once.
    /** @type {Map<string, Finding[]>} */
    const byPath = new Map();
    // A finding with no note (a name two notes share) stands alone.
    findings.forEach((f, i) => {
      const key = f.path ?? `\u0000${i}`;
      byPath.set(key, [...(byPath.get(key) ?? []), f]);
    });
    const items = [...byPath.values()].map((list) => {
      const path = list[0]?.path ?? "";
      const node = path ? state.nodes.get(path) : undefined;
      // stale-summary names the section it means: jump straight to it.
      const heading =
        rule === "stale-summary"
          ? /^(.+?) last changed /.exec(list[0]?.message ?? "")?.[1]
          : undefined;
      const messages = list.map((f) =>
        el("span", { className: "health-message" }, linkPaths(findingText(f))),
      );
      return el("li", {}, [
        node
          ? noteLink(path, node.title, heading)
          : path && el("span", { className: "where", text: path }),
        ...messages,
      ]);
    });
    return group(
      rule,
      severity !== "info",
      `health-rule sev-${severity}`,
      [
        el("span", { className: "health-rule-name", text: RULE_NAMES[rule] ?? rule, title: rule }),
        " ",
        el("span", { className: "where", text: counted(findings.length, severity) }),
      ],
      [el("ul", { className: "link-list" }, items)],
    );
  };
  const problems = groups.filter(([, f]) => f[0]?.severity !== "info");
  const suggestions = groups.filter(([, f]) => f[0]?.severity === "info");
  host.replaceChildren(
    ...present(
      el("p", { className: "health-summary", text: summary }),
      ...problems.map(ruleGroup),
      suggestions.length > 0 &&
        group(
          "(suggestions)",
          problems.length === 0,
          "health-suggestions",
          [
            el("span", { className: "health-rule-name", text: "Suggestions" }),
            " ",
            el("span", { className: "where", text: counted(health.counts.info, "info") }),
          ],
          suggestions.map(ruleGroup),
        ),
      health.total > health.findings.length &&
        el("p", { className: "empty" }, [
          `Showing ${health.findings.length} of ${health.total}. `,
          el("code", { text: "big-brain doctor" }),
          " lists them all.",
        ]),
    ),
  );
}

/** @param {string} path */
function folderOf(path) {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

/**
 * Open a note: panel, tree, graph highlight and the address bar.
 * @param {string} path
 * @param {{ focus?: boolean, push?: boolean, heading?: string, scroll?: number }} [options]
 */
async function selectNote(path, options = {}) {
  const changed = state.selected !== path;
  if (!changed && options.heading && !byId("note").hasAttribute("aria-busy")) {
    // Already open: just go to the heading.
    if (options.push !== false) pushNoteHash(path, options.heading);
    scrollToHeading(options.heading);
    return;
  }
  const rebuild = viewsDiffer(state.selected, path);
  state.selected = path;
  updateScopeControl();
  updateNoteTab();
  renderScopePill();
  if (options.push !== false) pushNoteHash(path, options.heading);
  const treeHadFocus = byId("tree").contains(document.activeElement);
  const openFolders = state.expanded.size;
  expandTo(path);
  if (rebuild) renderGraph({ fit: state.scope > 0 });
  // Rebuild the tree only when it changes; otherwise just move the mark, so
  // a keyboard user's focus stays where it was.
  if (state.expanded.size !== openFolders || rebuild) {
    savePrefs();
    renderTree();
  }
  markTreeSelection(treeHadFocus);
  if (options.focus !== false) graphView.focus(path);
  graphView.schedule();
  if (window.matchMedia("(max-width: 820px)").matches) {
    const pane = byId("layout").dataset.pane ?? "center";
    if (pane !== "note") state.tabBeforeNote = { pane, view: state.view };
    showPane("note");
  } else if (state.hideNote) setPanels({ hideNote: false });

  const request = ++state.noteRequest;
  byId("note").setAttribute("aria-busy", "true");
  try {
    /** @type {NoteView} */
    const note = await api(`api/note?path=${encodeURIComponent(path)}`);
    if (request === state.noteRequest) {
      renderNote(note);
      if (options.heading) scrollToHeading(options.heading);
      else if (options.scroll !== undefined) byId("note").scrollTop = options.scroll;
    }
  } catch (error) {
    if (request === state.noteRequest) {
      byId("note").replaceChildren(
        el("p", {
          className: "empty",
          text: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  } finally {
    if (request === state.noteRequest) byId("note").removeAttribute("aria-busy");
  }
}

/**
 * Put a note (and heading) in the address bar as a new history entry, after
 * saving how far the current note was scrolled, so Back returns there.
 * @param {string} path
 * @param {string} [heading]
 */
function pushNoteHash(path, heading) {
  const hash = `#note=${encodeURIComponent(path)}${heading ? `&heading=${encodeURIComponent(heading)}` : ""}`;
  if (location.hash === hash) return;
  history.replaceState({ scroll: byId("note").scrollTop }, "");
  history.pushState(null, "", hash);
}

/** The phone's fourth tab says what it shows. */
function updateNoteTab() {
  const tab = document.querySelector('.pane-tabs [data-pane="note"]');
  if (tab) tab.textContent = state.selected ? "Note" : "Overview";
}

/**
 * Close the open note: back to the vault overview, with nothing selected.
 * A pending note request is dropped so it can't reopen the panel.
 * @returns {boolean} whether the graph and tree need rebuilding (they showed
 *   the note's neighborhood, or the note only because it was open)
 */
function clearSelection() {
  const rebuild = viewsDiffer(state.selected, null);
  state.selected = null;
  state.noteRequest++;
  byId("note").removeAttribute("aria-busy");
  if (location.hash.startsWith("#note=")) {
    history.replaceState(null, "", location.pathname + location.search);
  }
  updateScopeControl();
  updateNoteTab();
  renderScopePill();
  markTreeSelection();
  renderOverview();
  return rebuild;
}

/**
 * Close the note and bring the views in line.
 * @param {boolean} rebuild what clearSelection returned
 */
function afterClose(rebuild) {
  if (rebuild) {
    renderGraph({ fit: true });
    renderTree();
    markTreeSelection();
  } else {
    graphView.schedule();
  }
  // On a phone, closing the note on its own tab goes back to the tab it was
  // opened from; closing it from the graph stays on the graph.
  if (window.matchMedia("(max-width: 820px)").matches && byId("layout").dataset.pane === "note") {
    const { pane, view } = state.tabBeforeNote;
    if (pane === "center" && view !== state.view) setView(view);
    showPane(pane);
  }
}

/** The note panel's close button, a tap on the empty graph, and Back past the first note. */
function closeNote() {
  if (state.selected) afterClose(clearSelection());
}

/**
 * Put the side panels away or bring them back (wide screens).
 * @param {{ hideFolders?: boolean, hideNote?: boolean }} change
 */
function setPanels(change) {
  if (change.hideFolders !== undefined) state.hideFolders = change.hideFolders;
  if (change.hideNote !== undefined) state.hideNote = change.hideNote;
  const layout = byId("layout");
  layout.dataset.hideFolders = String(state.hideFolders);
  layout.dataset.hideNote = String(state.hideNote);
  byId("toggle-folders").setAttribute("aria-pressed", String(!state.hideFolders));
  byId("toggle-note").setAttribute("aria-pressed", String(!state.hideNote));
  savePrefs();
}

/**
 * Close the open note if the vault no longer has it. A graph snapshot can be
 * older than the note (created after it was taken), so ask the API first,
 * and act only if nothing newer (a reload, another note) has happened since.
 * @param {string} path
 */
async function closeIfGone(path) {
  const graphRequest = state.graphRequest;
  const noteRequest = state.noteRequest;
  try {
    await api(`api/note?path=${encodeURIComponent(path)}`);
  } catch (error) {
    const current =
      state.selected === path &&
      state.graphRequest === graphRequest &&
      state.noteRequest === noteRequest;
    if (error instanceof ApiError && error.status === 404 && current) closeNote();
  }
}

/** "Selected + links" needs a selected note; keep the control honest. */
function updateScopeControl() {
  const scope = /** @type {HTMLSelectElement} */ (byId("scope"));
  for (const option of scope.options) {
    option.disabled = option.value !== "0" && !state.selected;
  }
  if (!state.selected && state.scope > 0) {
    state.scope = 0;
    scope.value = "0";
  }
  markFilters();
}

/* ------------------------------------------------------------- chrome */

/** @param {string} pane */
function showPane(pane) {
  byId("layout").dataset.pane = pane;
  setFiltersOpen(false);
  markPaneTabs();
  if (pane === "center" && state.view === "graph") graphView.resize();
}

/**
 * Open or close the Filters menu (on a phone it holds Group and Show too).
 * @param {boolean} open
 */
function setFiltersOpen(open) {
  byId("toolbar").dataset.filtersOpen = String(open);
  byId("filters-toggle").setAttribute("aria-expanded", String(open));
  byId("filter-menu").hidden = !open;
}

/** The Filters button counts the filters changed from their defaults. */
function markFilters() {
  const phone = window.matchMedia("(max-width: 820px)").matches;
  const changed = [
    !state.showDaily,
    state.showArchive,
    !state.showOrphans,
    // On a phone Group and Show are in the menu too.
    phone && state.scope > 0,
    phone && state.groupBy !== "folder",
  ].filter(Boolean).length;
  const button = byId("filters-toggle");
  button.textContent = changed > 0 ? `Filters · ${changed}` : "Filters";
  button.classList.toggle("active", changed > 0);
}

/** The phone's tabs: Folders, Graph, Matrix, Overview or Note. */
function markPaneTabs() {
  const pane = byId("layout").dataset.pane;
  for (const button of document.querySelectorAll(".pane-tabs button")) {
    const view = button.getAttribute("data-view");
    const on = button.getAttribute("data-pane") === pane && (!view || view === state.view);
    button.setAttribute("aria-pressed", String(on));
  }
}

/** @param {string} view */
function setView(view) {
  state.view = view;
  for (const tab of document.querySelectorAll(".view-tabs button")) {
    tab.setAttribute("aria-selected", String(tab.getAttribute("data-view") === view));
  }
  byId("graph-view").hidden = view !== "graph";
  byId("matrix-view").hidden = view !== "matrix";
  byId("layout").dataset.view = view;
  setFiltersOpen(false);
  markPaneTabs();
  if (view === "matrix") renderMatrix();
  else graphView.resize();
}

async function loadGraph(options = {}) {
  const request = ++state.graphRequest;
  const reload = /** @type {HTMLButtonElement} */ (byId("reload"));
  reload.classList.add("spinning");
  try {
    /** @type {Graph} */
    const graph = await api("api/graph");
    // A reload started after this one owns the screen now.
    if (request !== state.graphRequest) return;
    state.graph = graph;
    state.loadedAt = Date.now();
    state.nodes = new Map(graph.nodes.map((n) => [n.id, n]));
    state.adjacency = new Map(graph.nodes.map((n) => [n.id, new Set()]));
    for (const link of graph.links) {
      state.adjacency.get(link.source)?.add(link.target);
      state.adjacency.get(link.target)?.add(link.source);
    }
    state.searchKey = new Map(graph.nodes.map((n) => [n.id, searchKeyOf(n)]));
    // Reloading the graph runs the vault checks again too.
    state.health = null;
    // The open note may have been deleted or moved since: check, then close it
    // rather than show a ghost.
    if (state.selected && !state.nodes.has(state.selected)) void closeIfGone(state.selected);
    byId("vault-name").textContent = graph.name || "Big Brain";
    document.title = `${graph.name || "Big Brain"} · graph`;
    assignColors();
    if (!state.expandedSaved && state.expanded.size === 0) {
      // First visit: open the top folders, except the archive, which mirrors
      // them, and the daily notes, which would push everything else down.
      for (const node of graph.nodes) {
        const top = node.folder.split("/")[0];
        if (top && top !== "archive" && !isDaily(node)) state.expanded.add(top);
      }
    }
    renderGraph(options);
    renderTree();
    markTreeSelection();
    // A link to a note opens that note next: skip the overview (and its
    // vault checks) it would replace at once.
    if (!state.selected && !location.hash.startsWith("#note=")) renderOverview();
    hideError();
  } catch (error) {
    if (request !== state.graphRequest) return;
    showError(error);
    if (!state.graph) {
      const retry = el("button", {
        className: "text-btn",
        text: "Try again",
        attrs: { type: "button" },
      });
      retry.addEventListener("click", () => void loadGraph());
      byId("note").replaceChildren(
        el("p", { className: "empty", text: "The vault couldn't be loaded." }),
        retry,
      );
    }
  } finally {
    if (request === state.graphRequest) reload.classList.remove("spinning");
  }
}

/** Open the note (and heading) the address bar names, if any. */
function routeFromHash() {
  const match = /^#note=([^&]+)(?:&heading=(.+))?$/.exec(location.hash);
  if (!match?.[1]) {
    // Back past the first note: close it.
    closeNote();
    return;
  }
  let path;
  let heading;
  try {
    path = decodeURIComponent(match[1]);
    heading = match[2] ? decodeURIComponent(match[2]) : undefined;
  } catch {
    return;
  }
  /** @type {unknown} */
  const saved = history.state;
  const scroll =
    saved && typeof saved === "object" && "scroll" in saved && typeof saved.scroll === "number"
      ? saved.scroll
      : undefined;
  // Coming back to a note restores where the reader was, over its heading.
  if (scroll !== undefined) heading = undefined;
  const loading = byId("note").hasAttribute("aria-busy");
  if (path === state.selected && scroll !== undefined && !loading) {
    byId("note").scrollTop = scroll;
  } else if (path !== state.selected || heading || loading) {
    // A note still loading is asked for again, so this entry's position wins.
    void selectNote(path, { push: false, heading, scroll });
  }
}

/**
 * @param {SearchHit[]} hits
 * @param {string} q the query that found them
 */
function showSearchResults(hits, q) {
  const box = byId("search-results");
  box.dataset.query = q;
  delete box.dataset.dismissed;
  box.replaceChildren(
    ...(hits.length === 0
      ? [el("p", { className: "none", text: "No notes contain that." })]
      : hits.map((hit) =>
          el("button", { attrs: { type: "button", role: "option", "data-path": hit.path } }, [
            el("strong", { text: hit.title }),
            el("span", { className: "result-path", text: hit.path }),
            hit.excerpt && el("span", { className: "result-excerpt", text: hit.excerpt }),
          ]),
        )),
  );
  box.hidden = false;
}

/**
 * Hide the results, and drop a search still on its way so it can't reopen them.
 * @param {boolean} [dismiss] the user closed them (Escape): focusing the box
 *   again doesn't bring them back
 */
function hideResults(dismiss = false) {
  const box = byId("search-results");
  box.hidden = true;
  if (dismiss) box.dataset.dismissed = "true";
  state.searchRequest++;
}

/** Forget the shown results: they were found under filters that changed. */
function dropResults() {
  const box = byId("search-results");
  hideResults();
  delete box.dataset.query;
  box.replaceChildren();
}

/** Apply the box's text as the title filter on the tree, graph and counts. */
function applyQuery() {
  const search = /** @type {HTMLInputElement} */ (byId("search"));
  const query = search.value.trim().toLowerCase();
  if (query !== state.query) state.searchHits = null;
  state.query = query;
  graphView.matches = null;
  renderTree();
  markTreeSelection();
  graphView.schedule();
  renderStats();
}

/** Empty the search box, its results and the filter it applied. */
function clearSearch() {
  const search = /** @type {HTMLInputElement} */ (byId("search"));
  search.value = "";
  byId("search-clear").hidden = true;
  state.query = "";
  state.searchHits = null;
  graphView.matches = null;
  state.searchRequest++;
  byId("search-results").hidden = true;
  renderTree();
  markTreeSelection();
  graphView.schedule();
  renderStats();
}

/**
 * Search the full text and show the hits under the box, unless the box has
 * changed (or a newer search started) by the time the answer arrives.
 * @param {string} q
 */
async function runSearch(q) {
  const request = ++state.searchRequest;
  const results = byId("search-results");
  if (q.length < 2) {
    results.hidden = true;
    return;
  }
  try {
    /** @type {SearchHit[]} */
    const hits = await api(
      `api/search?q=${encodeURIComponent(q)}${state.showArchive ? "&archived=1" : ""}`,
    );
    const current = /** @type {HTMLInputElement} */ (byId("search")).value.trim();
    if (current !== q) return;
    // The notes it found count as matches too, not only those named like it.
    if (q.toLowerCase() === state.query) {
      state.searchHits = new Set(hits.map((h) => h.path));
      graphView.matches = null;
      renderTree();
      markTreeSelection();
      graphView.schedule();
      renderStats();
    }
    if (request === state.searchRequest) showSearchResults(hits, q);
  } catch (error) {
    if (request === state.searchRequest) showError(error);
  }
}

function bindChrome() {
  const search = /** @type {HTMLInputElement} */ (byId("search"));
  const results = byId("search-results");
  let typing = 0;
  // Typing filters the tree and graph by title as you go, and lists full-text
  // hits under the box.
  search.addEventListener("input", () => {
    delete results.dataset.dismissed;
    window.clearTimeout(typing);
    typing = window.setTimeout(() => {
      typing = 0;
      applyQuery();
      void runSearch(search.value.trim());
    }, 150);
    byId("search-clear").hidden = search.value === "";
  });
  byId("search-clear").addEventListener("click", () => {
    window.clearTimeout(typing);
    typing = 0;
    clearSearch();
    search.focus();
  });
  // Results shown for what the box says now (an older query's may still show).
  const resultsCurrent = () => !results.hidden && results.dataset.query === search.value.trim();
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      // The browser would empty a search box on Escape; this decides instead.
      event.preventDefault();
      if (typing) {
        // A keystroke still waiting: apply it as a filter, but don't search.
        window.clearTimeout(typing);
        typing = 0;
        applyQuery();
        hideResults(true);
      } else if (!results.hidden) hideResults(true);
      else {
        clearSearch();
        search.blur();
      }
      return;
    }
    if (event.key === "ArrowDown" && resultsCurrent()) {
      event.preventDefault();
      /** @type {HTMLElement | null} */ (results.querySelector("button"))?.focus();
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    const first = resultsCurrent() ? results.querySelector("button[data-path]") : null;
    const path = first?.getAttribute("data-path");
    if (path) {
      hideResults();
      void selectNote(path);
    } else {
      // Don't wait for the pause in typing: filter and search now.
      window.clearTimeout(typing);
      typing = 0;
      applyQuery();
      void runSearch(search.value.trim());
    }
  });
  results.addEventListener("click", (event) => {
    const target = /** @type {HTMLElement} */ (event.target).closest("button[data-path]");
    const path = target?.getAttribute("data-path");
    if (!path) return;
    // The query and its filter stay, so the next hit is one click away.
    hideResults();
    void selectNote(path);
  });
  search.addEventListener("focus", () => {
    const q = search.value.trim();
    if (q === "" || results.dataset.dismissed === "true") return;
    if (results.dataset.query === q) results.hidden = false;
    // Dropped (the Archive filter changed): search again.
    else if (!results.dataset.query) void runSearch(q);
  });
  results.addEventListener("keydown", (event) => {
    const buttons = /** @type {HTMLElement[]} */ ([...results.querySelectorAll("button")]);
    const i = buttons.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    if (event.key === "ArrowDown") buttons[Math.min(i + 1, buttons.length - 1)]?.focus();
    else if (event.key === "ArrowUp") (i <= 0 ? search : buttons[i - 1])?.focus();
    else if (event.key === "Escape") {
      hideResults(true);
      search.focus();
    } else return;
    event.preventDefault();
  });
  document.addEventListener("click", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    // A tag click starts a search of its own: leave it be.
    if (target.closest(".search, [data-tag]")) return;
    if (typing) {
      // Typing then clicking away: apply the filter, but don't open results.
      window.clearTimeout(typing);
      typing = 0;
      applyQuery();
      hideResults(true);
    } else if (!byId("search-results").hidden) {
      hideResults();
    }
  });
  document.addEventListener("keydown", (event) => {
    const active = document.activeElement;
    const typingInField = active instanceof HTMLInputElement || active instanceof HTMLSelectElement;
    if (event.key === "/" && !typingInField && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      search.focus();
    }
  });

  // Note links anywhere (panel, matrix detail) open in the panel.
  document.addEventListener("click", (event) => {
    const link = /** @type {HTMLElement} */ (event.target).closest("a[data-path]");
    const path = link?.getAttribute("data-path");
    const heading = link?.getAttribute("data-heading") ?? undefined;
    if (
      !path ||
      (event instanceof MouseEvent && (event.metaKey || event.ctrlKey || event.shiftKey))
    )
      return;
    event.preventDefault();
    void selectNote(path, { heading });
  });

  byId("tree").addEventListener("click", (event) => {
    const row = /** @type {HTMLElement} */ (event.target).closest("button");
    if (!row) return;
    if (row.hasAttribute("data-folder")) {
      toggleFolder(row);
      focusRow(row);
      return;
    }
    const path = row.getAttribute("data-path");
    if (path) void selectNote(path);
  });
  // Arrow keys walk the tree, as in a file manager: up and down move,
  // right opens a folder (or steps into it), left closes it (or steps out).
  byId("tree").addEventListener("keydown", (event) => {
    const row = /** @type {HTMLElement} */ (event.target).closest(".row");
    if (!(row instanceof HTMLElement)) return;
    const rows = visibleRows();
    const i = rows.indexOf(row);
    const isFolder = row.hasAttribute("data-folder");
    const open = row.getAttribute("aria-expanded") === "true";
    /** @type {HTMLElement | undefined} */
    let next;
    switch (event.key) {
      case "ArrowDown":
        next = rows[i + 1];
        break;
      case "ArrowUp":
        next = rows[i - 1];
        break;
      case "Home":
        next = rows[0];
        break;
      case "End":
        next = rows[rows.length - 1];
        break;
      case "ArrowRight":
        if (isFolder && !open) toggleFolder(row, true);
        else if (isFolder) next = rows[i + 1];
        break;
      case "ArrowLeft":
        if (isFolder && open) toggleFolder(row, false);
        else {
          const parent = row
            .closest(".children")
            ?.parentElement?.querySelector(":scope > .folder-row");
          next = parent instanceof HTMLElement ? parent : undefined;
        }
        break;
      default:
        return;
    }
    event.preventDefault();
    if (next) focusRow(next);
  });
  byId("collapse-all").addEventListener("click", () => {
    state.expanded.clear();
    savePrefs();
    renderTree();
  });

  for (const tab of document.querySelectorAll(".view-tabs button")) {
    tab.addEventListener("click", () => setView(tab.getAttribute("data-view") ?? "graph"));
  }
  for (const button of document.querySelectorAll(".pane-tabs button")) {
    button.addEventListener("click", () => {
      const view = button.getAttribute("data-view");
      if (view && view !== state.view) setView(view);
      showPane(button.getAttribute("data-pane") ?? "center");
    });
  }
  byId("toggle-folders").addEventListener("click", () =>
    setPanels({ hideFolders: !state.hideFolders }),
  );
  byId("toggle-note").addEventListener("click", () => setPanels({ hideNote: !state.hideNote }));
  const toolbar = byId("toolbar");
  byId("filters-toggle").addEventListener("click", () =>
    setFiltersOpen(toolbar.dataset.filtersOpen !== "true"),
  );
  // The menu closes on a press outside it or Escape.
  document.addEventListener("pointerdown", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    if (
      toolbar.dataset.filtersOpen === "true" &&
      !target.closest("#filter-menu, #filters-toggle, #controls")
    ) {
      setFiltersOpen(false);
    }
  });
  toolbar.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && toolbar.dataset.filtersOpen === "true") {
      setFiltersOpen(false);
      byId("filters-toggle").focus();
    }
  });
  byId("legend").addEventListener("click", (event) => {
    const button = /** @type {HTMLElement} */ (event.target).closest("button");
    if (!button) return;
    if (button.hasAttribute("data-more")) {
      state.legendAll = !state.legendAll;
      renderLegend();
      return;
    }
    const group = button.getAttribute("data-group");
    if (group === null) return;
    // Highlighting dims the other groups in place: the layout doesn't move.
    if (state.highlight.has(group)) state.highlight.delete(group);
    else state.highlight.add(group);
    renderLegend();
    renderStats();
    graphView.schedule();
    /** @type {HTMLElement | null} */ (
      byId("legend").querySelector(`button[data-group="${CSS.escape(group)}"]`)
    )?.focus();
  });
  byId("scope-clear").addEventListener("click", clearScope);
  // The name goes to the vault overview.
  byId("home").addEventListener("click", () => {
    closeNote();
    if (window.matchMedia("(max-width: 820px)").matches) showPane("note");
  });
  // A tag (a chip or one in the text) lists the notes with that tag.
  byId("note").addEventListener("click", (event) => {
    const chip = /** @type {HTMLElement} */ (event.target).closest("button[data-tag]");
    const tag = chip?.getAttribute("data-tag");
    if (!tag) return;
    search.value = `#${tag}`;
    byId("search-clear").hidden = false;
    window.clearTimeout(typing);
    typing = 0;
    applyQuery();
    void runSearch(search.value);
    if (!window.matchMedia("(pointer: coarse)").matches) search.focus();
  });

  const groupBy = /** @type {HTMLSelectElement} */ (byId("group-by"));
  groupBy.value = state.groupBy;
  groupBy.addEventListener("change", () => {
    state.groupBy = /** @type {GroupBy} */ (groupBy.value);
    markFilters();
    matrixCell = null;
    state.highlight.clear();
    assignColors();
    savePrefs();
    renderGraph();
    renderTree();
    markTreeSelection();
  });
  const scope = /** @type {HTMLSelectElement} */ (byId("scope"));
  scope.addEventListener("change", () => {
    state.scope = Number(scope.value);
    markFilters();
    renderGraph({ fit: true });
  });
  /** @type {[string, "showDaily" | "showArchive" | "showOrphans"][]} */
  const toggles = [
    ["show-daily", "showDaily"],
    ["show-archive", "showArchive"],
    ["show-orphans", "showOrphans"],
  ];
  for (const [id, key] of toggles) {
    const box = /** @type {HTMLInputElement} */ (byId(id));
    box.checked = state[key];
    box.addEventListener("change", () => {
      state[key] = box.checked;
      savePrefs();
      markFilters();
      renderGraph();
      // The folder list follows the Daily and Archive filters too.
      renderTree();
      markTreeSelection();
      // Full-text hits (shown or on their way) used the old Archive setting.
      if (key === "showArchive") dropResults();
    });
  }
  byId("fit").addEventListener("click", () => graphView.fit());
  byId("reload").addEventListener("click", () => {
    void loadGraph();
    if (state.selected) void selectNote(state.selected, { push: false, focus: false });
  });
  byId("matrix-detail").addEventListener("click", (event) => {
    if (!(/** @type {HTMLElement} */ (event.target).closest("[data-close-detail]"))) return;
    const { row, col } = matrixCell ?? {};
    matrixCell = null;
    renderMatrix();
    if (row && col) {
      /** @type {HTMLElement | null} */ (
        byId("matrix").querySelector(
          `button[data-row="${CSS.escape(row)}"][data-col="${CSS.escape(col)}"]`,
        )
      )?.focus();
    }
  });
  byId("matrix").addEventListener("click", (event) => {
    const cell = /** @type {HTMLElement} */ (event.target).closest("button[data-row]");
    const row = cell?.getAttribute("data-row");
    const col = cell?.getAttribute("data-col");
    if (!row || !col) return;
    matrixCell = matrixCell?.row === row && matrixCell?.col === col ? null : { row, col };
    const hadFocus = document.activeElement === cell;
    renderMatrix();
    if (hadFocus) {
      /** @type {HTMLElement | null} */ (
        byId("matrix").querySelector(
          `button[data-row="${CSS.escape(row)}"][data-col="${CSS.escape(col)}"]`,
        )
      )?.focus();
    }
  });
  byId("error-close").addEventListener("click", hideError);
  byId("error-reload").addEventListener("click", () => location.reload());

  // The reading position lives in the history entry, so Back and Forward
  // both return to it.
  let saving = 0;
  byId("note").addEventListener("scroll", () => {
    window.clearTimeout(saving);
    saving = window.setTimeout(() => {
      if (state.selected && !byId("note").hasAttribute("aria-busy")) {
        history.replaceState({ scroll: byId("note").scrollTop }, "");
      }
    }, 200);
  });
  window.addEventListener("popstate", routeFromHash);
  window.addEventListener("hashchange", routeFromHash);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - state.loadedAt > STALE_MS)
      void loadGraph();
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    readColors();
    assignColors();
    renderGraph();
    renderTree();
    markTreeSelection();
  });
}

async function main() {
  loadPrefs();
  graphView = new GraphView(/** @type {HTMLCanvasElement} */ (byId("graph")), byId("tooltip"));
  setPanels({});
  bindChrome();
  markFilters();
  updateNoteTab();
  byId("layout").dataset.view = state.view;
  updateScopeControl();
  await loadGraph();
  routeFromHash();
}

void main();
