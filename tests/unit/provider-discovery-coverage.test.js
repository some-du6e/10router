// Guardrail: every active LLM provider in the registry must declare how its
// model catalog is discovered (`discovery`), or explicitly state why it stays
// static (`{ style: "static", reason: "..." }`). Non-LLM media/search providers
// are exempt because their catalogs carry parameter schemas and rarely expose
// a usable listing API.
import { describe, expect, it } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDER_DISCOVERY } from "../../open-sse/providers/index.js";

const VALID_STYLES = new Set([
  "openai",
  "anthropic",
  "gemini",
  "ollama",
  "ollama-local",
  "public",
  "custom",
  "models-dev",
  "static",
]);

describe("LLM provider discovery declarations", () => {
  const llmProviders = REGISTRY.filter((entry) => {
    const kinds = Array.isArray(entry.serviceKinds) && entry.serviceKinds.length > 0
      ? entry.serviceKinds
      : ["llm"];
    return kinds.includes("llm");
  });

  it("every active LLM provider declares a valid discovery strategy", () => {
    const missing = [];
    const invalid = [];

    for (const entry of llmProviders) {
      const cfg = entry.discovery;
      if (!cfg || typeof cfg !== "object") {
        missing.push(entry.id);
        continue;
      }
      if (!VALID_STYLES.has(cfg.style)) {
        invalid.push(`${entry.id}: unknown style "${cfg.style}"`);
        continue;
      }
      if ((cfg.style === "openai" || cfg.style === "anthropic" || cfg.style === "gemini" || cfg.style === "ollama" || cfg.style === "public") && !cfg.url) {
        invalid.push(`${entry.id}: style "${cfg.style}" requires url`);
      }
      if (cfg.style === "custom" && !cfg.resolver) {
        invalid.push(`${entry.id}: style "custom" requires resolver`);
      }
      if (cfg.style === "models-dev" && !cfg.providerId) {
        invalid.push(`${entry.id}: style "models-dev" requires providerId`);
      }
      if (cfg.style === "static" && (!cfg.reason || typeof cfg.reason !== "string" || cfg.reason.trim().length < 10)) {
        invalid.push(`${entry.id}: style "static" requires a descriptive reason`);
      }
    }

    expect(missing).toEqual([]);
    expect(invalid).toEqual([]);
  });

  it("exports every declared discovery config through PROVIDER_DISCOVERY", () => {
    for (const entry of llmProviders) {
      expect(PROVIDER_DISCOVERY[entry.id]).toEqual(entry.discovery);
    }
  });
});
