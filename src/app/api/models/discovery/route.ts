import { NextResponse } from "next/server";
import { getDiscoveryStatus } from "@/lib/modelDiscovery/service.js";

export const dynamic = "force-dynamic";

/**
 * GET /api/models/discovery - Report each LLM provider's discovery strategy
 * and cached refresh metadata (source, fetchedAt, modelCount, lastError).
 */
export async function GET() {
  try {
    const { providers, cache, modelsDev } = getDiscoveryStatus();
    const entries: Record<string, {
      provider: string;
      connectionId: string;
      source: string;
      fetchedAt: number;
      modelCount: number;
      lastError: string | null;
    }> = {};
    for (const [key, entry] of Object.entries(cache)) {
      entries[key] = {
        provider: entry.provider,
        connectionId: entry.connectionId,
        source: entry.source,
        fetchedAt: entry.fetchedAt,
        modelCount: entry.models.length,
        lastError: entry.lastError || null,
      };
    }
    return NextResponse.json({ providers, cache: entries, modelsDev });
  } catch (error) {
    console.log("Error reading model discovery status:", error);
    return NextResponse.json({ error: "Failed to read model discovery status" }, { status: 500 });
  }
}
