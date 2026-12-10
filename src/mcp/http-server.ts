import { timingSafeEqual } from "node:crypto";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  hostHeaderValidation,
  localhostHostValidation,
} from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { createRemoteJWKSet, type JWTVerifyGetKey, errors as joseErrors, jwtVerify } from "jose";
import { SCOPE_NAME } from "../core/config.js";
import { Vault } from "../core/vault.js";
import { agentFromUserAgent } from "./agent.js";
import { buildServer } from "./server.js";
import { webUiRouter } from "./web-ui.js";

/** Largest JSON-RPC request body accepted; generous for whole-note rewrites. */
export const MAX_BODY_BYTES = 1024 * 1024;
/**
 * Requests per client per minute, counted separately for /mcp and the web UI:
 * far more than an assistant's tool calls or a person browsing make.
 */
export const REQUESTS_PER_MINUTE = 600;

const LOCALHOST_BINDS = ["127.0.0.1", "localhost", "::1"];

/**
 * jose error codes that mean the assertion itself is bad (401). Anything else,
 * such as Access's key set answering 404, timing out, or being unreachable, is
 * our side failing (503). jose reports a non-200 key fetch as a plain
 * JOSEError, so a list of fetch failures would miss it.
 */
const BAD_ASSERTION = new Set([
  "ERR_JWS_INVALID",
  "ERR_JWT_INVALID",
  "ERR_JWT_EXPIRED",
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JOSE_NOT_SUPPORTED",
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JWKS_MULTIPLE_MATCHING_KEYS",
]);

export interface CloudflareAccessOptions {
  /** Team name (`myteam`) or team domain (`myteam.cloudflareaccess.com`). */
  teamDomain: string;
  /** The Access application's Audience (AUD) tag. */
  audience: string;
  /** Signing keys; defaults to the team's published keys. Tests pass a local set. */
  keys?: JWTVerifyGetKey;
}

export interface RemoteMcpOptions {
  /** Static bearer token (at least 32 characters). Set this or `cloudflareAccess`. */
  token?: string;
  /** Accept only requests Cloudflare Access signed for this application. */
  cloudflareAccess?: CloudflareAccessOptions;
  host?: string;
  allowedHosts?: string[];
  /**
   * Exact browser origins (e.g. `https://claude.ai`) allowed to call /mcp.
   * Requests without an Origin header (native MCP clients) are always allowed;
   * any other Origin is refused, which blocks DNS-rebinding and CSRF.
   */
  allowedOrigins?: string[];
  /** Override the request body cap (bytes); mainly for tests. */
  maxBodyBytes?: number;
  /**
   * Also serve the read-only web UI (graph and folder view) at `/`, behind
   * the same sign-in as /mcp. Needs `cloudflareAccess`: a browser has no way
   * to send the static bearer token.
   */
  ui?: boolean;
  /** Where the UI's files live; defaults to the package's `web/` folder. Tests pass their own. */
  uiRoot?: string;
  /** Requests a client may make per minute, to /mcp and to the web UI each (default 600). */
  requestsPerMinute?: number;
}

function tokensMatch(expected: string, actual: string): boolean {
  const expectedBytes = Buffer.from(expected);
  const actualBytes = Buffer.from(actual);
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}

class StaticTokenVerifier implements OAuthTokenVerifier {
  constructor(private readonly expectedToken: string) {}

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (!tokensMatch(this.expectedToken, token))
      throw new InvalidTokenError("Invalid access token");
    return {
      token,
      clientId: "big-brain-static-token",
      scopes: ["brain:read", "brain:write"],
      // The static token remains valid until the operator rotates the environment variable.
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
  }
}

function jsonRpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

/**
 * The issuer Access signs with, from the team name (`myteam`, as Zero Trust
 * settings show it) or team domain (`myteam.cloudflareaccess.com`, with or
 * without `https://`). Only a Cloudflare team domain is accepted: trusting
 * keys from any other host, a typo included, would let that host sign in.
 */
function accessIssuer(teamDomain: string): string {
  const team = /^(?:https:\/\/)?([a-z\d-]+)(?:\.cloudflareaccess\.com)?\/?$/i.exec(
    teamDomain.trim(),
  )?.[1];
  if (!team) {
    throw new Error(
      `Invalid Cloudflare Access team domain (want <team> or <team>.cloudflareaccess.com): ${teamDomain}`,
    );
  }
  return `https://${team.toLowerCase()}.cloudflareaccess.com`;
}

/**
 * Accept only requests Cloudflare Access signed for this application. Access
 * signs the user in at the edge (and runs the OAuth flow for MCP clients such
 * as ChatGPT), then forwards each request with a signed JWT in
 * Cf-Access-Jwt-Assertion. Checking it here means a request that reaches the
 * listener without passing through Access is still refused.
 */
function requireCloudflareAccess(access: CloudflareAccessOptions) {
  const issuer = accessIssuer(access.teamDomain);
  const audience = access.audience.trim();
  if (!audience) throw new Error("Cloudflare Access needs the application's AUD tag");
  const keys = access.keys ?? createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));

  return async (req: Request, res: Response, next: NextFunction) => {
    const assertion = req.headers["cf-access-jwt-assertion"];
    if (typeof assertion !== "string" || assertion === "") {
      jsonRpcError(res, 401, -32000, "Missing Cloudflare Access assertion");
      return;
    }
    try {
      // Access signs with RS256; pinning it rules out algorithm-confusion tricks.
      // A minute's leeway absorbs clock skew between Cloudflare and this host.
      await jwtVerify(assertion, keys, {
        issuer,
        audience,
        algorithms: ["RS256"],
        requiredClaims: ["exp"],
        clockTolerance: 60,
      });
    } catch (error) {
      if (error instanceof joseErrors.JOSEError && BAD_ASSERTION.has(error.code)) {
        console.error(`Cloudflare Access assertion rejected: ${error.code}`);
        jsonRpcError(res, 401, -32000, "Invalid Cloudflare Access assertion");
      } else {
        console.error("Could not load Cloudflare Access signing keys:", error);
        jsonRpcError(res, 503, -32000, "Cloudflare Access signing keys unavailable");
      }
      return;
    }
    next();
  };
}

/** Normalize configured origins so `https://Brain.example.com:443/` matches the browser's form. */
/**
 * Reduce --allowed-hosts entries to the form the SDK compares against: the
 * lowercased hostname without a port, IPv6 in brackets (what
 * `new URL("http://" + Host).hostname` yields for the request's Host header).
 */
function normalizeHosts(hosts: string[]): string[] {
  return [
    ...new Set(
      hosts
        .map((host) => host.trim())
        .filter(Boolean)
        .map((host) => {
          const candidate =
            host.includes(":") &&
            !host.startsWith("[") &&
            host.indexOf(":") !== host.lastIndexOf(":")
              ? `[${host}]`
              : host;
          try {
            const url = new URL(`http://${candidate}`);
            if (url.pathname !== "/" || url.search || url.username) throw new Error();
            return url.hostname;
          } catch {
            throw new Error(
              `Invalid allowed host (want a hostname such as brain.example.com): ${host}`,
            );
          }
        }),
    ),
  ];
}

function normalizeOrigins(origins: string[]): Set<string> {
  return new Set(
    origins.map((origin) => {
      let url: URL | undefined;
      try {
        url = new URL(origin);
      } catch {
        // reported below
      }
      // Only http(s) has a real origin; file: and friends serialize to "null",
      // which would admit every sandboxed iframe and opaque browser origin.
      if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
        throw new Error(`Invalid allowed origin (want http(s)://host[:port]): ${origin}`);
      }
      return url.origin;
    }),
  );
}

/**
 * Refuse foreign browser origins, and give allowlisted ones the CORS headers
 * they need. Preflights carry no Authorization header, so they're answered
 * here, before bearer auth would reject them.
 */
function originValidation(allowed: Set<string>) {
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin === undefined) {
      next();
      return;
    }
    if (!allowed.has(origin)) {
      jsonRpcError(res, 403, -32000, `Origin not allowed: ${origin}`);
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
      );
      res.setHeader("Access-Control-Max-Age", "600");
      res.status(204).end();
      return;
    }
    next();
  };
}

function errorStatus(err: unknown): number {
  const status =
    err && typeof err === "object" && "status" in err ? Number(err.status) : Number.NaN;
  return Number.isInteger(status) ? status : 400;
}

/** Answer a body-parser failure as a JSON-RPC error, never Express's HTML page. */
function bodyError(err: unknown, res: Response, limit: number): void {
  const type = err && typeof err === "object" && "type" in err ? String(err.type) : undefined;
  if (type === "entity.too.large") {
    jsonRpcError(res, 413, -32600, `Request body exceeds ${limit} bytes`);
  } else if (type === "entity.parse.failed") {
    jsonRpcError(res, 400, -32700, "Parse error");
  } else {
    // Unsupported charset or encoding, a corrupt gzip stream, a length
    // mismatch: all problems with the client's request.
    const status = errorStatus(err);
    jsonRpcError(res, status >= 400 && status < 500 ? status : 400, -32600, "Invalid request body");
  }
}

/**
 * Limit each client's requests per minute. It runs before sign-in is checked,
 * so a flood of bad credentials is cut off too. Behind Cloudflare Tunnel every
 * request reaches the listener from the tunnel's local address, and Cloudflare
 * names the real client in Cf-Connecting-IP; without Cloudflare that header is
 * the client's own to set, so only the connection's address counts.
 */
function clientLimit(
  perMinute: number,
  behindCloudflare: boolean,
  refuse: (res: Response) => void,
) {
  return rateLimit({
    windowMs: 60_000,
    limit: perMinute,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => {
      const forwarded = behindCloudflare ? req.headers["cf-connecting-ip"] : undefined;
      const address = typeof forwarded === "string" && forwarded !== "" ? forwarded : req.ip;
      // ipKeyGenerator counts an IPv6 client by its /56, as one network.
      return ipKeyGenerator(address ?? "");
    },
    handler: (_req, res) => refuse(res),
  });
}

/** Build an authenticated, stateless Streamable HTTP MCP application. */
export function createRemoteMcpApp(vault: Vault, options: RemoteMcpOptions) {
  const { token = "", cloudflareAccess } = options;
  if (token && cloudflareAccess) {
    throw new Error("Choose one way to authenticate: a static token or Cloudflare Access");
  }
  if (!cloudflareAccess && token.length < 32) {
    throw new Error("BIG_BRAIN_MCP_TOKEN must be at least 32 characters for the remote MCP server");
  }
  // A bearer header is split on spaces, so a token with whitespace (often a
  // trailing newline from a secret file) could never match.
  if (/\s/.test(token)) {
    throw new Error("BIG_BRAIN_MCP_TOKEN must not contain spaces or line breaks");
  }
  if (options.ui && !cloudflareAccess) {
    throw new Error(
      "The web UI needs --auth cloudflare-access (a browser can't send the bearer token); run `big-brain ui` to use it locally",
    );
  }
  const requireAuth = cloudflareAccess
    ? requireCloudflareAccess(cloudflareAccess)
    : requireBearerAuth({ verifier: new StaticTokenVerifier(token) });
  const host = options.host ?? "127.0.0.1";
  const allowedOrigins = normalizeOrigins(options.allowedOrigins ?? []);
  const allowedHosts = normalizeHosts(options.allowedHosts ?? []);
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const perMinute = options.requestsPerMinute ?? REQUESTS_PER_MINUTE;
  const tooMany = "Too many requests; try again in a minute";

  const app = express();
  // Liveness carries no vault data, so it answers before Host validation: a
  // local probe (curl 127.0.0.1:3333/health) works when --allowed-hosts names
  // only the public hostname.
  app.get("/health", (_req: Request, res: Response) => res.json({ status: "ok" }));
  // Host validation (DNS-rebinding protection) mirrors the SDK's createMcpExpressApp.
  if (allowedHosts.length > 0) {
    app.use(hostHeaderValidation(allowedHosts));
  } else if (LOCALHOST_BINDS.includes(host)) {
    app.use(localhostHostValidation());
  } else {
    console.error(
      `Warning: binding to ${host} without a Host allowlist; set --allowed-hosts to the public hostname.`,
    );
  }

  // Order matters: reject foreign origins, too many requests, and
  // missing/invalid tokens before spending any work parsing an
  // attacker-supplied body.
  app.use("/mcp", originValidation(allowedOrigins));
  app.use(
    "/mcp",
    clientLimit(perMinute, Boolean(cloudflareAccess), (res) =>
      jsonRpcError(res, 429, -32000, tooMany),
    ),
  );
  app.use("/mcp", requireAuth);
  // Errors from reading or parsing the body (too large, bad JSON, an
  // unsupported charset, a corrupt gzip stream) are all answered here.
  const parseJson = express.json({ limit: maxBodyBytes });
  app.use("/mcp", (req: Request, res: Response, next: NextFunction) =>
    parseJson(req, res, (err?: unknown) => {
      if (err) bodyError(err, res, maxBodyBytes);
      else next();
    }),
  );

  const serve = (target: Vault) => async (req: Request, res: Response) => {
    // Stateless: no request carries the client's name from its initialize,
    // so the User-Agent names who to credit for commits.
    const server = buildServer(target, { agent: agentFromUserAgent(req.get("user-agent")) });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("Remote MCP request failed:", error);
      if (!res.headersSent) jsonRpcError(res, 500, -32603, "Internal server error");
    }
  };
  app.post("/mcp", serve(vault));

  // Each scope in brain.config.json is its own endpoint, limited to the
  // scope's folders: a client configured with /mcp/<name> can't reach the
  // rest of the vault, whatever it asks for. Opened on first use.
  const scoped = new Map<string, Vault>();
  app.post("/mcp/:scope", (req: Request, res: Response) => {
    const name = String(req.params.scope);
    // A server opened on one scope serves that scope at /mcp and nothing else.
    if (
      vault.scope !== undefined ||
      !SCOPE_NAME.test(name) ||
      !Object.hasOwn(vault.config.scopes, name)
    ) {
      return jsonRpcError(res, 404, -32000, "No such scope");
    }
    let target = scoped.get(name);
    if (!target) {
      try {
        target = Vault.open(vault.dir, { scope: name, readOnly: vault.readOnly });
      } catch (error) {
        console.error(`Remote MCP scope ${name} failed to open:`, error);
        return jsonRpcError(res, 500, -32603, "Internal server error");
      }
      scoped.set(name, target);
    }
    return serve(target)(req, res);
  });

  const methodNotAllowed = (_req: Request, res: Response) =>
    jsonRpcError(res, 405, -32000, "Method not allowed");
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);
  app.get("/mcp/:scope", methodNotAllowed);
  app.delete("/mcp/:scope", methodNotAllowed);

  // Everything else is the web UI, limited and signed in the same way as /mcp.
  if (options.ui) {
    const uiLimit = clientLimit(perMinute, true, (res) => {
      res.status(429).json({ error: tooMany });
    });
    app.use(uiLimit, requireAuth, webUiRouter(vault, options.uiRoot));
  }

  return app;
}
