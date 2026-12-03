import { describe, expect, it } from "vitest";
import { unreachableSearchDomains, withoutSearchDomains } from "../../src/sse/services/blockedSearchDomains.ts";

// The 400 Anthropic's API sends for a web_search naming a site its crawler can't reach.
const MESSAGE = "The following domains are not accessible to our user agent: ['reddit.com']. Read more: https://support.anthropic.com/en/articles/8896518";
const asChatCoreError = (message) => `[400]: ${JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } })}`;
const search = (fields) => ({ type: "web_search_20250305", name: "web_search", max_uses: 8, ...fields });

describe("unreachableSearchDomains", () => {
  it("reads the domains from the upstream's 400", () => {
    expect(unreachableSearchDomains(400, asChatCoreError(MESSAGE))).toEqual(["reddit.com"]);
    expect(unreachableSearchDomains(400, asChatCoreError(MESSAGE.replace("['reddit.com']", "['Reddit.com', \"x.com\"]")))).toEqual(["reddit.com", "x.com"]);
  });

  it("ignores other statuses and other 400s", () => {
    expect(unreachableSearchDomains(403, asChatCoreError(MESSAGE))).toEqual([]);
    expect(unreachableSearchDomains(400, asChatCoreError("prompt is too long"))).toEqual([]);
    expect(unreachableSearchDomains(400, undefined)).toEqual([]);
  });
});

describe("withoutSearchDomains", () => {
  it("drops the domains from allowed_domains and keeps the rest of the request", () => {
    const body = { model: "m", messages: [{ role: "user", content: "q" }], tools: [search({ allowed_domains: ["discuss.ai.google.dev", "reddit.com"] }), { name: "Read" }] };
    expect(withoutSearchDomains(body, ["reddit.com"])).toEqual({ ...body, tools: [search({ allowed_domains: ["discuss.ai.google.dev"] }), { name: "Read" }] });
    expect(body.tools[0].allowed_domains).toEqual(["discuss.ai.google.dev", "reddit.com"]);
  });

  it("removes a list it empties, since the API refuses an empty allowed_domains", () => {
    const body = { tools: [search({ allowed_domains: ["reddit.com"], blocked_domains: ["www.REDDIT.com", "reddit.com"] })] };
    expect(withoutSearchDomains(body, ["reddit.com", "www.reddit.com"])).toEqual({ tools: [search({})] });
  });

  it("returns null when no web_search list names the domains, so nothing is retried", () => {
    expect(withoutSearchDomains({ tools: [search({ allowed_domains: ["example.com"] })] }, ["reddit.com"])).toBeNull();
    expect(withoutSearchDomains({ tools: [{ name: "x", allowed_domains: ["reddit.com"] }] }, ["reddit.com"])).toBeNull();
    expect(withoutSearchDomains({ messages: [] }, ["reddit.com"])).toBeNull();
    expect(withoutSearchDomains({ tools: [search({ allowed_domains: ["reddit.com"] })] }, [])).toBeNull();
  });
});
