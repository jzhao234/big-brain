#!/usr/bin/env node
import { Command } from "commander";
import { resolveVault } from "../core/config.js";
import { settlePushes } from "../core/git.js";
import { Vault } from "../core/vault.js";
import { createRemoteMcpApp, type RemoteMcpOptions } from "./http-server.js";

interface HttpCliOptions {
  vault?: string;
  host: string;
  port: string;
  allowedHosts?: string;
  allowedOrigins?: string;
  auth: string;
  accessTeamDomain?: string;
  accessAud?: string;
  ui?: boolean;
  readOnly?: boolean;
  scope?: string;
}

const program = new Command()
  .name("big-brain-mcp-http")
  .description("Run Big Brain as an authenticated Streamable HTTP MCP server")
  .option("--vault <dir>", "vault directory (default: BIG_BRAIN_VAULT or nearest config)")
  .option("--host <host>", "listen address", process.env.BIG_BRAIN_MCP_HOST ?? "127.0.0.1")
  .option("--port <port>", "listen port", process.env.BIG_BRAIN_MCP_PORT ?? "3333")
  .option(
    "--allowed-hosts <hosts>",
    "comma-separated Host header allowlist",
    process.env.BIG_BRAIN_MCP_ALLOWED_HOSTS,
  )
  .option(
    "--allowed-origins <origins>",
    "comma-separated browser Origin allowlist (requests without Origin are always allowed)",
    process.env.BIG_BRAIN_MCP_ALLOWED_ORIGINS,
  )
  .option(
    "--auth <mode>",
    "token (BIG_BRAIN_MCP_TOKEN) or cloudflare-access",
    process.env.BIG_BRAIN_MCP_AUTH ?? "token",
  )
  .option(
    "--access-team-domain <domain>",
    "Cloudflare Access team name or domain, e.g. myteam.cloudflareaccess.com",
    process.env.BIG_BRAIN_MCP_ACCESS_TEAM_DOMAIN,
  )
  .option(
    "--access-aud <tag>",
    "Cloudflare Access application AUD tag",
    process.env.BIG_BRAIN_MCP_ACCESS_AUD,
  )
  .option("--ui", "also serve the read-only web UI at / (needs --auth cloudflare-access)")
  .option("--read-only", "serve only the tools that read; refuse every write")
  .option(
    "--scope <name>",
    "serve only this scope from brain.config.json, at /mcp (and the UI), behind this server's own sign-in",
  )
  .parse();

const options = program.opts<HttpCliOptions>();
const port = Number(options.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`Invalid --port: ${options.port}`);
  process.exit(1);
}

let auth: Pick<RemoteMcpOptions, "token" | "cloudflareAccess">;
if (options.auth === "token") {
  auth = { token: process.env.BIG_BRAIN_MCP_TOKEN ?? "" };
} else if (options.auth === "cloudflare-access") {
  if (!options.accessTeamDomain || !options.accessAud) {
    console.error("--auth cloudflare-access needs --access-team-domain and --access-aud");
    process.exit(1);
  }
  auth = {
    cloudflareAccess: { teamDomain: options.accessTeamDomain, audience: options.accessAud },
  };
} else {
  console.error(`Invalid --auth: ${options.auth} (want token or cloudflare-access)`);
  process.exit(1);
}
const splitList = (value?: string) =>
  value
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean);
const allowedHosts = splitList(options.allowedHosts);
const allowedOrigins = splitList(options.allowedOrigins);

try {
  const dir = resolveVault(options.vault);
  const vault = Vault.open(dir, { scope: options.scope, readOnly: options.readOnly });
  const app = createRemoteMcpApp(vault, {
    ...auth,
    host: options.host,
    allowedHosts,
    allowedOrigins,
    ui: options.ui,
  });
  const listener = app.listen(port, options.host, (error?: Error) => {
    if (error) {
      console.error(error.message);
      return process.exit(1);
    }
    console.error(
      `big-brain remote MCP: http://${options.host}:${port}/mcp (auth: ${options.auth})`,
    );
    if (vault.scope !== undefined) {
      console.error(`scope ${vault.scope} only: ${(vault.include ?? []).join(", ")}`);
    } else {
      for (const name of Object.keys(vault.config.scopes)) {
        console.error(`scope ${name}: http://${options.host}:${port}/mcp/${name}`);
      }
    }
    if (options.readOnly) console.error("read-only: write tools are not offered");
    if (options.ui) console.error(`web UI: http://${options.host}:${port}/`);
    console.error(`vault at ${dir} (${vault.notes().length} notes)`);
  });

  // Let a queued auto-push (which lives only in this process) finish, briefly.
  const shutdown = () =>
    listener.close(() => void settlePushes(10_000).finally(() => process.exit(0)));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
