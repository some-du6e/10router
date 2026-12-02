import { describe, expect, it } from "vitest";
import {
  PROVIDER_MODELS,
  getModelTargetFormat,
  getModelSupportedFormats,
  getModelType,
  getModelUpstreamId,
  getModelQuotaFamily,
  getModelStrip,
} from "../../open-sse/config/providerModels.js";
import { resolveModelRules } from "../../open-sse/providers/models/modelRules.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

describe("pattern-based model rules for unlisted / future models", () => {
  it("openai: routes future GPT-6+ to Responses and keeps GPT-4/5/o-series on Chat", () => {
    for (const id of ["gpt-6.5-sol", "gpt-6-mini", "gpt-7-astra", "gpt-6-5-luna(high)"]) {
      expect(getModelTargetFormat("openai", id)).toBe(FORMATS.OPENAI_RESPONSES);
      expect(getModelSupportedFormats("openai", id)).toEqual([FORMATS.OPENAI_RESPONSES]);
    }
    for (const id of ["gpt-5.7", "gpt-5.6-nano", "gpt-4.5-preview", "o4-pro", "o3-ultra"]) {
      expect(getModelTargetFormat("openai", id)).toBeNull();
      expect(getModelSupportedFormats("openai", id)).toEqual([FORMATS.OPENAI]);
    }
    // Media models are never tagged with chat formats.
    for (const id of ["gpt-6-image", "gpt-5-tts", "gpt-6-transcribe", "text-embedding-4-large"]) {
      expect(getModelTargetFormat("openai", id)).toBeNull();
      expect(getModelSupportedFormats("openai", id)).toBeNull();
    }
  });

  it("codex: maps unlisted *-review models to review quota family and base upstream id", () => {
    for (const alias of ["cx", "codex"]) {
      expect(getModelQuotaFamily(alias, "gpt-5.7-review")).toBe("review");
      expect(getModelUpstreamId(alias, "gpt-5.7-review")).toBe("gpt-5.7");
      expect(getModelQuotaFamily(alias, "gpt-6-sol-review(high)")).toBe("review");
      expect(getModelUpstreamId(alias, "gpt-6-sol-review(high)")).toBe("gpt-6-sol(high)");
      expect(getModelQuotaFamily(alias, "gpt-5.7")).toBe("normal");
      expect(getModelUpstreamId(alias, "gpt-5.7")).toBe("gpt-5.7");
    }
  });

  it("antigravity: rewrites future gemini-3.6+ flash tier suffixes to -tiered(level)", () => {
    for (const alias of ["ag", "antigravity"]) {
      expect(getModelUpstreamId(alias, "gemini-3.9-flash-high")).toBe("gemini-3.9-flash-tiered(high)");
      expect(getModelUpstreamId(alias, "gemini-3-9-flash-low")).toBe("gemini-3.9-flash-tiered(low)");
      expect(getModelUpstreamId(alias, "gemini-3.10-flash-medium")).toBe("gemini-3.10-flash-tiered(medium)");
      expect(getModelUpstreamId(alias, "gemini-3.9-flash-high(low)")).toBe("gemini-3.9-flash-tiered(low)");
      // Pre-3.6 and bare future models stay untouched.
      expect(getModelUpstreamId(alias, "gemini-3.5-flash-high")).toBe("gemini-3.5-flash-high");
      expect(getModelUpstreamId(alias, "gemini-3.9-flash")).toBe("gemini-3.9-flash");
      // Explicit static entry for bare gemini-3.8-flash still works under both alias and id.
      expect(getModelUpstreamId(alias, "gemini-3.8-flash")).toBe("gemini-3.8-flash-tiered(medium)");
    }
  });

  it("grok-cli: strips effort suffixes on future grok-* models but leaves grok-build alone", () => {
    for (const alias of ["gcli", "grok-cli", "gb"]) {
      expect(getModelUpstreamId(alias, "grok-4.6-high")).toBe("grok-4.6");
      expect(getModelUpstreamId(alias, "grok-5-low")).toBe("grok-5");
      expect(getModelUpstreamId(alias, "grok-build")).toBe("grok-build");
      expect(getModelUpstreamId(alias, "grok-build-high")).toBe("grok-build-high");
    }
  });

  it("kiro: strips image/audio for future deepseek/qwen models without stripping -thinking upstream ids", () => {
    for (const alias of ["kr", "kiro"]) {
      expect(getModelStrip(alias, "deepseek-v4")).toEqual(["image", "audio"]);
      expect(getModelStrip(alias, "qwen4-coder")).toEqual(["image", "audio"]);
      expect(getModelStrip(alias, "claude-opus-6")).toEqual([]);
      // Kiro's translator parses -thinking/-agentic itself, so upstream id must keep them.
      expect(getModelUpstreamId(alias, "claude-opus-6-thinking")).toBe("claude-opus-6-thinking");
      expect(getModelUpstreamId(alias, "claude-opus-6-thinking-agentic")).toBe("claude-opus-6-thinking-agentic");
    }
  });

  it("minimax / minimax-cn: routes future MiniMax-M3+ to Claude target format", () => {
    for (const alias of ["minimax", "minimax-cn"]) {
      expect(getModelTargetFormat(alias, "MiniMax-M3.5")).toBe(FORMATS.CLAUDE);
      expect(getModelTargetFormat(alias, "MiniMax-M4")).toBe(FORMATS.CLAUDE);
      expect(getModelTargetFormat(alias, "MiniMax-M2.9")).toBeNull();
    }
  });

  it("opencode / opencode-zen: classifies future Muse Spark and Jev models", () => {
    expect(getModelTargetFormat("oc", "muse-spark-2.0-contributor-free")).toBe(FORMATS.OPENAI_RESPONSES);
    expect(getModelTargetFormat("opencode", "muse-spark-2.0-contributor-free")).toBe(FORMATS.OPENAI_RESPONSES);
    expect(getModelTargetFormat(null, "muse-spark-2.0-contributor-free")).toBe(FORMATS.OPENAI_RESPONSES);
    expect(getModelTargetFormat("openai", "muse-spark-2.0-contributor-free")).toBeNull();

    expect(getModelType("oc", "jev-2.0-free")).toBe("systemone");
    expect(getModelType("opencode", "jev-2.0-free")).toBe("systemone");
    expect(getModelType("ocz", "jev-2.0")).toBe("systemone");
    expect(getModelType("opencode-zen", "jev-2.0")).toBe("systemone");
  });

  it("opencode-go: assigns supportedFormats by model family for future releases", () => {
    for (const alias of ["opencode-go", "ocg"]) {
      expect(getModelSupportedFormats(alias, "deepseek-v5-pro")).toEqual(["openai", "claude", "openai-responses"]);
      expect(getModelSupportedFormats(alias, "minimax-m4")).toEqual(["openai", "claude"]);
      expect(getModelSupportedFormats(alias, "qwen4-max")).toEqual(["openai", "claude"]);
      expect(getModelSupportedFormats(alias, "glm-6")).toEqual(["openai"]);
      expect(getModelSupportedFormats(alias, "kimi-k3")).toEqual(["openai"]);
      expect(getModelSupportedFormats(alias, "mimo-v3-pro")).toEqual(["openai"]);
    }
  });

  it("handles non-string inputs cleanly", () => {
    expect(resolveModelRules("openai", null)).toEqual({});
    expect(resolveModelRules("openai", "")).toEqual({});
    expect(resolveModelRules(null, "gpt-6-sol")).toEqual({});
  });
});

describe("pattern rules agree with every static registry model entry", () => {
  it("never contradicts an explicit targetFormat, supportedFormats, strip, quotaFamily, or systemone kind", () => {
    for (const [alias, models] of Object.entries(PROVIDER_MODELS)) {
      for (const m of models) {
        const rule = resolveModelRules(alias, m.id);
        if (m.targetFormat) {
          expect(rule.targetFormat, `${alias}/${m.id} targetFormat`).toBe(m.targetFormat);
        }
        if (m.supportedFormats) {
          expect(rule.supportedFormats, `${alias}/${m.id} supportedFormats`).toEqual(m.supportedFormats);
        }
        if (m.strip) {
          expect(rule.strip, `${alias}/${m.id} strip`).toEqual(m.strip);
        }
        if (m.quotaFamily) {
          expect(rule.quotaFamily, `${alias}/${m.id} quotaFamily`).toBe(m.quotaFamily);
        }
        if (m.kind === "systemone") {
          expect(rule.kind, `${alias}/${m.id} kind`).toBe("systemone");
        }
      }
    }
  });
});
