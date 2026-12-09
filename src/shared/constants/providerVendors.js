// Vendor grouping + ranking for the Providers page "By vendor" view.
//
// The registry lists one entry per *endpoint*, so a single vendor can appear
// half a dozen times (OpenAI is codex + openai + azure; Google is eight
// entries). That is accurate but unreadable — the grid becomes 100+ flat cards
// and the same logo shows up in three different sections because Codex is
// OAuth while the OpenAI API is an API key.
//
// VENDORS collapses those endpoints onto one card. RANK_ORDER is the order
// the cards appear in.
//
// MAINTENANCE: both tables are hand-maintained. A new registry entry that
// belongs to an existing vendor must be added to its `routes` or it renders as
// its own card, and a card missing from RANK_ORDER sorts after the ranked ones.
// Only LLM endpoints belong here: TTS, search and other media endpoints live on
// the Media Providers pages.
// `tests/unit/provider-vendors.test.js` fails on ids that no longer exist.

// One entry per vendor. `routes` is [registryId, shortLabel] in display order;
// the first three fit on the card and the rest go behind a "+N" expander, so
// list the endpoint people reach for first.
export const VENDORS = [
  { id: "openai", name: "OpenAI", icon: "openai", color: "#000000", routes: [["codex", "Codex"], ["openai", "API"], ["azure", "Azure"]] },
  { id: "anthropic", name: "Anthropic", icon: "anthropic", color: "#D97757", routes: [["claude", "Claude Code"], ["anthropic", "API"]] },
  { id: "google", name: "Google", icon: "gemini", color: "#4285F4", routes: [["antigravity", "Antigravity"], ["gemini", "API"], ["vertex", "Vertex"], ["vertex-partner", "Partner"]] },
  { id: "xai", name: "xAI", icon: "xai", color: "#000000", routes: [["grok-cli", "Grok CLI"], ["xai", "API"], ["grok-web", "Web"]] },
  { id: "zai", name: "Z.ai / GLM", icon: "glm", color: "#3B82F6", routes: [["glm", "Coding Plan"], ["glm-cn", "API (CN)"]] },
  { id: "moonshot", name: "Moonshot", icon: "kimi", color: "#000000", routes: [["kimi", "Kimi"], ["kimchi", "Kimchi"]] },
  { id: "minimax", name: "MiniMax", icon: "minimax", color: "#F23F5D", routes: [["minimax", "Coding"], ["minimax-cn", "API (CN)"]] },
  { id: "ollama", name: "Ollama", icon: "ollama", color: "#000000", routes: [["ollama", "Cloud"], ["ollama-local", "Local"]] },
  { id: "opencode", name: "OpenCode", icon: "opencode", color: "#000000", routes: [["opencode", "Free"], ["opencode-go", "Go"]] },
  { id: "cline", name: "Cline", icon: "cline", color: "#4B5563", routes: [["cline", "OAuth"], ["clinepass", "ClinePass"]] },
];

// Karim's ranking (2026-12-08): Anthropic, Google, OpenAI, then the order of
// the mypriors.com/subsidies value-per-dollar table for the vendors we carry.
// Keys are card ids: a vendor id for a grouped card, else the registry id.
// The second block isn't on that table, by rough popularity.
export const RANK_ORDER = [
  "anthropic", "google", "openai",
  "xai", "cursor", "moonshot", "minimax", "ollama", "zai", "opencode", "commandcode",
  // Not on the table
  "github", "kiro", "cloudflare-ai", "vercel-token-pass", "perplexity-web",
  "cline", "kilocode", "qoder",
];

const RANK = new Map(RANK_ORDER.map((id, i) => [id, i]));

// Position in the grid, lower first. Anything unranked goes after the list.
export const UNRANKED = RANK_ORDER.length;
export const rankOf = (id) => RANK.get(id) ?? UNRANKED;

// User-added endpoints (which replace the removed plain OpenAI-compatible
// providers) land right after OpenAI.
export const CUSTOM_ENDPOINT_RANK = rankOf("openai") + 0.5;

// registryId -> vendor, for "is this endpoint already on a vendor card?"
export const VENDOR_BY_ROUTE = Object.fromEntries(
  VENDORS.flatMap((v) => v.routes.map(([id]) => [id, v])),
);
