// Pattern-based per-model routing/behavior rules.
//
// Registry entries can still declare explicit per-model overrides
// (targetFormat, supportedFormats, strip, quotaFamily, upstreamModelId, kind),
// and those always win when present. When a model is unlisted (e.g. discovered
// live from /models or requested before the static list is updated), these
// rules supply the provider's family-level behavior automatically so new model
// releases inherit the right format, strip list, quota bucket, and upstream id
// without hand-editing registry files.

import { FORMATS } from "../../translator/formats.js";
import { CODEX_REVIEW_SUFFIX, isMuseSparkModel } from "./helpers.js";
import { modelVersionKey } from "./modelIdMatch.js";

export interface ModelRuleMatch {
  targetFormat?: string;
  supportedFormats?: readonly string[];
  strip?: readonly string[];
  quotaFamily?: string;
  kind?: string;
  upstreamModelId?: string;
}

interface ProviderModelRule {
  test: (baseId: string, versionKey: string) => boolean;
  apply: (baseId: string, versionKey: string) => ModelRuleMatch;
}

const CANONICAL_PROVIDER: Record<string, string> = {
  openai: "openai",
  codex: "codex",
  cx: "codex",
  antigravity: "antigravity",
  ag: "antigravity",
  "grok-cli": "grok-cli",
  gcli: "grok-cli",
  "grok-build": "grok-cli",
  gb: "grok-cli",
  kiro: "kiro",
  kr: "kiro",
  minimax: "minimax",
  "minimax-cn": "minimax-cn",
  opencode: "opencode",
  oc: "opencode",
  "opencode-go": "opencode-go",
  ocg: "opencode-go",
  "opencode-zen": "opencode-zen",
  ocz: "opencode-zen",
};

const OPENAI_MEDIA_HINT = /(?:^|[-_.])(image|tts|transcribe|audio|embedding|whisper|dall-?e)(?:$|[-_.])/i;
const OPENAI_RESPONSES_ONLY = /^gpt-(?:[6-9]|\d{2,})(?:$|[-.])/i;
const OPENAI_CHAT_MODELS = /^(?:gpt-[45](?:$|[-.a-z])|o[134](?:$|[-.]))/i;
const MINIMAX_CLAUDE_MODELS = /^minimax-m(?:[3-9]|\d{2,})(?:$|[-.])/i;
const SYSTEMONE_JEV = /^jev(?:$|[-_.\d])/i;
const KIRO_TEXT_ONLY_FAMILIES = /^(?:deepseek|qwen)(?:$|[-_.\d])/i;
const ANTIGRAVITY_TIERED_FLASH = /^(gemini-3\.(?:[6-9]|\d{2,})-flash)-(high|medium|low)$/i;
const GROK_CLI_EFFORT_SUFFIX = /^(?!grok-build-)(grok-.+)-(high|medium|low|xhigh)$/i;

const OPENCODE_GO_DEEPSEEK = /^deepseek(?:$|[-_.\d])/i;
const OPENCODE_GO_CLAUDE_CAPABLE = /^(?:minimax|qwen)(?:$|[-_.\d])/i;
const OPENCODE_GO_CHAT_ONLY = /^(?:glm|kimi|mimo)(?:$|[-_.\d])/i;

const PROVIDER_MODEL_RULES: Record<string, readonly ProviderModelRule[]> = {
  openai: [
    {
      test: (_baseId, key) => OPENAI_RESPONSES_ONLY.test(key) && !OPENAI_MEDIA_HINT.test(key),
      apply: () => ({
        targetFormat: FORMATS.OPENAI_RESPONSES,
        supportedFormats: [FORMATS.OPENAI_RESPONSES],
      }),
    },
    {
      test: (_baseId, key) => OPENAI_CHAT_MODELS.test(key) && !OPENAI_MEDIA_HINT.test(key),
      apply: () => ({
        supportedFormats: [FORMATS.OPENAI],
      }),
    },
  ],
  codex: [
    {
      // `codex-auto-review` is a native upstream model in codex/models.json, not a virtual `-review` alias.
      test: (baseId) => baseId !== "codex-auto-review" && baseId.length > CODEX_REVIEW_SUFFIX.length && baseId.endsWith(CODEX_REVIEW_SUFFIX),
      apply: (baseId) => ({
        quotaFamily: "review",
        upstreamModelId: baseId.slice(0, -CODEX_REVIEW_SUFFIX.length),
      }),
    },
  ],
  antigravity: [
    {
      test: (_baseId, key) => ANTIGRAVITY_TIERED_FLASH.test(key),
      apply: (_baseId, key) => {
        const m = key.match(ANTIGRAVITY_TIERED_FLASH)!;
        return { upstreamModelId: `${m[1]}-tiered(${m[2].toLowerCase()})` };
      },
    },
  ],
  "grok-cli": [
    {
      test: (baseId) => GROK_CLI_EFFORT_SUFFIX.test(baseId),
      apply: (baseId) => {
        const m = baseId.match(GROK_CLI_EFFORT_SUFFIX)!;
        return { upstreamModelId: m[1] };
      },
    },
  ],
  kiro: [
    {
      test: (baseId) => KIRO_TEXT_ONLY_FAMILIES.test(baseId),
      apply: () => ({ strip: ["image", "audio"] }),
    },
  ],
  minimax: [
    {
      test: (_baseId, key) => MINIMAX_CLAUDE_MODELS.test(key),
      apply: () => ({ targetFormat: FORMATS.CLAUDE }),
    },
  ],
  "minimax-cn": [
    {
      test: (_baseId, key) => MINIMAX_CLAUDE_MODELS.test(key),
      apply: () => ({ targetFormat: FORMATS.CLAUDE }),
    },
  ],
  opencode: [
    {
      test: (baseId) => isMuseSparkModel(baseId),
      apply: () => ({ targetFormat: FORMATS.OPENAI_RESPONSES }),
    },
    {
      test: (baseId) => SYSTEMONE_JEV.test(baseId),
      apply: () => ({ kind: "systemone" }),
    },
  ],
  "opencode-zen": [
    {
      test: (baseId) => SYSTEMONE_JEV.test(baseId),
      apply: () => ({ kind: "systemone" }),
    },
  ],
  "opencode-go": [
    {
      test: (baseId) => OPENCODE_GO_DEEPSEEK.test(baseId),
      apply: () => ({ supportedFormats: [FORMATS.OPENAI, FORMATS.CLAUDE, FORMATS.OPENAI_RESPONSES] }),
    },
    {
      test: (baseId) => OPENCODE_GO_CLAUDE_CAPABLE.test(baseId),
      apply: () => ({ supportedFormats: [FORMATS.OPENAI, FORMATS.CLAUDE] }),
    },
    {
      test: (baseId) => OPENCODE_GO_CHAT_ONLY.test(baseId),
      apply: () => ({ supportedFormats: [FORMATS.OPENAI] }),
    },
  ],
};

function stripThinkingSuffix(modelId: string): string {
  const m = modelId.match(/\([^()]+\)\s*$/);
  return m ? modelId.slice(0, m.index).trim() : modelId.trim();
}

export function canonicalRuleProvider(aliasOrId: unknown): string | null {
  if (typeof aliasOrId !== "string" || !aliasOrId.trim()) return null;
  return CANONICAL_PROVIDER[aliasOrId.trim().toLowerCase()] || null;
}

/**
 * Resolve pattern-based behavioral fields for a (provider, modelId) pair.
 * Returns an empty object when no rule matches.
 */
export function resolveModelRules(aliasOrId: unknown, modelId: unknown): ModelRuleMatch {
  if (typeof modelId !== "string" || !modelId.trim()) return {};
  const baseId = stripThinkingSuffix(modelId);
  if (!baseId) return {};

  // Historical behavior: an omitted provider still identifies Muse Spark as
  // Responses-only (for callers without a provider context), while an explicit
  // unrelated provider (e.g. custom endpoint) does not.
  if (!aliasOrId) {
    return isMuseSparkModel(baseId) ? { targetFormat: FORMATS.OPENAI_RESPONSES } : {};
  }

  const provider = canonicalRuleProvider(aliasOrId);
  if (!provider) return {};

  const rules = PROVIDER_MODEL_RULES[provider];
  if (!rules) return {};

  const versionKey = modelVersionKey(baseId);
  const out: ModelRuleMatch = {};
  for (const rule of rules) {
    if (!rule.test(baseId, versionKey)) continue;
    const patch = rule.apply(baseId, versionKey);
    if (out.targetFormat === undefined && patch.targetFormat !== undefined) out.targetFormat = patch.targetFormat;
    if (out.supportedFormats === undefined && patch.supportedFormats !== undefined) out.supportedFormats = patch.supportedFormats;
    if (out.strip === undefined && patch.strip !== undefined) out.strip = patch.strip;
    if (out.quotaFamily === undefined && patch.quotaFamily !== undefined) out.quotaFamily = patch.quotaFamily;
    if (out.kind === undefined && patch.kind !== undefined) out.kind = patch.kind;
    if (out.upstreamModelId === undefined && patch.upstreamModelId !== undefined) out.upstreamModelId = patch.upstreamModelId;
  }
  return out;
}
