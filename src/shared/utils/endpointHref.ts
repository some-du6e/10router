import { isReservedPrefix } from "./reservedPrefixes.js";

/**
 * A provider's dashboard page. A custom endpoint's page is at its prefix (the
 * name clients type before the model), not its internal openai-compatible-… id.
 * An old endpoint whose prefix is now a built-in provider's name keeps its id,
 * since that address opens the built-in provider.
 */
export function providerHref(id: string, prefix?: string | null): string {
  const key = prefix && !isReservedPrefix(prefix) ? prefix : id;
  return `/dashboard/providers/${encodeURIComponent(key)}`;
}
