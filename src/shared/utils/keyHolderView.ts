// What the person holding a client API key may see about it: on the /key
// page, in GET /v1/key, and in the error a refused request gets. The owner
// sets it per key in the dashboard. The server applies it (filterKeyBody), so
// a hidden value never leaves the router; hiding it only on the page would be
// undone by one curl. See docs/API_KEY_BUDGETS.md, "What the key holder sees".

export const BUDGET_LEVELS = ["dollars", "percent", "status", "hidden"] as const;
export type BudgetLevel = (typeof BUDGET_LEVELS)[number];

export const HOLDER_PARTS = ["name", "low_warning", "requests", "last_used", "expiry", "models"] as const;
export type HolderPart = (typeof HOLDER_PARTS)[number];

export interface HolderView {
  budget: BudgetLevel;
  hide: HolderPart[];
}

export const BUDGET_INFO: Record<BudgetLevel, { label: string; sample: string; hint: string }> = {
  dollars: { label: "Dollars", sample: "$38.40 left of $500.00", hint: "Dollars left and spent, the total budget and the percentage." },
  percent: { label: "Percent", sample: "8% left", hint: "The percentage left and the bar, never a dollar amount." },
  status: { label: "Status", sample: "Running low", hint: "One word: Plenty left, Running low or Used up." },
  hidden: { label: "Hidden", sample: "nothing about the budget", hint: "No budget at all. Once it's used up the page says so, since every request is refused anyway." },
};

// `fields` are what the server drops from GET /v1/key when the part is off.
// The warning and the Models tile are layout only: allowed_models stays,
// since GET /v1/models lists the same models to the key anyway and the
// Claude Code setup needs them to pin its model slots.
export const PART_INFO: Record<HolderPart, { label: string; hint: string; fields: string[]; needs?: BudgetLevel[] }> = {
  name: { label: "Key name", hint: "The name you gave the key. Off, the page says \"Your key\".", fields: ["name"] },
  low_warning: { label: "Running-low warning", hint: "The note once 80% of the budget is spent.", fields: [], needs: ["dollars", "percent"] },
  requests: { label: "Request count", hint: "How many requests the key has made.", fields: ["requests"] },
  last_used: { label: "Last used", hint: "When the key last made a request.", fields: ["last_used_at"] },
  expiry: { label: "Expiry date", hint: "When the key stops working.", fields: ["expires_at"] },
  models: { label: "Allowed models", hint: "The Models tile. Setup steps still name the models, since apps need them.", fields: [] },
};

// New keys start with this. A key made before the setting existed has none
// saved (null) and shows everything, so nothing reading its GET /v1/key
// loses a field.
export const NEW_KEY_VIEW: HolderView = { budget: "dollars", hide: ["low_warning", "requests", "last_used"] };
export const LEGACY_KEY_VIEW: HolderView = { budget: "dollars", hide: [] };

// BudgetBar turns amber here.
export const LOW_AT = 0.8;

/** The saved setting, or what a key without one shows. */
export function effectiveView(saved: HolderView | null | undefined): HolderView {
  return saved ? { budget: saved.budget, hide: [...saved.hide] } : { ...LEGACY_KEY_VIEW, hide: [] };
}

export function sameView(a: HolderView, b: HolderView): boolean {
  return a.budget === b.budget && [...a.hide].sort().join() === [...b.hide].sort().join();
}

export function partApplies(part: HolderPart, budget: BudgetLevel): boolean {
  const needs = PART_INFO[part].needs;
  return !needs || needs.includes(budget);
}

/**
 * Read a stored or submitted setting. Returns null for anything that isn't
 * one, so a bad stored value falls back to showing everything, as before
 * the setting existed.
 */
export function parseHolderView(value: unknown): HolderView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as { budget?: unknown; hide?: unknown };
  if (typeof v.budget !== "string" || !(BUDGET_LEVELS as readonly string[]).includes(v.budget)) return null;
  if (!Array.isArray(v.hide)) return null;
  const hide = HOLDER_PARTS.filter((p) => (v.hide as unknown[]).includes(p));
  return { budget: v.budget as BudgetLevel, hide };
}

/** Validate a holderView field from an API body: null clears it (shows everything). */
export function holderViewInputError(value: unknown): string | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "holderView must be an object, or null to show everything";
  const v = value as { budget?: unknown; hide?: unknown };
  if (typeof v.budget !== "string" || !(BUDGET_LEVELS as readonly string[]).includes(v.budget)) {
    return `holderView.budget must be one of ${BUDGET_LEVELS.join(", ")}`;
  }
  if (!Array.isArray(v.hide) || v.hide.some((p) => typeof p !== "string" || !(HOLDER_PARTS as readonly string[]).includes(p))) {
    return `holderView.hide must be a list of ${HOLDER_PARTS.join(", ")}`;
  }
  return null;
}

export type BudgetStatus = "uncapped" | "exhausted" | "low" | "ok";

interface BudgetFields {
  limit?: number | null;
  usage?: number | null;
  budget_exhausted?: boolean;
}

export function budgetStatus(d: BudgetFields): BudgetStatus {
  if (d.limit === null || d.limit === undefined) return "uncapped";
  if (d.budget_exhausted) return "exhausted";
  return d.limit > 0 && (Number(d.usage) || 0) / d.limit >= LOW_AT ? "low" : "ok";
}

const DOLLAR_FIELDS = ["limit", "usage", "limit_remaining", "lifetime_usage"];

/**
 * GET /v1/key's `data` as the holder may see it. Every answer says which
 * setting applied (`holder_view`). With the budget not in dollars, the dollar
 * fields are dropped and `budget_status` says what's left in words, so an
 * OpenRouter-style client never reads a missing `limit` as "no budget";
 * `hidden` keeps only `budget_exhausted`, which a refused request reveals anyway.
 */
export function filterKeyBody(data: Record<string, unknown>, view: HolderView): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data, holder_view: { budget: view.budget, hidden: [...view.hide] } };
  for (const part of view.hide) for (const f of PART_INFO[part].fields) delete out[f];
  if (view.budget !== "dollars") {
    const status = budgetStatus(data as BudgetFields);
    const limit = data.limit as number | null | undefined;
    const usage = Number(data.usage) || 0;
    for (const f of DOLLAR_FIELDS) delete out[f];
    if (view.budget !== "hidden") out.budget_status = status;
    if (view.budget === "percent") out.limit_used_fraction = limit ? Math.round((usage / limit) * 1000) / 1000 : null;
  }
  return out;
}

/** "Dollars, with the key name, expiry date and allowed models" */
export function viewSummary(view: HolderView): string {
  const shown = HOLDER_PARTS
    .filter((p) => !view.hide.includes(p) && partApplies(p, view.budget))
    .map((p) => PART_INFO[p].label.toLowerCase());
  const list = shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown[0];
  return `${BUDGET_INFO[view.budget].label}${list ? `, with the ${list}` : ", nothing else"}`;
}
