import { NextResponse } from "next/server";
import { getProviderConnectionById, getProviderConnections } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { toProxyOptions } from "@/lib/network/proxyRouting.js";
import {
  discoverProviderModels,
  discoverProviderModelsAcrossConnections,
  getProviderDiscoveryConfig,
} from "@/lib/modelDiscovery/service.js";
import { parseOpenAIStyleModels } from "@/lib/modelDiscovery/parsers.js";

// Non-LLM providers that still support a direct /models probe from the dashboard.
const EXTRA_DIRECT_MODELS = {
  assemblyai: {
    url: "https://api.assemblyai.com/v1/models",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
};

function formatDashboardModels(provider, models) {
  if (provider === "qoder") {
    return models.map((m) => ({
      ...m,
      // Canonical "qoder/<key>" id so the dashboard surfaces the same
      // identifier the chat router expects.
      id: m.id.startsWith("qoder/") ? m.id : `qoder/${m.id}`,
    }));
  }
  return models;
}

/**
 * GET /api/providers/[id]/models - Get models list from provider
 */
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    if (isOpenAICompatibleProvider(connection.provider)) {
      const baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for OpenAI compatible provider" }, { status: 400 });
      }
      const url = `${baseUrl.replace(/\/$/, "")}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models,
        source: "live",
        fetchedAt: Date.now(),
      });
    }

    if (isAnthropicCompatibleProvider(connection.provider)) {
      let baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for Anthropic compatible provider" }, { status: 400 });
      }

      baseUrl = baseUrl.replace(/\/$/, "");
      if (baseUrl.endsWith("/messages")) {
        baseUrl = baseUrl.slice(0, -9);
      }

      const url = `${baseUrl}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models,
        source: "live",
        fetchedAt: Date.now(),
      });
    }

    const extra = EXTRA_DIRECT_MODELS[connection.provider];
    if (extra) {
      const token = connection.accessToken || connection.apiKey;
      if (!token) {
        return NextResponse.json({ error: "No valid token found" }, { status: 401 });
      }
      const route = toProxyOptions(await resolveConnectionProxyConfig(connection.providerSpecificData || {}, connection.provider));
      if (route.blockedReason) {
        return NextResponse.json({ error: `Request blocked: ${route.blockedReason}` }, { status: 502 });
      }
      const useRoute = route.vercelRelayUrl || route.direct || (route.connectionProxyEnabled && route.connectionProxyUrl);
      const fetchOptions = {
        method: "GET",
        headers: { ...extra.headers, [extra.authHeader]: `${extra.authPrefix}${token}` },
      };
      const response = useRoute
        ? await (await import("open-sse/utils/proxyFetch.js")).proxyAwareFetch(extra.url, fetchOptions, route)
        : await fetch(extra.url, fetchOptions);
      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json({ error: `Failed to fetch models: ${response.status}` }, { status: response.status });
      }
      const data = await response.json();
      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: parseOpenAIStyleModels(data),
        source: "live",
        fetchedAt: Date.now(),
      });
    }

    const discoveryCfg = getProviderDiscoveryConfig(connection.provider);
    if (!discoveryCfg || discoveryCfg.style === "static") {
      return NextResponse.json(
        { error: `Provider ${connection.provider} does not support models listing` },
        { status: 400 }
      );
    }

    const reqUrl = request?.url ? new URL(request.url) : null;
    const cachedOnly = reqUrl?.searchParams.get("cached") === "1";
    const providerScope = reqUrl?.searchParams.get("scope") === "provider";

    let result;
    if (providerScope) {
      const siblingConns = await getProviderConnections({ provider: connection.provider });
      const activeSiblings = (siblingConns || []).filter((c) => c?.isActive !== false);
      const orderedConns = [
        connection,
        ...activeSiblings.filter((c) => c.id !== connection.id),
      ];
      result = await discoverProviderModelsAcrossConnections(connection.provider, orderedConns, {
        forceRefresh: !cachedOnly,
      });
    } else {
      result = await discoverProviderModels(connection.provider, connection, {
        forceRefresh: !cachedOnly,
      });
    }
    // Surface auth/proxy/HTTP errors when neither a live fetch nor a cached
    // live catalog is available.
    if (result.error && result.source !== "live" && result.source !== "cache") {
      return NextResponse.json({ error: result.error }, { status: result.status || 500 });
    }

    return NextResponse.json({
      provider: connection.provider,
      connectionId: connection.id,
      models: formatDashboardModels(connection.provider, result.models),
      source: result.source,
      fetchedAt: result.fetchedAt,
      ...(result.stale ? { stale: true } : {}),
      ...(result.warning ? { warning: result.warning } : {}),
    });
  } catch (error) {
    console.log("Error fetching provider models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}
