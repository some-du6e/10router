// What a key's holder may see: the per-key setting, applied by the server to
// GET /v1/key and to refusals, and the defaults (new dashboard keys start
// with less; keys made before the setting keep showing everything).
// Runs the real routes against a throwaway database.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-holder-view-"));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDir;
delete global._dbAdapter;

vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "machine-test-0001" }));

const db = await import("@/lib/db/index.js");
const { getAdapter } = await import("@/lib/db/driver.js");
const { GET: getOwnKey } = await import("@/app/api/v1/key/route.js");
const { POST: postKey } = await import("@/app/api/keys/route.js");
const { PUT: putKey } = await import("@/app/api/keys/[id]/route.js");
const { checkApiKeyLimits, checkApiKeyExpiry } = await import("@/sse/services/keyLimits.js");
const view = await import("@/shared/utils/keyHolderView.js");

const MACHINE = "machine-test-0001";
const PRICED = { provider: "testprov", model: "m1" };
const params = (id) => ({ params: Promise.resolve({ id }) });

async function newKey(name, update = {}) {
  const created = await db.createApiKey(name, MACHINE);
  if (Object.keys(update).length) await db.updateApiKey(created.id, update);
  return db.getApiKeyById(created.id);
}
async function spend(key, usd) {
  await db.saveRequestUsage({ ...PRICED, apiKey: key.key, tokens: { prompt_tokens: Math.round(usd * 1_000_000), completion_tokens: 0 } });
}
async function ownKey(key) {
  const res = await getOwnKey(new Request("http://localhost/v1/key", { headers: { Authorization: `Bearer ${key.key}` } }));
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, data: JSON.parse(text).data };
}
const create = (body) => postKey(new Request("http://localhost/api/keys", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
const put = (id, body) => putKey(new Request(`http://localhost/api/keys/${id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), params(id));

beforeAll(async () => {
  await getAdapter();
  await db.updatePricing({ [PRICED.provider]: { [PRICED.model]: { input: 1, output: 1 } } });
});

afterAll(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("GET /v1/key follows the key's holder view", () => {
  it("shows everything for a key with no setting, as before it existed", async () => {
    const key = await newKey("old-key", { budgetUsd: 100, allowedModels: ["claude-opus-5-5"], expiresAt: "2030-01-01T00:00:00.000Z" });
    expect(key.holderView).toBeNull();
    await spend(key, 40);
    const { data } = await ownKey(key);
    expect(data).toMatchObject({ name: "old-key", limit: 100, budget_exhausted: false, requests: 1, expires_at: "2030-01-01T00:00:00.000Z" });
    expect(data.usage).toBeCloseTo(40, 6);
    expect(data).toHaveProperty("last_used_at");
    expect(data.holder_view).toEqual({ budget: "dollars", hidden: [] });
  });

  it("percent: no dollar figure anywhere, a fraction and a status instead", async () => {
    const key = await newKey("pct", { budgetUsd: 500, holderView: { budget: "percent", hide: [] } });
    await spend(key, 460);
    const { data, text } = await ownKey(key);
    for (const f of ["limit", "usage", "limit_remaining", "lifetime_usage"]) expect(data).not.toHaveProperty(f);
    expect(data.limit_used_fraction).toBeCloseTo(0.92, 3);
    expect(data.budget_status).toBe("low");
    expect(text).not.toMatch(/460|500/);
  });

  it("status: one word, no fraction", async () => {
    const key = await newKey("status", { budgetUsd: 50, holderView: { budget: "status", hide: [] } });
    await spend(key, 60);
    const { data } = await ownKey(key);
    expect(data.budget_status).toBe("exhausted");
    expect(data).not.toHaveProperty("limit_used_fraction");
    expect(data).not.toHaveProperty("limit");
  });

  it("status says uncapped for a key with no budget, so a missing limit doesn't read as one", async () => {
    const key = await newKey("status-uncapped", { holderView: { budget: "status", hide: [] } });
    const { data } = await ownKey(key);
    expect(data.budget_status).toBe("uncapped");
  });

  it("hidden: only whether it's used up, which a refused request says anyway", async () => {
    const key = await newKey("hidden", { budgetUsd: 5, holderView: { budget: "hidden", hide: [] } });
    await spend(key, 6);
    const { data } = await ownKey(key);
    expect(data).not.toHaveProperty("budget_status");
    expect(data).not.toHaveProperty("limit");
    expect(data.budget_exhausted).toBe(true);
  });

  it("drops each hidden part's fields, but keeps allowed_models for setup", async () => {
    const key = await newKey("all-off", {
      budgetUsd: 10, allowedModels: ["claude-opus-5-5"], expiresAt: "2030-01-01T00:00:00.000Z",
      holderView: { budget: "dollars", hide: [...view.HOLDER_PARTS] },
    });
    await spend(key, 1);
    const { data, text } = await ownKey(key);
    for (const f of ["name", "requests", "last_used_at", "expires_at"]) expect(data).not.toHaveProperty(f);
    expect(text).not.toContain("all-off");
    expect(data.allowed_models).toEqual(["claude-opus-5-5"]);
    expect(data.holder_view.hidden).toEqual([...view.HOLDER_PARTS]);
  });
});

describe("refusals follow the holder view", () => {
  it("a used-up budget names the dollars only when the holder sees dollars", async () => {
    const shown = await newKey("refuse-dollars", { budgetUsd: 5 });
    await spend(shown, 6);
    const a = await (await checkApiKeyLimits(shown.key, { model: "openai/gpt-a" })).json();
    expect(a.error.message).toContain("$6.00 of its $5.00");

    const hidden = await newKey("refuse-pct", { budgetUsd: 5, holderView: { budget: "percent", hide: [] } });
    await spend(hidden, 6);
    const b = await (await checkApiKeyLimits(hidden.key, { model: "openai/gpt-a" })).json();
    expect(b.error.message).toMatch(/budget is used up/);
    expect(b.error.message).not.toMatch(/\$\d/);
  });

  it("an expired key's refusal leaves out the date when the expiry is hidden", async () => {
    const key = await newKey("refuse-expiry", { expiresAt: "2020-01-01T00:00:00.000Z", holderView: { budget: "dollars", hide: ["expiry"] } });
    const body = await (await checkApiKeyExpiry(key.key)).json();
    expect(body.error.message).toMatch(/expired/);
    expect(body.error.message).not.toContain("2020");
    const open = await newKey("refuse-expiry-shown", { expiresAt: "2020-01-01T00:00:00.000Z" });
    expect((await (await checkApiKeyExpiry(open.key)).json()).error.message).toContain("2020-01-01");
  });
});

describe("keys API", () => {
  it("a key made in the dashboard starts with the new-key default", async () => {
    const res = await create({ name: "fresh", allowedModels: ["claude-sonnet-5-5"] });
    expect(res.status).toBe(201);
    const { id } = await res.json();
    const key = await db.getApiKeyById(id);
    expect(key.holderView).toEqual(view.NEW_KEY_VIEW);
    expect(key.allowedModels).toEqual(["claude-sonnet-5-5"]);
    const { data } = await ownKey(key);
    expect(data).not.toHaveProperty("requests");
    expect(data).not.toHaveProperty("last_used_at");
    expect(data.name).toBe("fresh");
  });

  it("takes limits and a holder view on create", async () => {
    const res = await create({ name: "with-limits", budgetUsd: "25", expiresAt: "2031-06-01", allowedModels: null, holderView: { budget: "status", hide: ["name"] } });
    const key = await db.getApiKeyById((await res.json()).id);
    expect(key).toMatchObject({ budgetUsd: 25, allowedModels: null, expiresAt: "2031-06-01T00:00:00.000Z", holderView: { budget: "status", hide: ["name"] } });
  });

  it.each([
    [{ name: "x", holderView: { budget: "pounds", hide: [] } }, /holderView.budget/],
    [{ name: "x", holderView: { budget: "dollars", hide: ["password"] } }, /holderView.hide/],
    [{ name: "x", holderView: "dollars" }, /holderView must be/],
    [{ name: "x", budgetUsd: -1 }, /non-negative/],
    [{ name: "x", resetSpend: true }, /resetSpend/],
  ])("refuses a bad create: %j", async (body, why) => {
    const res = await create(body);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(why);
  });

  it("updates and clears the holder view, and leaves it alone when not sent", async () => {
    const key = await newKey("edit-view");
    const set = await (await put(key.id, { holderView: { budget: "percent", hide: ["requests", "requests", "name"] } })).json();
    expect(set.key.holderView).toEqual({ budget: "percent", hide: ["name", "requests"] });
    const untouched = await (await put(key.id, { budgetUsd: 3 })).json();
    expect(untouched.key.holderView).toEqual({ budget: "percent", hide: ["name", "requests"] });
    const cleared = await (await put(key.id, { holderView: null })).json();
    expect(cleared.key.holderView).toBeNull();
  });

  it("a stored value that isn't a setting reads as none (shows everything)", async () => {
    const key = await newKey("garbage-view");
    (await getAdapter()).run("UPDATE apiKeys SET holderView = ? WHERE id = ?", ['{"budget":"nope"}', key.id]);
    expect((await db.getApiKeyById(key.id)).holderView).toBeNull();
  });
});

describe("filterKeyBody", () => {
  it("rounds the fraction and gives null for a key without a budget", () => {
    expect(view.filterKeyBody({ limit: 3, usage: 1 }, { budget: "percent", hide: [] }).limit_used_fraction).toBe(0.333);
    expect(view.filterKeyBody({ limit: null, usage: 1 }, { budget: "percent", hide: [] })).toMatchObject({ limit_used_fraction: null, budget_status: "uncapped" });
  });

  it("summarises a setting in words", () => {
    expect(view.viewSummary(view.NEW_KEY_VIEW)).toBe("Dollars, with the key name, expiry date and allowed models");
    expect(view.viewSummary({ budget: "status", hide: [...view.HOLDER_PARTS] })).toBe("Status, nothing else");
  });
});
