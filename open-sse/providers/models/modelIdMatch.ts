// Loose model id matching: providers disagree on version separators
// (Anthropic "claude-opus-5-5", OpenAI "gpt-5.5", and some lists mix both), so
// a combo, alias, disabled-model entry or key allowlist saved with one spelling
// has to find the entry listed with the other.
//
// modelVersionKey spells every short version separator as a dot. Only a
// separator between two version parts changes: a part is 1 or 2 digits, not
// zero-padded ("05" reads as a date), and not glued to the letters after it
// ("72b" is a size), and version parts only lead a digit run: from its first
// longer part on ("4-5-20250929", "2024-12-17") nothing changes. So dates and
// build numbers ("4-20250514") stay as they are,
// and so do word hyphens ("qwen3-coder", "-thinking").
//
// The key is for comparing only. Whatever matched, the provider's own spelling
// is what goes upstream. gateway/internal/claudeprep/modelid.go is the Go port;
// both are held to gateway/internal/claudeprep/testdata/model_version_keys.json.

const DIGIT_RUN = /(?<!\d)\d+(?:[.-]\d+)+/g;
const LETTER = /[a-z]/i;

function isVersionPart(part: string): boolean {
  return part.length === 1 || (part.length === 2 && part[0] !== "0");
}

export function modelVersionKey<T>(id: T): T;
export function modelVersionKey(id: unknown): unknown {
  if (typeof id !== "string") return id;
  return id.replace(DIGIT_RUN, (run: string, offset: number) => {
    const parts = run.split(/[.-]/);
    const seps = run.match(/[.-]/g) || [];
    const glued = LETTER.test(id.charAt(offset + run.length));
    // Version parts lead the run; from the first part that isn't one (a
    // date, a build number) the rest keeps its spelling.
    let out = parts[0];
    let leading = isVersionPart(parts[0]);
    for (let i = 1; i < parts.length; i++) {
      leading = leading && isVersionPart(parts[i]) && !(glued && i === parts.length - 1);
      out += (leading ? "." : seps[i - 1]) + parts[i];
    }
    return out;
  });
}

/** Do two model ids name the same model, give or take version separators? */
export function modelIdsMatch(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "string" || typeof b !== "string") return false;
  return modelVersionKey(a) === modelVersionKey(b);
}

/** Does a list of model ids name this one, give or take version separators? */
export function modelIdListHas(list: unknown, id: unknown): boolean {
  return Array.isArray(list) && list.some((entry) => modelIdsMatch(entry, id));
}

interface HasId {
  id?: unknown;
}

/** The list entry with this id: the exact spelling first, else the first entry whose id matches it loosely. */
export function findModelById<T extends HasId>(models: readonly T[] | null | undefined, modelId: unknown): T | undefined {
  if (!Array.isArray(models) || typeof modelId !== "string") return undefined;
  const exact = models.find((m) => m?.id === modelId);
  if (exact) return exact;
  const key = modelVersionKey(modelId);
  return models.find((m) => typeof m?.id === "string" && modelVersionKey(m.id) === key);
}

