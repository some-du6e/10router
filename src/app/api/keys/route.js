import { NextResponse } from "next/server";
import { getApiKeys, createApiKey } from "@/lib/localDb";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { parseKeyLimitsInput } from "@/shared/utils/apiKeyLimits.js";
import { NEW_KEY_VIEW, holderViewInputError, parseHolderView } from "@/shared/utils/keyHolderView.js";

export const dynamic = "force-dynamic";

// GET /api/keys - List API keys
export async function GET() {
  try {
    const keys = await getApiKeys();
    return NextResponse.json({ keys });
  } catch (error) {
    console.log("Error fetching keys:", error);
    return NextResponse.json({ error: "Failed to fetch keys" }, { status: 500 });
  }
}

// POST /api/keys - Create new API key
export async function POST(request) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Body must be a JSON object" }, { status: 400 });
    }
    const { name } = body;

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }
    // Limits can be set as the key is made, so none needs a second trip.
    const limits = parseKeyLimitsInput(body);
    if (body.resetSpend !== undefined) limits.errors.push("resetSpend can't be set on a new key");
    const viewError = body.holderView === undefined ? null : holderViewInputError(body.holderView);
    if (viewError) limits.errors.push(viewError);
    if (limits.errors.length) {
      return NextResponse.json({ error: limits.errors.join("; "), errors: limits.errors }, { status: 400 });
    }
    const { resetSpend: _ignored, ...keyLimits } = limits.data;

    // Always get machineId from server
    const machineId = await getConsistentMachineId();
    // A new key starts with the new-key holder view; null asks for everything shown.
    const holderView = body.holderView === undefined ? NEW_KEY_VIEW : parseHolderView(body.holderView);
    const apiKey = await createApiKey(name, machineId, { limits: keyLimits, holderView });

    return NextResponse.json({
      key: apiKey.key,
      name: apiKey.name,
      id: apiKey.id,
      machineId: apiKey.machineId,
    }, { status: 201 });
  } catch (error) {
    console.log("Error creating key:", error);
    return NextResponse.json({ error: "Failed to create key" }, { status: 500 });
  }
}
