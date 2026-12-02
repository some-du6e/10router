// What the key models field offers: combos, then the models of the active
// connections, listed by bare id. A bare id on a key's allowlist allows that
// model from every provider serving it, and keeps them all in its auto combo
// (keepAllowedComboMembers in src/sse/services/keyLimits.js), so the field
// never adds provider-prefixed ids. See docs/API_KEY_BUDGETS.md.

export interface CatalogGroup {
  name: string;
  models: string[];
}

export interface ModelCatalog {
  combos: string[];
  groups: CatalogGroup[];
}

interface Connection {
  provider?: string;
  isActive?: boolean;
}

interface CatalogModel {
  id?: string;
  hidden?: boolean;
  kind?: string;
  type?: string;
}

interface CustomModel {
  id?: string;
  providerAlias?: string;
  kind?: string;
  type?: string;
}

// The same id spelled `claude-opus-5.5` or `Claude-Opus-5-5` is one model.
const looseKey = (id: string) => id.toLowerCase().replace(/\./g, "-");

const isLlm = (m: { kind?: string; type?: string }) => !(m.kind || m.type) || (m.kind || m.type) === "llm";

// Families spelled in capitals.
const ACRONYMS = new Set(["gpt", "glm", "llm"]);

/** "claude-opus-5-5" → "Claude", "gpt-5.5-mini" → "GPT", "o3" → "Other". */
export function modelFamily(id: string): string {
  const head = id.split(/[-_/:]/)[0].toLowerCase();
  if (!/^[a-z]{2,}/.test(head)) return "Other";
  const word = head.replace(/[0-9.]+$/, "");
  if (ACRONYMS.has(word)) return word.toUpperCase();
  return word[0].toUpperCase() + word.slice(1);
}

/**
 * The picker's catalog. `providerModels` is the static model list for a
 * provider id (getModelsByProviderId), `aliasOf` its routing alias.
 */
export function buildModelCatalog({ connections, combos, customModels, providerModels, aliasOf }: {
  connections: Connection[];
  combos: { name?: string }[];
  customModels: CustomModel[];
  providerModels: (providerId: string) => CatalogModel[];
  aliasOf: (providerId: string) => string;
}): ModelCatalog {
  const providers = [...new Set(connections.filter((c) => c.isActive !== false && c.provider).map((c) => c.provider as string))];
  const seen = new Map<string, string>();
  const add = (id: string | undefined) => {
    if (!id || typeof id !== "string") return;
    // A bare id only: a path-style upstream id (`anthropic/claude-x`) lists under its last segment.
    const bare = id.slice(id.lastIndexOf("/") + 1);
    if (bare && !seen.has(looseKey(bare))) seen.set(looseKey(bare), bare);
  };
  for (const p of providers) {
    for (const m of providerModels(p)) if (!m?.hidden && isLlm(m)) add(m.id);
  }
  const aliases = new Set(providers.map(aliasOf));
  for (const m of customModels) if (m?.providerAlias && aliases.has(m.providerAlias) && isLlm(m)) add(m.id);

  const byFamily = new Map<string, string[]>();
  for (const id of [...seen.values()].sort((a, b) => a.localeCompare(b))) {
    const f = modelFamily(id);
    if (!byFamily.has(f)) byFamily.set(f, []);
    byFamily.get(f)!.push(id);
  }
  const groups = [...byFamily.entries()]
    .sort(([a], [b]) => (a === "Other" ? 1 : b === "Other" ? -1 : a.localeCompare(b)))
    .map(([name, models]) => ({ name, models }));
  const comboNames = combos.map((c) => c?.name).filter((n): n is string => typeof n === "string" && !!n);
  return { combos: comboNames, groups };
}

/** Every catalog id matching a search, in catalog order. */
export function catalogMatches(catalog: ModelCatalog, query: string): string[] {
  const q = query.trim().toLowerCase();
  const all = [...catalog.combos, ...catalog.groups.flatMap((g) => g.models)];
  return q ? all.filter((m) => m.toLowerCase().includes(q)) : all;
}

/** Add an id unless one spelled the same way, give or take case, is already there. */
export function addModel(list: string[], id: string): string[] {
  const v = id.trim();
  if (!v || list.some((m) => m.toLowerCase() === v.toLowerCase())) return list;
  return [...list, v];
}
