// Display names and ordering for the model ids an endpoint's /models returns.

// Gateways mark a free-tier twin of a model with "-free" (TokenRouter) or ":free" (OpenRouter).
const FREE_SUFFIX = /[-:]free$/i;

/** The id without a free-tier suffix, so "x-free" and "x:free" sort next to "x". */
export function withoutFreeSuffix(id: string): string {
  return id.replace(FREE_SUFFIX, "");
}

export function isFreeVariant(id: string): boolean {
  return FREE_SUFFIX.test(id);
}

// "claude-opus-4-6" -> "Claude Opus 4.6", "openai-gpt-6.1-sol" -> "GPT-6.1 Sol", "x:free" -> "X Free"
export function prettyModel(id: string): string {
  const bare = id.split("/").pop() || id;
  const free = isFreeVariant(bare);
  const words = withoutFreeSuffix(bare).replace(/^openai-/, "").replace(/(\d)-(\d)(?=$|-)/g, "$1.$2").split("-");
  const BRANDS: Record<string, string> = { gpt: "GPT", glm: "GLM", deepseek: "DeepSeek", minimax: "MiniMax", mimo: "MiMo", qwen: "Qwen" };
  const name = words.map((w) => BRANDS[w.toLowerCase()] || (/^v\d/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ").replace(/^GPT (\d)/, "GPT-$1");
  return free ? `${name} Free` : name;
}

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Natural order by id, each free-tier twin directly after the model it mirrors. */
export function sortModelIds(ids: string[]): string[] {
  return [...ids].sort((a, b) =>
    collator.compare(withoutFreeSuffix(a), withoutFreeSuffix(b))
    || Number(isFreeVariant(a)) - Number(isFreeVariant(b))
    || collator.compare(a, b));
}
