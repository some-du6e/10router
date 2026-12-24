import { getProviderConnectionById } from "@/lib/localDb";
import { updateProviderConnection } from "@/lib/db/index.js";
import { invalidateRoutingQuotas } from "@/sse/services/soonestReset.js";

/** After an upstream limit reset, let routing use the account again right away. */
export async function clearResetCooldowns(connectionId: string) {
  invalidateRoutingQuotas(connectionId);
  const current = await getProviderConnectionById(connectionId);
  if (!current) throw new Error("Connection no longer exists");
  const locks = Object.fromEntries(
    Object.keys(current).filter((key) => key.startsWith("modelLock_")).map((key) => [key, null]),
  );
  await updateProviderConnection(connectionId, {
    ...locks,
    testStatus: "active",
    lastError: null,
    errorCode: null,
    lastErrorAt: null,
    backoffLevel: 0,
    rateLimitedUntil: null,
  });
}
