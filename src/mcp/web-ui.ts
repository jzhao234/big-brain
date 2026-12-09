import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localhostHostValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { buildGraph, noteView } from "../core/graph.js";
import type { Vault } from "../core/vault.js";

/**
 * The browser files, by the name they are served under. Serving only these,
 * read once at startup, means no request path ever reaches the filesystem.
 */
const WEB_FILES: Record<string, string> = {
  "index.html": "text/html; charset=utf-8",
  "app.css": "text/css; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "markdown.js": "text/javascript; charset=utf-8",
  "layout.js": "text/javascript; charset=utf-8",
  "icon.svg": "image/svg+xml",
};

/** Same-origin scripts and styles only; nothing inline, nothing framed. */
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const SEARCH_LIMIT = 30;

/** The package's `web/` folder (two levels up from dist/mcp or src/mcp). */
export function webRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "web");
}

function loadWebFiles(root: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const name of Object.keys(WEB_FILES)) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) {
      throw new Error(`Web UI file not found at ${file}; is the package installed correctly?`);
    }
    files.set(name, fs.readFileSync(file));
  }
  return files;
}

function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  next();
}

function apiError(res: Response, status: number, message: string): void {
  res.status(status).json({ error: message });
}

/**
 * The read-only web UI: the page itself plus a small JSON API over the vault.
 * It never writes. Mount it behind whatever authenticates the browser.
 */
export function webUiRouter(vault: Vault, root = webRoot()): Router {
  const files = loadWebFiles(root);
  const router = express.Router();
  router.use(securityHeaders);

  router.use("/api", (_req: Request, res: Response, next: NextFunction) => {
    // Vault content: never cached by the browser or anything in between.
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/api/graph", (_req: Request, res: Response) => {
    vault.refresh();
    res.json(buildGraph(vault));
  });

  router.get("/api/note", (req: Request, res: Response) => {
    const notePath = req.query.path;
    if (typeof notePath !== "string" || notePath === "") {
      apiError(res, 400, "Pass the note's vault-relative path as ?path=");
      return;
    }
    vault.refresh();
    const view = noteView(vault, notePath);
    if (!view) {
      apiError(res, 404, `No note at ${notePath}`);
      return;
    }
    res.json(view);
  });

  router.get("/api/search", (req: Request, res: Response) => {
    const query = req.query.q;
    if (typeof query !== "string" || query.trim() === "") {
      apiError(res, 400, "Pass the search terms as ?q=");
      return;
    }
    vault.refresh();
    const includeArchived = req.query.archived === "1";
    // "#tag" alone lists the notes carrying that exact tag, most recent first,
    // rather than a fuzzy text search for the word.
    const tag = /^#([^\s#]+)$/.exec(query.trim())?.[1]?.toLowerCase();
    if (tag) {
      res.json(
        vault
          .notes(includeArchived)
          .filter((n) => n.tags.includes(tag))
          .sort((a, b) => b.mtimeMs - a.mtimeMs || a.title.localeCompare(b.title))
          .slice(0, SEARCH_LIMIT)
          .map((n) => ({ path: n.path, title: n.title, type: n.type, excerpt: "" })),
      );
      return;
    }
    const results = vault.search(query.slice(0, 200), { limit: SEARCH_LIMIT, includeArchived });
    res.json(
      results.map((r) => ({ path: r.path, title: r.title, type: r.type, excerpt: r.excerpt })),
    );
  });

  router.use("/api", (_req: Request, res: Response) => apiError(res, 404, "Unknown API path"));

  const sendFile = (name: string, res: Response) => {
    res.setHeader("Content-Type", WEB_FILES[name]!);
    res.setHeader("Cache-Control", "no-cache");
    res.send(files.get(name));
  };
  router.get("/", (_req: Request, res: Response) => sendFile("index.html", res));
  router.get("/:file", (req: Request, res: Response, next: NextFunction) => {
    const name = String(req.params.file);
    if (Object.hasOwn(WEB_FILES, name) && name !== "index.html") sendFile(name, res);
    else next();
  });

  return router;
}

/**
 * The web UI alone for local use: no sign-in, so it only listens on a
 * loopback address and only answers loopback Host headers (DNS rebinding).
 */
export function createLocalUiApp(vault: Vault, host = "127.0.0.1", root = webRoot()) {
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
    throw new Error(
      `The local UI has no sign-in, so it only listens on loopback (127.0.0.1, localhost or ::1), not ${host}. ` +
        "To reach it from elsewhere, run mcp-http --ui behind Cloudflare Access.",
    );
  }
  const app = express();
  app.disable("x-powered-by");
  app.use(localhostHostValidation());
  app.use(webUiRouter(vault, root));
  return app;
}
