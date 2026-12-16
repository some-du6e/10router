import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}), { virtual: true });
vi.mock("@/lib/db/index.js", () => ({
  getNotificationChannelById: vi.fn(),
  getNotificationChannels: vi.fn(),
}));

import { EARLY_RESET_CONFIRM_MS, detectQuotaTransitions, getQuotaRemainingPercentage, quotaLabel } from "../../src/lib/notifications/quotaTransitions.js";
import { dispatchNotificationEvent, sendNotificationChannel } from "../../src/lib/notifications/index.js";
import { createPinnedLookup, notificationFetch } from "../../src/lib/notifications/http.js";
import { NOTIFICATION_EVENTS } from "../../src/lib/notifications/constants.js";
import { normalizeNotificationChannelInput, redactNotificationChannel } from "../../src/lib/notifications/validation.js";
import { buildSlackPayload, normalizeSlackLayout } from "../../src/lib/notifications/slackLayout.js";

describe("quota notification transitions", () => {
  it("does not alert on the first quota observation", () => {
    const result = detectQuotaTransitions(null, {
      quotas: { weekly: { used: 100, total: 100, resetAt: "2026-01-02T00:00:00Z" } },
    });

    expect(result.events).toEqual([]);
    expect(result.state.quotas.weekly.exhausted).toBe(true);
  });

  it("detects exhaustion and a later reset exactly once", () => {
    const available = detectQuotaTransitions(null, {
      quotas: { weekly: { used: 50, total: 100, resetAt: "2026-01-02T00:00:00Z" } },
    });
    const exhausted = detectQuotaTransitions(available.state, {
      quotas: { weekly: { used: 100, total: 100, resetAt: "2026-01-02T00:00:00Z" } },
    });
    const stillExhausted = detectQuotaTransitions(exhausted.state, {
      quotas: { weekly: { used: 100, total: 100, resetAt: "2026-01-02T00:00:00Z" } },
    });
    const reset = detectQuotaTransitions(stillExhausted.state, {
      quotas: { weekly: { used: 0, total: 100, resetAt: "2026-01-09T00:00:00Z" } },
    });

    expect(exhausted.events).toEqual([expect.objectContaining({ type: NOTIFICATION_EVENTS.QUOTA_EXHAUSTED, quotaName: "weekly" })]);
    expect(stillExhausted.events).toEqual([]);
    expect(reset.events).toEqual([expect.objectContaining({ type: NOTIFICATION_EVENTS.QUOTA_RESET, quotaName: "weekly" })]);
  });

  it("treats a quota the page shows as 0% as exhausted, and its refill as a reset", () => {
    const resetAt = "2026-12-02T05:26:51Z";
    const available = detectQuotaTransitions(null, { quotas: { gemini_session: { remainingPercentage: 40, resetAt } } });
    const nearlyOut = detectQuotaTransitions(available.state, { quotas: { gemini_session: { remainingPercentage: 0.27607332, resetAt } } });
    const refilled = detectQuotaTransitions(nearlyOut.state, { quotas: { gemini_session: { remainingPercentage: 96.6, resetAt } } });
    const low = detectQuotaTransitions(available.state, { quotas: { gemini_session: { remainingPercentage: 0.6, resetAt } } });

    expect(nearlyOut.events).toEqual([expect.objectContaining({ type: NOTIFICATION_EVENTS.QUOTA_EXHAUSTED, quotaName: "gemini_session" })]);
    expect(refilled.events).toEqual([expect.objectContaining({ type: NOTIFICATION_EVENTS.QUOTA_RESET, quotaName: "gemini_session" })]);
    expect(low.events).toEqual([]);
  });

  it("notifies Antigravity on its shared pools only, not once per model", () => {
    const resetAt = "2026-12-02T05:26:51Z";
    const usage = (pct) => ({ quotas: {
      "gemini-3-flash": { remainingPercentage: pct, resetAt },
      "gemini-2.5-flash": { remainingPercentage: pct, resetAt },
      gemini_session: { remainingPercentage: pct, resetAt },
      gemini_weekly: { remainingPercentage: 30, resetAt },
    } });
    const available = detectQuotaTransitions(null, usage(40), "antigravity");
    const out = detectQuotaTransitions(available.state, usage(0.27), "antigravity");

    expect(Object.keys(available.state.quotas).sort()).toEqual(["gemini_session", "gemini_weekly"]);
    expect(out.events.map((e) => e.quotaName)).toEqual(["gemini_session"]);
  });

  it("ignores a one-poll refill before the reset time, like Antigravity's fake fresh week", () => {
    const t0 = Date.parse("2026-12-05T15:50:00Z");
    const realReset = "2026-12-08T14:26:51Z";
    const pool = (pct, resetAt) => ({ quotas: { gemini_weekly: { remainingPercentage: pct, resetAt, displayName: "Gemini (Weekly)" } } });
    const available = detectQuotaTransitions(null, pool(30, realReset), "antigravity", t0);
    const out = detectQuotaTransitions(available.state, pool(0.08, realReset), "antigravity", t0 + 60_000);
    const fake = detectQuotaTransitions(out.state, pool(100, "2026-12-12T15:55:00Z"), "antigravity", t0 + 120_000);
    const back = detectQuotaTransitions(fake.state, pool(0.08, realReset), "antigravity", t0 + 180_000);

    expect(out.events.map((e) => e.type)).toEqual([NOTIFICATION_EVENTS.QUOTA_EXHAUSTED]);
    expect(fake.events).toEqual([]);
    expect(back.events).toEqual([]);
    expect(back.state.quotas.gemini_weekly.exhausted).toBe(true);
  });

  it("reports an early refill once it has held for the confirm window", () => {
    const t0 = Date.parse("2026-12-05T15:50:00Z");
    const pool = (pct) => ({ quotas: { weekly: { remainingPercentage: pct, resetAt: "2026-12-08T14:26:51Z" } } });
    const out = detectQuotaTransitions({ quotas: { weekly: { exhausted: false } } }, pool(0), "codex", t0);
    const first = detectQuotaTransitions(out.state, pool(100), "codex", t0 + 60_000);
    const held = detectQuotaTransitions(first.state, pool(100), "codex", t0 + 60_000 + EARLY_RESET_CONFIRM_MS);

    expect(first.events).toEqual([]);
    expect(held.events).toEqual([expect.objectContaining({ type: NOTIFICATION_EVENTS.QUOTA_RESET, quotaLabel: "Weekly" })]);
  });

  it("reports a refill at the reset time straight away", () => {
    const resetAt = "2026-12-05T16:00:00Z";
    const now = Date.parse(resetAt) + 30_000;
    const prev = { quotas: { "session (5h)": { exhausted: true, remainingPercentage: 0, resetAt } } };
    const reset = detectQuotaTransitions(prev, { quotas: { "session (5h)": { remainingPercentage: 100, resetAt: "2026-12-05T21:00:00Z" } } }, "claude", now);

    expect(reset.events).toEqual([expect.objectContaining({ type: NOTIFICATION_EVENTS.QUOTA_RESET, quotaLabel: "Session (5h)" })]);
  });

  it("keeps a quota's state through a poll that leaves it out", () => {
    const t0 = Date.parse("2026-12-05T15:50:00Z");
    const resetAt = "2026-12-08T14:26:51Z";
    const prev = { quotas: { gemini_weekly: { exhausted: true, remainingPercentage: 0, resetAt } } };
    const missing = detectQuotaTransitions(prev, { quotas: { "gemini-3-flash": { remainingPercentage: 50, resetAt } } }, "antigravity", t0);
    const reset = detectQuotaTransitions(missing.state, { quotas: { gemini_weekly: { remainingPercentage: 100, resetAt: "2026-12-15T14:26:51Z" } } }, "antigravity", Date.parse(resetAt) + 1000);

    expect(missing.state.quotas.gemini_weekly.exhausted).toBe(true);
    expect(reset.events).toEqual([expect.objectContaining({ type: NOTIFICATION_EVENTS.QUOTA_RESET, quotaName: "gemini_weekly" })]);
  });

  it("labels limits the way the quota page does", () => {
    expect(quotaLabel("gemini_weekly", { displayName: "Gemini (Weekly)" }, {}, "antigravity")).toBe("Gemini (Weekly)");
    expect(quotaLabel("session (5h)", {}, {}, "claude")).toBe("Session (5h)");
    expect(quotaLabel("session", {}, { plan: "plus" }, "codex")).toBe("5h");
    expect(quotaLabel("session", {}, { plan: "free" }, "codex")).toBe("Monthly");
  });

  it("normalizes the quota shapes used by providers", () => {
    expect(getQuotaRemainingPercentage({ remainingPercentage: 25 })).toBe(25);
    expect(getQuotaRemainingPercentage({ remaining: 25, total: 100 })).toBe(25);
    expect(getQuotaRemainingPercentage({ used: 75, total: 100 })).toBe(25);
    expect(getQuotaRemainingPercentage({ unlimited: true, used: 100, total: 100 })).toBeNull();
  });
});

describe("notification channels", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps stored secrets when an edit leaves the secret input blank", () => {
    const input = normalizeNotificationChannelInput({
      name: "Slack ops",
      type: "slack",
      events: [NOTIFICATION_EVENTS.QUOTA_RESET],
      config: { webhookUrl: "" },
    }, {
      name: "Slack ops",
      type: "slack",
      isActive: true,
      events: [NOTIFICATION_EVENTS.QUOTA_EXHAUSTED],
      config: { webhookUrl: "https://hooks.slack.com/services/secret" },
    });

    expect(input.config.webhookUrl).toBe("https://hooks.slack.com/services/secret");
    expect(redactNotificationChannel(input)).toMatchObject({
      config: {},
      configuredSecrets: { webhookUrl: true },
    });
  });

  it("redacts generic webhook headers and preserves them when left blank", () => {
    const input = normalizeNotificationChannelInput({
      name: "Deploy webhook",
      type: "webhook",
      events: [NOTIFICATION_EVENTS.QUOTA_EXHAUSTED],
      config: { url: "https://example.com/hook", headers: {} },
    }, {
      name: "Deploy webhook",
      type: "webhook",
      isActive: true,
      events: [NOTIFICATION_EVENTS.QUOTA_RESET],
      config: {
        url: "https://example.com/hook",
        headers: { "X-Webhook-Secret": "secret-value" },
      },
    });

    expect(input.config.headers).toEqual({ "X-Webhook-Secret": "secret-value" });
    expect(redactNotificationChannel(input)).toMatchObject({
      config: { url: "https://example.com/hook" },
      configuredSecrets: { headers: true },
    });
  });

  it("sends a Slack payload without following redirects", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: vi.fn() });
    await sendNotificationChannel({
      id: "slack-1",
      name: "Slack",
      type: "slack",
      config: { webhookUrl: "https://hooks.slack.com/services/test" },
    }, {
      type: NOTIFICATION_EVENTS.QUOTA_EXHAUSTED,
      provider: "codex",
      connectionName: "Main",
      quotaName: "weekly",
      remainingPercentage: 0,
    }, {
      fetch: fetchMock,
      assertDestination: vi.fn(),
    });

    expect(fetchMock).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({
      method: "POST",
      redirect: "manual",
      body: expect.stringContaining("Codex quota exhausted"),
    }));
  });

  it("normalizes bounded Slack field layouts and keeps dynamic templates", () => {
    const layout = normalizeSlackLayout({
      fields: [
        { id: "provider", label: "Service", value: "{{provider}}" },
        { id: "provider", label: "Account", value: "{{account}}" },
        { id: "empty", label: "", value: "ignored" },
      ],
    });

    expect(layout.fields).toEqual([
      { id: "provider", label: "Service", value: "{{provider}}" },
      { id: "provider-2", label: "Account", value: "{{account}}" },
    ]);
  });

  it("builds a Slack attachment using the saved field order", () => {
    const slackPayload = buildSlackPayload({
      config: {
        slackLayout: {
          fields: [
            { id: "account", label: "Routing account", value: "{{account}}" },
            { id: "provider", label: "Provider", value: "{{provider}}" },
          ],
        },
      },
    }, {
      title: "codex Quota exhausted",
    }, {
      event: NOTIFICATION_EVENTS.QUOTA_EXHAUSTED,
      provider: "codex",
      connection: { name: "Main" },
      quota: { name: "weekly", remainingPercentage: 0, resetAt: "2026-01-02T00:00:00Z" },
    });

    const fieldBlock = slackPayload.attachments[0].blocks.find((block) => block.fields);
    expect(fieldBlock.fields.map((field) => field.text)).toEqual([
      "*Routing account*\nMain",
      "*Provider*\nCodex",
    ]);
  });

  it("pins the validated destination address for the outbound request", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const dispatcher = { close };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const assertDestination = vi.fn().mockResolvedValue([{ address: "203.0.113.10", family: 4 }]);
    const createDispatcher = vi.fn().mockReturnValue(dispatcher);

    await notificationFetch("https://example.com/hook", {}, {
      fetch: fetchMock,
      assertDestination,
      createDispatcher,
    });

    expect(createDispatcher).toHaveBeenCalledWith({ address: "203.0.113.10", family: 4 });
    expect(fetchMock).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ dispatcher }));
    expect(close).toHaveBeenCalled();
  });

  it("returns the pinned address in the format requested by Undici", async () => {
    const address = { address: "203.0.113.10", family: 4 };
    const lookup = createPinnedLookup(address);

    await expect(new Promise((resolve, reject) => {
      lookup("example.com", { all: true }, (error, result) => error ? reject(error) : resolve(result));
    })).resolves.toEqual([address]);
    await expect(new Promise((resolve, reject) => {
      lookup("example.com", { all: false }, (error, result, family) => (
        error ? reject(error) : resolve({ result, family })
      ));
    })).resolves.toEqual({ result: address.address, family: address.family });
  });

  it("bounds error response reads and cancels the remaining stream", async () => {
    const first = new Uint8Array(600).fill(97);
    const read = vi.fn().mockResolvedValueOnce({ done: false, value: first });
    const cancel = vi.fn().mockResolvedValue(undefined);
    const releaseLock = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      body: { getReader: () => ({ read, cancel, releaseLock }) },
    });

    await expect(notificationFetch("https://example.com/hook", {}, {
      fetch: fetchMock,
      assertDestination: vi.fn().mockResolvedValue(null),
    })).rejects.toThrow(`Notification request failed (500): ${"a".repeat(500)}`);

    expect(read).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalled();
    expect(releaseLock).toHaveBeenCalled();
  });

  it("isolates failures between channels", async () => {
    const channels = [
      { id: "ok", name: "OK", type: "webhook", isActive: true, events: [NOTIFICATION_EVENTS.QUOTA_RESET], config: { url: "https://example.com/ok", method: "POST" } },
      { id: "bad", name: "Bad", type: "webhook", isActive: true, events: [NOTIFICATION_EVENTS.QUOTA_RESET], config: { url: "https://example.com/bad", method: "POST" } },
    ];
    const fetchMock = vi.fn(async (url) => ({
      ok: !url.pathname.endsWith("/bad"),
      status: url.pathname.endsWith("/bad") ? 500 : 200,
      body: url.pathname.endsWith("/bad")
        ? new Response("failed").body
        : null,
    }));

    const result = await dispatchNotificationEvent({ type: NOTIFICATION_EVENTS.QUOTA_RESET }, {
      getNotificationChannels: vi.fn().mockResolvedValue(channels),
      fetch: fetchMock,
      assertDestination: vi.fn(),
    });

    expect(result).toMatchObject({ attempted: 2, sent: 1 });
    expect(result.failures).toEqual([expect.objectContaining({ channelId: "bad" })]);
  });
});
