# Connecting big-brain to your AI tools

Big Brain exposes the same tools over two transports:

- Local stdio: `big-brain-mcp` or `big-brain mcp`.
- Remote Streamable HTTP preview: `big-brain-mcp-http` or `big-brain mcp-http`.

The vault is selected by `--vault <dir>` or the `BIG_BRAIN_VAULT` environment variable. The commands below assume the package is installed from source with `npm link` or globally after publication.

## Claude Code

```bash
claude mcp add --scope user big-brain -- big-brain-mcp --vault ~/brain
```

`--scope user` makes the brain available in every project. Working *inside* the vault directory, Claude Code also picks up the vault's `CLAUDE.md` automatically, which tells it when to capture, log, and update tasks.

## Claude Desktop

`claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "big-brain": {
      "command": "/absolute/path/to/big-brain-mcp",
      "args": ["--vault", "/Users/you/brain"]
    }
  }
}
```

Add the instructions from `prompts/agent-instructions.md` to your Claude project so it uses the tools proactively.

## Cursor

`.cursor/mcp.json` in your project (or `~/.cursor/mcp.json` globally):

```json
{
  "mcpServers": {
    "big-brain": {
      "command": "/absolute/path/to/big-brain-mcp",
      "args": ["--vault", "/Users/you/brain"]
    }
  }
}
```

## Remote Streamable HTTP preview

Generate a strong token and start the server:

```bash
export BIG_BRAIN_MCP_TOKEN="$(openssl rand -hex 32)"
big-brain-mcp-http --vault ~/brain
```

Defaults:

- Endpoint: `http://127.0.0.1:3333/mcp`
- Health check: `http://127.0.0.1:3333/health`
- Authentication: `Authorization: Bearer <BIG_BRAIN_MCP_TOKEN>`; the token must be at least 32 characters or the server won't start. `/health` needs no token.
- The bearer token is checked before parsing the JSON body. Authenticated request bodies are limited to 1 MB; larger ones receive HTTP 413 with a JSON-RPC error (an unauthenticated request is refused before its size matters).
- Each client may send 600 requests a minute to `/mcp`, far more than an assistant's tool calls take; past that it gets HTTP 429 with a JSON-RPC error until the minute is up. Requests count before the token is checked, so wrong tokens can't be tried without end. A client is its connection's address; behind Cloudflare Access it is the address Cloudflare reports in `Cf-Connecting-IP`, since every request then arrives through the tunnel.
- Stateless: each JSON-RPC request `POST`ed to `/mcp` gets a JSON response (a notification gets an empty 202). There are no sessions or server-sent event streams; `GET` and `DELETE` on `/mcp` return 405.
- A port that's taken (or can't be bound) is reported and the process exits with status 1.
- Requests without an `Origin` header (native MCP clients and curl) are allowed. Requests with an `Origin` must match an allowed origin exactly; the default list is empty, so browser-originated requests are refused until you configure it. This protects against DNS rebinding and cross-site requests as required by the MCP spec.

Configuration:

| Environment variable | CLI option | Default |
| --- | --- | --- |
| `BIG_BRAIN_MCP_HOST` | `--host` | `127.0.0.1` |
| `BIG_BRAIN_MCP_PORT` | `--port` | `3333` |
| `BIG_BRAIN_MCP_ALLOWED_HOSTS` | `--allowed-hosts` | Localhost-only Host check when bound to localhost; none (with a warning) on other addresses |
| `BIG_BRAIN_MCP_ALLOWED_ORIGINS` | `--allowed-origins` | Empty (browser origins refused) |
| `BIG_BRAIN_MCP_AUTH` | `--auth` | `token`; `cloudflare-access` is [below](#behind-cloudflare-access-chatgpt) |
| `BIG_BRAIN_MCP_ACCESS_TEAM_DOMAIN` | `--access-team-domain` | None; required for `cloudflare-access` |
| `BIG_BRAIN_MCP_ACCESS_AUD` | `--access-aud` | None; required for `cloudflare-access` |

The allowed-host value is a comma-separated list, such as `brain.example.com,localhost,127.0.0.1`. Set it to the hostname clients send through your reverse proxy.
The allowed-origins value is a comma-separated list of origins, such as `https://claude.ai`. Each entry is normalized to `scheme://host[:port]` at startup (an invalid entry stops the server), then compared exactly with the browser's `Origin` header. Only `http(s)` origins are accepted. Allowlisted origins get CORS headers, and their preflight `OPTIONS` requests are answered without a token.

This server deliberately does not accept a token on the command line, where it would be visible in process listings. The static token grants both read and write access and remains valid until you rotate the environment variable and restart the process.

For anything beyond local testing:

1. Keep Big Brain bound to `127.0.0.1`.
2. Terminate HTTPS at a trusted reverse proxy or secure tunnel on the same machine.
3. Forward only the MCP endpoint and preserve the `Authorization` header.
4. Configure the external hostname with `--allowed-hosts`.
5. Add an OAuth-capable gateway before connecting a browser product that requires MCP OAuth, such as [Cloudflare Access](#behind-cloudflare-access-chatgpt).

Do not expose the listener directly to the public internet. The bearer-token transport is a secure foundation for self-hosting and automated clients, but it is not the OAuth 2.1 flow hosted LLM connectors expect.

### Behind Cloudflare Access (ChatGPT)

Hosted connectors such as ChatGPT's custom MCP servers sign in with OAuth and have nowhere to put a static token. Cloudflare Access can run that OAuth flow for you: it signs you in at Cloudflare's edge, then forwards each request to Big Brain with a JWT it signed in the `Cf-Access-Jwt-Assertion` header. With `--auth cloudflare-access`, Big Brain checks that JWT on every request (signature against your team's published keys, issuer, and your application's AUD tag) instead of a bearer token, so a request that reaches the listener without passing through Access is refused.

1. Run a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) on the same machine that routes your hostname (say `brain.example.com`) to `http://127.0.0.1:3333`. No port is opened to the internet.
2. In Cloudflare Zero Trust, add a self-hosted Access application for that hostname, with a policy that allows only you. Under its advanced settings, turn on [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/), which lets MCP clients sign in through Access. Copy the application's Audience (AUD) tag.
3. Start Big Brain with your team domain and that tag:

   ```bash
   big-brain mcp-http --vault ~/brain \
     --auth cloudflare-access \
     --access-team-domain myteam.cloudflareaccess.com \
     --access-aud <AUD tag> \
     --allowed-hosts brain.example.com
   ```

4. In the client, add `https://brain.example.com/mcp` as a custom MCP server with OAuth, and sign in when Access asks.

`--access-team-domain` takes the team name (`myteam`) or the team domain. Big Brain fetches your team's signing keys from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` and caches them. A request with a missing, invalid or expired JWT gets 401 (a minute's leeway allows for clock skew); if the keys can't be fetched, requests get 503 until they can. `BIG_BRAIN_MCP_TOKEN` is not used in this mode. Access only guards traffic that passes through Cloudflare, so the JWT check is what stops a request that reaches the listener some other way; Cloudflare recommends turning on Managed OAuth only for servers that check it.

### The web UI on the same hostname

Add `--ui` to also serve the [web UI](../README.md#see-it-the-web-ui) at `/` on that hostname, signed in by the same Access application: open `https://brain.example.com/` in a browser, sign in, and browse. It needs `--auth cloudflare-access`, since a browser can't send the bearer token; the server refuses to start with `--ui` otherwise. Every page and API request needs a valid Access JWT, exactly like `/mcp`, and `/health` stays open. The UI only reads: its API offers the graph, one note by its exact path, and search. API answers are never cached (`Cache-Control: no-store`), and every page is served under a strict Content Security Policy. The UI has its own allowance of 600 requests a minute per client, counted like `/mcp`'s and far more than browsing takes.

### Read-only and scoped connections

A web client is the least supervised writer your vault has. Two limits keep it inside what you allow, and both apply on the server, whatever the client asks for:

- **Read-only.** `--read-only` (on `mcp-http`, `mcp` or `big-brain-mcp`) offers only the tools that read, sends instructions that say the connection can't save, and refuses every write in the vault itself.
- **Scopes.** Name the folders a connection may see in `brain.config.json`:

  ```json
  "scopes": {
    "personal": { "include": ["life", "inbox", "daily", "AGENTS.md"] },
    "glance": { "include": ["life"], "readOnly": true }
  }
  ```

  `mcp-http` serves each scope at its own endpoint, `https://brain.example.com/mcp/personal`. Give a client that URL instead of `/mcp`: notes outside the scope are never read (search, links, overview, related notes, history and vault health leave them out), and writes outside it are refused. A note's history stops where it moved in from outside the scope. A path counts where it really is: a symlink to a folder outside the scope, or outside the vault, is outside the scope. Over stdio, `big-brain-mcp --scope personal` does the same. A scope's `readOnly: true` can't be lifted from the command line, and `--read-only` makes every scope read-only too. A misspelled scope setting (`read_only`) is an error, not ignored. Restart the server after changing `scopes`.

  Archiving moves `life/x.md` to `archive/life/x.md`, so a scope that should archive its own notes includes `archive/life`, not `archive`, which would show every archived note. `AGENTS.md` above lets the client read the vault's rules; add `locked: true` to it so the client can't change them.

  Every endpoint of one `mcp-http` accepts the same sign-in, so a scope limits what a client's model can reach, not who can reach the rest: anyone holding that token, or allowed by that Access application, can use `/mcp`. For a hard boundary, run a second server on its own port with `--scope personal` (it serves only that scope, at `/mcp`) behind its own token or Access application.

A single note can also be locked against every big-brain write with `locked: true` in its frontmatter ([vault spec](vault-spec.md#locked-notes)).

## ChatGPT / OpenAI

ChatGPT's connector system and the OpenAI Agents SDK both speak MCP. Local stdio needs a bridge; ChatGPT's custom MCP servers connect to the HTTP endpoint through an OAuth gateway, such as [Cloudflare Access](#behind-cloudflare-access-chatgpt). Once connected, paste `prompts/agent-instructions.md` into Custom Instructions.

## Anything else

- Any MCP-over-stdio client: point it at `big-brain-mcp --vault <dir>`.
- No MCP support at all? The CLI is scriptable (`big-brain search --json`, `big-brain tasks --json`) and the vault is just markdown, so even a plain shell tool loop can use it.

## Errors and shutdown

A tool that can't do what was asked returns an MCP tool error (`isError: true`) with the reason, including `read_note` and `note_links` for a note that doesn't exist, so clients don't have to parse prose to spot a failure. (Authentication, body, and transport problems on the HTTP server are HTTP errors instead.)

With [auto-push](vault-spec.md#auto-commit) on, both servers push in the background. On Ctrl-C or SIGTERM to the server process (and, for stdio, when the client closes the connection) they wait up to 10 seconds for a queued push before exiting; the HTTP server starts that wait once open requests finish. Anything still unpushed goes out with the next successful push. The `big-brain mcp` / `mcp-http` wrappers exit nonzero if the server is killed by a signal.

## Multiple vaults

Register the server twice with different names and `--vault` paths (e.g. `brain-personal`, `brain-work`).

## Sanity check

```bash
big-brain-mcp --vault ~/brain
# then paste: {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"0"}}}
```

You should get an `initialize` result naming the server `big-brain`. Ctrl-C to exit.
