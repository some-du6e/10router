import { CLAUDE_BLOCK } from "open-sse/translator/schema/index.js";

// Anthropic's web_search refuses a request whose allowed_domains or
// blocked_domains names a site its crawler can't reach, with a 400 like:
//   The following domains are not accessible to our user agent: ['reddit.com'].
// Claude Code fills allowed_domains from the model's own WebSearch call, so the
// same conversation keeps sending it. The domains are named in the message, so
// the request can be retried once without them.
const NOT_ACCESSIBLE = /following domains are not accessible to our user agent:\s*\[([^\]]*)\]/i;

type Tool = { type?: string; allowed_domains?: unknown; blocked_domains?: unknown; [key: string]: unknown };
type Body = { tools?: unknown; [key: string]: unknown };

/** The domains a web_search 400 names as unreachable, lowercased, or [] when it isn't one. */
export function unreachableSearchDomains(status: unknown, error: unknown): string[] {
  if (status !== 400) return [];
  const text = typeof error === "string" ? error : (() => { try { return JSON.stringify(error); } catch { return ""; } })();
  const match = NOT_ACCESSIBLE.exec(text || "");
  if (!match) return [];
  // The list may arrive JSON-escaped inside the error body (\"x.com\").
  return [...match[1].replace(/\\/g, "").matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1].trim().toLowerCase()).filter(Boolean);
}

const bare = (domain: unknown) => (typeof domain === "string" ? domain.trim().toLowerCase().replace(/^-+/, "") : "");

/**
 * The body with those domains taken out of every web_search tool's domain
 * lists, or null when no list held one. A list left empty is dropped, since
 * the API refuses an empty allowed_domains.
 */
export function withoutSearchDomains(body: Body, domains: string[]): Body | null {
  if (!domains.length || !Array.isArray(body?.tools)) return null;
  const drop = new Set(domains);
  let changed = false;
  const tools = (body.tools as Tool[]).map((tool) => {
    if (tool?.type !== CLAUDE_BLOCK.WEB_SEARCH_TOOL) return tool;
    let next = tool;
    for (const key of ["allowed_domains", "blocked_domains"] as const) {
      const list = next[key];
      if (!Array.isArray(list)) continue;
      const kept = list.filter((d) => !drop.has(bare(d)));
      if (kept.length === list.length) continue;
      changed = true;
      next = { ...next };
      if (kept.length) next[key] = kept;
      else delete next[key];
    }
    return next;
  });
  return changed ? { ...body, tools } : null;
}
