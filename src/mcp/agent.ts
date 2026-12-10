/**
 * Which assistant is calling, as a short name for git's committer field, so
 * the vault's history shows which assistant made each change.
 */

/** MCP client names (clientInfo.name) of well-known assistants. */
const KNOWN: Record<string, string> = {
  "claude-code": "Claude Code",
  "claude-ai": "Claude",
  "codex-mcp-client": "Codex",
  "openai-mcp": "ChatGPT",
  "gemini-cli-mcp-client": "Gemini CLI",
  "cursor-vscode": "Cursor",
};

/** A friendly name for an MCP client, from its clientInfo name and title. */
export function agentName(name?: string, title?: string): string | undefined {
  const key = (name ?? "").trim().toLowerCase();
  if (Object.hasOwn(KNOWN, key)) return KNOWN[key];
  return plain(title) ?? plain(name);
}

/**
 * The calling client of a stateless HTTP request, which carries no
 * clientInfo: the first product of its User-Agent ("openai-mcp/1.0.0").
 */
export function agentFromUserAgent(userAgent: string | undefined): string | undefined {
  return agentName(userAgent?.trim().split(/[\s/]/)[0]);
}

/** A short plain label: git refuses names that are only punctuation. */
function plain(s: string | undefined): string | undefined {
  const out = (s ?? "")
    .replace(/[^\p{L}\p{N} ._()+-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
    .trim();
  return /[\p{L}\p{N}]/u.test(out) ? out : undefined;
}
