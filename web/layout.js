// @ts-check
/**
 * A small force-directed layout in the style of d3-force: springs along
 * links, repulsion between nodes, and a weak pull to the centre. Repulsion
 * uses a Barnes-Hut quadtree (distant clusters push as one body), so a tick
 * costs O(n log n) instead of O(n²): about 3,000 notes still lay out in a
 * fraction of a second, with no dependencies.
 */

/**
 * @typedef {{ x: number, y: number, vx: number, vy: number, fx?: number | null, fy?: number | null }} SimNode
 * @typedef {{ source: number, target: number }} SimLink
 */

const ALPHA_MIN = 0.001;
const ALPHA_DECAY = 1 - ALPHA_MIN ** (1 / 300);
const VELOCITY_DECAY = 0.4;
const LINK_DISTANCE = 46;
const CHARGE = -110;
const CHARGE_RANGE = 420;
const GRAVITY = 0.045;
/** Barnes-Hut accuracy: a cell this small relative to its distance acts as one body. */
const THETA2 = 0.81;
/** Coincident nodes stop subdividing here and are treated as one body. */
const MAX_DEPTH = 32;

/**
 * @typedef {{ x: number, y: number, size: number, mass: number, cx: number, cy: number,
 *   body: number, kids: (Cell | null)[] | null }} Cell
 */

/**
 * @param {number} x
 * @param {number} y
 * @param {number} size
 * @returns {Cell}
 */
function cell(x, y, size) {
  return { x, y, size, mass: 0, cx: 0, cy: 0, body: -1, kids: null };
}

/**
 * Add node `i` to a cell, keeping each cell's mass and centre of mass.
 * @param {Cell} c
 * @param {number} i
 * @param {SimNode[]} nodes
 * @param {number} depth
 */
function insert(c, i, nodes, depth) {
  const n = /** @type {SimNode} */ (nodes[i]);
  c.cx = (c.cx * c.mass + n.x) / (c.mass + 1);
  c.cy = (c.cy * c.mass + n.y) / (c.mass + 1);
  c.mass++;
  if (c.mass === 1) {
    c.body = i;
    return;
  }
  if (depth >= MAX_DEPTH) return;
  if (!c.kids) {
    c.kids = [null, null, null, null];
    const previous = c.body;
    c.body = -1;
    if (previous >= 0) place(c, previous, nodes, depth);
  }
  place(c, i, nodes, depth);
}

/**
 * @param {Cell} c a cell with children
 * @param {number} i
 * @param {SimNode[]} nodes
 * @param {number} depth
 */
function place(c, i, nodes, depth) {
  const n = /** @type {SimNode} */ (nodes[i]);
  const half = c.size / 2;
  const qx = n.x >= c.x + half ? 1 : 0;
  const qy = n.y >= c.y + half ? 1 : 0;
  const kids = /** @type {(Cell | null)[]} */ (c.kids);
  const slot = qx + 2 * qy;
  let kid = kids[slot];
  if (!kid) {
    kid = cell(c.x + qx * half, c.y + qy * half, half);
    kids[slot] = kid;
  }
  insert(kid, i, nodes, depth + 1);
}

/**
 * @param {SimNode[]} nodes
 * @returns {Cell}
 */
function buildTree(nodes) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x);
    maxY = Math.max(maxY, n.y);
  }
  const root = cell(minX, minY, Math.max(maxX - minX, maxY - minY) + 1);
  for (let i = 0; i < nodes.length; i++) insert(root, i, nodes, 0);
  return root;
}

/**
 * Place nodes without a position on a sunflower spiral, so the first frame
 * is already spread out and every run starts the same way.
 * @param {SimNode[]} nodes
 */
export function seedPositions(nodes) {
  const angle = Math.PI * (3 - Math.sqrt(5));
  nodes.forEach((node, i) => {
    if (Number.isFinite(node.x) && Number.isFinite(node.y)) return;
    const radius = 12 * Math.sqrt(0.5 + i);
    node.x = radius * Math.cos(i * angle);
    node.y = radius * Math.sin(i * angle);
    node.vx = 0;
    node.vy = 0;
  });
}

export class Simulation {
  /**
   * @param {SimNode[]} nodes
   * @param {SimLink[]} links indices into `nodes`
   */
  constructor(nodes, links) {
    this.nodes = nodes;
    this.links = links;
    this.alpha = 1;
    seedPositions(nodes);
    /** @type {number[]} */
    this.degree = new Array(nodes.length).fill(0);
    for (const link of links) {
      this.degree[link.source] = (this.degree[link.source] ?? 0) + 1;
      this.degree[link.target] = (this.degree[link.target] ?? 0) + 1;
    }
  }

  /** True while the layout is still moving. */
  get running() {
    return this.alpha >= ALPHA_MIN;
  }

  /**
   * Wake the layout up, e.g. after a drag or when nodes change.
   * @param {number} alpha
   */
  reheat(alpha = 0.3) {
    this.alpha = Math.max(this.alpha, alpha);
  }

  /** Advance the layout one step. */
  tick() {
    const { nodes, links, degree } = this;
    this.alpha += (0 - this.alpha) * ALPHA_DECAY;
    const alpha = this.alpha;

    for (const link of links) {
      const s = nodes[link.source];
      const t = nodes[link.target];
      if (!s || !t || s === t) continue;
      let dx = t.x + t.vx - s.x - s.vx;
      let dy = t.y + t.vy - s.y - s.vy;
      let dist = Math.hypot(dx, dy);
      if (dist === 0) {
        dx = 0.01;
        dy = 0;
        dist = 0.01;
      }
      const ds = degree[link.source] ?? 1;
      const dt = degree[link.target] ?? 1;
      const strength = 1 / Math.min(ds, dt);
      const pull = ((dist - LINK_DISTANCE) / dist) * alpha * strength;
      const bias = ds / (ds + dt);
      t.vx -= dx * pull * bias;
      t.vy -= dy * pull * bias;
      s.vx += dx * pull * (1 - bias);
      s.vy += dy * pull * (1 - bias);
    }

    if (nodes.length > 1) {
      const root = buildTree(nodes);
      for (let i = 0; i < nodes.length; i++) {
        repel(root, /** @type {SimNode} */ (nodes[i]), i, alpha);
      }
    }

    for (const node of nodes) {
      node.vx -= node.x * GRAVITY * alpha;
      node.vy -= node.y * GRAVITY * alpha;
      if (node.fx != null && node.fy != null) {
        node.x = node.fx;
        node.y = node.fy;
        node.vx = 0;
        node.vy = 0;
        continue;
      }
      node.vx *= 1 - VELOCITY_DECAY;
      node.vy *= 1 - VELOCITY_DECAY;
      node.x += node.vx;
      node.y += node.vy;
    }
  }
}

const RANGE2 = CHARGE_RANGE * CHARGE_RANGE;

/**
 * Push node `a` (index `i`) away from the bodies in a cell, opening cells
 * that are too close to treat as one body.
 * @param {Cell} c
 * @param {SimNode} a
 * @param {number} i
 * @param {number} alpha
 */
function repel(c, a, i, alpha) {
  let dx = c.cx - a.x;
  let dy = c.cy - a.y;
  let d2 = dx * dx + dy * dy;
  if (c.kids) {
    if ((c.size * c.size) / d2 >= THETA2) {
      for (const kid of c.kids) if (kid) repel(kid, a, i, alpha);
      return;
    }
  } else if (c.body === i) {
    if (c.mass === 1) return;
  }
  if (d2 >= RANGE2) return;
  if (d2 < 1) {
    // Coincident nodes: nudge them apart deterministically.
    dx = ((i % 7) - 3 || 1) * 0.5;
    dy = ((i % 5) - 2 || 1) * 0.5;
    d2 = dx * dx + dy * dy;
  }
  const push = (CHARGE * alpha * c.mass) / d2;
  a.vx += dx * push;
  a.vy += dy * push;
}
