#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolveVault } from "../core/config.js";
import { settlePushes } from "../core/git.js";
import { Vault } from "../core/vault.js";
import { buildServer } from "./server.js";

/** How long shutdown waits for a queued auto-push before exiting anyway. */
const SHUTDOWN_PUSH_WAIT_MS = 10_000;

interface Args {
  vault?: string;
  scope?: string;
  readOnly?: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = {};
  // A flag missing its value (`--scope $EMPTY`) must not fall back to the
  // whole vault.
  const value = (flag: string, given: string | undefined): string => {
    if (given === undefined || given === "" || given.startsWith("-")) {
      console.error(`big-brain-mcp: ${flag} needs a value`);
      process.exit(2);
    }
    return given;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--vault" || a === "-v") out.vault = value(a, argv[++i]);
    else if (a?.startsWith("--vault=")) out.vault = value("--vault", a.slice("--vault=".length));
    else if (a === "--scope") out.scope = value(a, argv[++i]);
    else if (a?.startsWith("--scope=")) out.scope = value("--scope", a.slice("--scope=".length));
    else if (a === "--read-only") out.readOnly = true;
    else if (a === "--help" || a === "-h") {
      console.error(
        "Usage: big-brain-mcp [--vault <dir>] [--scope <name>] [--read-only]  (or set BIG_BRAIN_VAULT)",
      );
      process.exit(0);
    } else {
      // An unknown flag must not be ignored: a mistyped --read-only would
      // otherwise serve every write tool.
      console.error(`big-brain-mcp: unknown argument ${a}`);
      process.exit(2);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const dir = resolveVault(args.vault);
  const vault = Vault.open(dir, { scope: args.scope, readOnly: args.readOnly });
  const server = buildServer(vault);
  // stdout is the MCP transport; all human output must go to stderr.
  const limits = [
    vault.scope ? `scope ${vault.scope}` : "",
    vault.readOnly ? "read-only" : "",
  ].filter(Boolean);
  console.error(
    `big-brain MCP server: vault at ${dir} (${vault.notes().length} notes${limits.length > 0 ? `; ${limits.join(", ")}` : ""})`,
  );
  await server.connect(new StdioServerTransport());
  // A push queued behind a running one lives only in this process: give it a
  // bounded chance to finish when the client disconnects or stops the server.
  const shutdown = () => {
    void settlePushes(SHUTDOWN_PUSH_WAIT_MS).finally(() => process.exit(0));
  };
  process.stdin.on("end", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
