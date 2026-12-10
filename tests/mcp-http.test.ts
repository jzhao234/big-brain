import { once } from "node:events";
import fs from "node:fs";
import { type AddressInfo, createServer, request, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  exportJWK,
  generateKeyPair,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
  SignJWT,
} from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { initVault } from "../src/core/scaffold.js";
import { Vault } from "../src/core/vault.js";
import { createRemoteMcpApp, type RemoteMcpOptions } from "../src/mcp/http-server.js";

let dir: string | undefined;
let httpServer: Server | undefined;
let client: Client | undefined;
const testToken = "test-secret-token-with-at-least-32-characters";

async function startServer(
  token = testToken,
  options: { allowedHosts?: string[]; allowedOrigins?: string[]; maxBodyBytes?: number } = {},
): Promise<URL> {
  return listen({ token, ...options });
}

async function listen(options: RemoteMcpOptions): Promise<URL> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-mcp-http-"));
  initVault(dir, { name: "Remote Test" });
  const app = createRemoteMcpApp(new Vault(dir), options);
  httpServer = app.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  return new URL(`http://127.0.0.1:${address.port}/mcp`);
}

/** POST a raw body to the MCP endpoint (ping by default). */
function post(
  endpoint: URL,
  opts: { token?: string; assertion?: string; origin?: string; body?: string } = {},
): Promise<globalThis.Response> {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.assertion) headers["cf-access-jwt-assertion"] = opts.assertion;
  if (opts.origin) headers.origin = opts.origin;
  return fetch(endpoint, {
    method: "POST",
    headers,
    body: opts.body ?? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
}

/** GET or POST with an explicit Host header (fetch may not let a test set Host). */
function rawRequest(
  endpoint: URL,
  opts: {
    method?: string;
    path?: string;
    host: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: endpoint.hostname,
        port: endpoint.port,
        path: opts.path ?? endpoint.pathname,
        method: opts.method ?? "GET",
        headers: { host: opts.host, ...opts.headers },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), body }),
        );
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await client?.close();
  client = undefined;
  if (httpServer) {
    httpServer.close();
    await once(httpServer, "close");
    httpServer = undefined;
  }
  if (dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

describe("remote MCP server", () => {
  it("refuses to start without an access token", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bb-mcp-http-config-"));
    try {
      initVault(temp, { name: "Remote Test" });
      expect(() => createRemoteMcpApp(new Vault(temp), { token: "" })).toThrow(
        "BIG_BRAIN_MCP_TOKEN",
      );
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("rejects MCP requests without the bearer token", async () => {
    const endpoint = await startServer();
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("rejects an incorrect bearer token", async () => {
    const endpoint = await startServer();
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: "Bearer definitely-not-the-right-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });

    expect(response.status).toBe(401);
  });

  it("enforces the configured Host header allowlist", async () => {
    const endpoint = await startServer(testToken, { allowedHosts: ["brain.example.com"] });
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${testToken}`,
        "content-type": "application/json",
        host: "attacker.example.com",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });

    expect(response.status).toBe(403);
  });

  it("answers a local /health probe when the Host allowlist names only the public hostname", async () => {
    const endpoint = await startServer(testToken, { allowedHosts: ["brain.example.com"] });
    const health = await rawRequest(endpoint, { path: "/health", host: endpoint.host });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ status: "ok" });
    // The vault itself stays behind Host validation.
    const mcp = await rawRequest(endpoint, { method: "POST", host: endpoint.host });
    expect(mcp.status).toBe(403);
  });

  it("matches allowed hosts given in any case, with a port, or as bare IPv6", async () => {
    const endpoint = await startServer(testToken, {
      allowedHosts: ["Brain.Example.com:8443", "::1"],
    });
    const headers = {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${testToken}`,
      "content-type": "application/json",
    };
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    for (const host of ["brain.example.com", "BRAIN.example.com:443", "[::1]:3333"]) {
      const response = await rawRequest(endpoint, { method: "POST", host, headers, body });
      expect(response.status, host).toBe(200);
    }
    const other = await rawRequest(endpoint, {
      method: "POST",
      host: "evil.example.com",
      headers,
      body,
    });
    expect(other.status).toBe(403);
  });

  it("treats an empty Host allowlist as unset rather than refusing every request", async () => {
    const endpoint = await startServer(testToken, { allowedHosts: [] });
    const response = await post(endpoint, { token: testToken });
    expect(response.status).toBe(200);
  });

  it("refuses a malformed allowed host at startup", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bb-mcp-http-config-"));
    try {
      initVault(temp, { name: "Remote Test" });
      expect(() =>
        createRemoteMcpApp(new Vault(temp), {
          token: testToken,
          allowedHosts: ["https://brain.example.com/mcp"],
        }),
      ).toThrow("Invalid allowed host");
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("refuses a token with whitespace at startup, since a bearer header can never carry it", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bb-mcp-http-config-"));
    try {
      initVault(temp, { name: "Remote Test" });
      for (const token of [`${testToken}\n`, "a passphrase that is long enough to pass"]) {
        expect(() => createRemoteMcpApp(new Vault(temp), { token })).toThrow(
          "spaces or line breaks",
        );
      }
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("answers an unsupported body charset with a JSON-RPC error, not an HTML page", async () => {
    const endpoint = await startServer();
    const response = await rawRequest(endpoint, {
      method: "POST",
      host: endpoint.host,
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${testToken}`,
        "content-type": "application/json; charset=iso-8859-1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(response.status).toBe(415);
    expect(response.type).toContain("application/json");
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: -32600 } });
  });

  it("answers a corrupt gzip body with a JSON-RPC error, not an HTML page", async () => {
    const endpoint = await startServer();
    const response = await rawRequest(endpoint, {
      method: "POST",
      host: endpoint.host,
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${testToken}`,
        "content-type": "application/json",
        "content-encoding": "gzip",
      },
      body: "definitely not gzip",
    });
    expect(response.status).toBe(400);
    expect(response.type).toContain("application/json");
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: -32600 } });
  });

  it("rejects an unauthenticated oversized body with 401 before parsing it", async () => {
    const endpoint = await startServer(testToken, { maxBodyBytes: 1024 });
    const response = await post(endpoint, { body: "x".repeat(4096) });

    expect(response.status).toBe(401);
  });

  it("caps authenticated request bodies with a JSON-RPC 413", async () => {
    const endpoint = await startServer(testToken, { maxBodyBytes: 1024 });
    const response = await post(endpoint, {
      token: testToken,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
        params: { pad: "x".repeat(4096) },
      }),
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: -32600 } });
  });

  it("answers malformed JSON with a JSON-RPC parse error", async () => {
    const endpoint = await startServer();
    const response = await post(endpoint, { token: testToken, body: "{not json" });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32700 } });
  });

  it("refuses browser origins that are not allowlisted, even with a valid token", async () => {
    const endpoint = await startServer();
    const response = await post(endpoint, { token: testToken, origin: "https://evil.example" });

    expect(response.status).toBe(403);
  });

  it("accepts an allowlisted origin", async () => {
    const endpoint = await startServer(testToken, { allowedOrigins: ["https://Claude.ai/"] });
    const response = await post(endpoint, { token: testToken, origin: "https://claude.ai" });

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
  });

  it("answers CORS preflight for allowlisted origins only, without a token", async () => {
    const endpoint = await startServer(testToken, { allowedOrigins: ["https://claude.ai"] });
    const preflight = (origin: string) =>
      fetch(endpoint, {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization, content-type",
        },
      });

    const allowed = await preflight("https://claude.ai");
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
    expect(allowed.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect((await preflight("https://evil.example")).status).toBe(403);
  });

  it("rejects a malformed allowed origin at startup", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bb-mcp-http-config-"));
    try {
      initVault(temp, { name: "Remote Test" });
      expect(() =>
        createRemoteMcpApp(new Vault(temp), { token: testToken, allowedOrigins: ["claude.ai"] }),
      ).toThrow("Invalid allowed origin");
      // file: URLs serialize to the opaque origin "null"; never allowlist that.
      expect(() =>
        createRemoteMcpApp(new Vault(temp), {
          token: testToken,
          allowedOrigins: ["file:///tmp/x.html"],
        }),
      ).toThrow("Invalid allowed origin");
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("limits a client's requests by its own address, whatever headers it sends", async () => {
    const endpoint = await listen({ token: testToken, requestsPerMinute: 2 });
    // Without Cloudflare in front, Cf-Connecting-IP is the client's to forge.
    const ping = (forged: string) =>
      fetch(endpoint, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          authorization: "Bearer wrong-token-of-at-least-thirty-two-chars",
          "cf-connecting-ip": forged,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
    expect((await ping("198.51.100.1")).status).toBe(401);
    expect((await ping("198.51.100.2")).status).toBe(401);
    const limited = await ping("198.51.100.3");
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: { code: -32000 } });
    expect(limited.headers.get("ratelimit-policy")).toContain("q=2");
  });

  it("lets an authenticated MCP client discover and call Big Brain tools", async () => {
    const endpoint = await startServer();
    client = new Client({ name: "remote-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: `Bearer ${testToken}` } },
    });

    await client.connect(transport);
    const result = await client.listTools();

    expect(result.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "brain_overview",
        "search_notes",
        "append_note",
        "list_tasks",
        "update_task",
      ]),
    );
    const overview = await client.callTool({ name: "brain_overview", arguments: {} });
    expect(JSON.stringify(overview.content)).toContain("Remote Test");
  });
});

describe("remote MCP server behind Cloudflare Access", () => {
  const issuer = "https://bb-test.cloudflareaccess.com";
  const audience = "test-application-aud-tag";
  let signingKey: CryptoKey;
  let publicKeys: JSONWebKeySet;
  let accessKeys: ReturnType<typeof createLocalJWKSet>;

  beforeAll(async () => {
    const pair = await generateKeyPair("RS256");
    signingKey = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "access-key", alg: "RS256" };
    publicKeys = { keys: [jwk] };
    accessKeys = createLocalJWKSet(publicKeys);
  });

  /** A JWT shaped like the one Access forwards in Cf-Access-Jwt-Assertion. */
  function assertion(
    claims: JWTPayload = {},
    sign: { key?: CryptoKey | Uint8Array; alg?: string } = {},
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      email: "owner@example.com",
      type: "app",
      iss: issuer,
      aud: [audience],
      iat: now,
      exp: now + 300,
      ...claims,
    })
      .setProtectedHeader({ alg: sign.alg ?? "RS256", kid: "access-key" })
      .sign(sign.key ?? signingKey);
  }

  const startAccessServer = () =>
    // The team domain without a scheme is how the Zero Trust dashboard shows it.
    listen({
      cloudflareAccess: { teamDomain: "bb-test.cloudflareaccess.com", audience, keys: accessKeys },
    });

  it("serves MCP to requests Access signed for this application", async () => {
    const endpoint = await startAccessServer();
    client = new Client({ name: "remote-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { "cf-access-jwt-assertion": await assertion() } },
    });

    await client.connect(transport);
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).toContain("search_notes");
  });

  it("limits each client Cloudflare names, since all arrive through the tunnel", async () => {
    const endpoint = await listen({
      cloudflareAccess: { teamDomain: "bb-test", audience, keys: accessKeys },
      requestsPerMinute: 2,
    });
    const signed = await assertion();
    const ping = (client: string) =>
      fetch(endpoint, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "cf-access-jwt-assertion": signed,
          "cf-connecting-ip": client,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
    expect((await ping("203.0.113.1")).status).toBe(200);
    expect((await ping("203.0.113.1")).status).toBe(200);
    expect((await ping("203.0.113.1")).status).toBe(429);
    expect((await ping("203.0.113.2")).status).toBe(200);
  });

  it("takes the team name alone, as Zero Trust settings show it", async () => {
    const endpoint = await listen({
      cloudflareAccess: { teamDomain: "bb-test", audience, keys: accessKeys },
    });
    expect((await post(endpoint, { assertion: await assertion() })).status).toBe(200);
  });

  it("refuses requests without a valid Access assertion", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const endpoint = await startAccessServer();
    const other = await generateKeyPair("RS256");
    // Each case with the reason it is refused (undefined: no assertion to check).
    const cases: Record<string, [Promise<string | undefined>, string | undefined]> = {
      missing: [Promise.resolve(undefined), undefined],
      "for another application": [
        assertion({ aud: "another-application" }),
        "ERR_JWT_CLAIM_VALIDATION_FAILED",
      ],
      "from another team": [
        assertion({ iss: "https://evil.cloudflareaccess.com" }),
        "ERR_JWT_CLAIM_VALIDATION_FAILED",
      ],
      expired: [assertion({ exp: Math.floor(Date.now() / 1000) - 600 }), "ERR_JWT_EXPIRED"],
      "signed with another key": [
        assertion({}, { key: other.privateKey }),
        "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
      ],
      "signed with a shared secret": [
        assertion(
          {},
          { alg: "HS256", key: new TextEncoder().encode("a-shared-secret-of-32-characters!") },
        ),
        "ERR_JOSE_ALG_NOT_ALLOWED",
      ],
      "not a JWT": [Promise.resolve("not-a-jwt"), "ERR_JWS_INVALID"],
    };

    for (const [label, [pending, reason]] of Object.entries(cases)) {
      logged.mockClear();
      const response = await post(endpoint, { assertion: await pending });
      expect(response.status, label).toBe(401);
      if (reason) expect(logged, label).toHaveBeenCalledWith(expect.stringContaining(reason));
      else expect(logged, label).not.toHaveBeenCalled();
    }
    // No expiry would make a leaked assertion good forever.
    const noExpiry = await new SignJWT({
      iss: issuer,
      aud: [audience],
      iat: Math.floor(Date.now() / 1000),
    })
      .setProtectedHeader({ alg: "RS256", kid: "access-key" })
      .sign(signingKey);
    logged.mockClear();
    expect((await post(endpoint, { assertion: noExpiry })).status, "no exp").toBe(401);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("ERR_JWT_CLAIM_VALIDATION_FAILED"));
    // The static token means nothing in this mode.
    expect((await post(endpoint, { token: testToken })).status).toBe(401);
  });

  it("allows for a little clock skew between Cloudflare and this host", async () => {
    const endpoint = await startAccessServer();
    // Minted on a clock a few seconds ahead of ours: not valid "yet" by our clock.
    const ahead = Math.floor(Date.now() / 1000) + 5;
    const response = await post(endpoint, {
      assertion: await assertion({ nbf: ahead, iat: ahead }),
    });
    expect(response.status).toBe(200);
  });

  it("loads the team's keys from Cloudflare's published certs URL", async () => {
    const realFetch = globalThis.fetch;
    const requested: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(issuer)) return realFetch(input, init);
      requested.push(url);
      return Promise.resolve(Response.json(publicKeys));
    });
    // No keys option: the production key source, as `big-brain mcp-http` builds it.
    const endpoint = await listen({ cloudflareAccess: { teamDomain: "bb-test", audience } });

    expect((await post(endpoint, { assertion: await assertion() })).status).toBe(200);
    expect(requested).toEqual([`${issuer}/cdn-cgi/access/certs`]);
  });

  it("fetches Access's published keys, and answers 503 while they can't be loaded", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // Stands in for https://<team>.cloudflareaccess.com/cdn-cgi/access/certs.
    const certs = createServer((req, res) => {
      if (req.url !== "/cdn-cgi/access/certs") {
        res.writeHead(404).end("not found"); // what Cloudflare answers for an unknown team
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(publicKeys));
    });
    certs.listen(0, "127.0.0.1");
    await once(certs, "listening");
    const { port } = certs.address() as AddressInfo;
    const remoteKeys = (pathname: string) =>
      createRemoteJWKSet(new URL(`http://127.0.0.1:${port}${pathname}`));
    let keys: JWTVerifyGetKey = remoteKeys("/cdn-cgi/access/certs");
    const endpoint = await listen({
      cloudflareAccess: {
        teamDomain: issuer,
        audience,
        keys: (header, token) => keys(header, token),
      },
    });
    const status = async () => (await post(endpoint, { assertion: await assertion() })).status;

    try {
      expect(await status()).toBe(200);

      keys = remoteKeys("/missing");
      expect(await status()).toBe(503);

      keys = async () => {
        throw new TypeError("fetch failed");
      };
      expect(await status()).toBe(503);
      expect(logged).toHaveBeenCalledWith(
        "Could not load Cloudflare Access signing keys:",
        expect.anything(),
      );
    } finally {
      certs.close();
    }
  });

  it("rejects an Access setup it can't verify at startup", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bb-mcp-http-config-"));
    try {
      initVault(temp, { name: "Remote Test" });
      const start = (options: RemoteMcpOptions) => () =>
        createRemoteMcpApp(new Vault(temp), options);
      const access = { teamDomain: issuer, audience, keys: accessKeys };

      expect(start({ token: testToken, cloudflareAccess: access })).toThrow("Choose one");
      for (const teamDomain of [
        "http://bb-test.cloudflareaccess.com",
        `${issuer}/path`,
        "https://user:secret@bb-test.cloudflareaccess.com",
        `${issuer}:8443`,
        "https://bb-test.cloudflareaccess.com.attacker.example",
        "https://bb-test.cloudflareaccess.co",
        "",
      ]) {
        expect(start({ cloudflareAccess: { ...access, teamDomain } }), teamDomain).toThrow(
          "team domain",
        );
      }
      expect(start({ cloudflareAccess: { ...access, audience: " " } })).toThrow("AUD tag");
      expect(start({ cloudflareAccess: { ...access, teamDomain: ` ${issuer}/ ` } })).not.toThrow();
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
