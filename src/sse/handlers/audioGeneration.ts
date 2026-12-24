import { readJsonObject, missingModel } from "../utils/requestBody.js";
import {
  getProviderCredentials, markAccountUnavailable, clearAccountError,
  extractApiKey, isValidApiKey,
} from "../services/auth.js";
import { getSettings } from "@/lib/localDb";
import { getModelKind, getModelsByProviderId } from "@/shared/constants/models";
import { getModelInfo } from "../services/model.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { checkApiKeyLimits } from "../services/keyLimits.js";
import { handleAudioGenerationCore, supportsAudioGeneration } from "open-sse/handlers/audioGenerationCore.js";
import type { AudioCredentials } from "open-sse/handlers/audioProviders/types.js";
import { allLockedError } from "open-sse/utils/limitHold.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import * as log from "../utils/logger.js";

const RESPONSE_FORMATS = ["wav", "json"];

/** POST /v1/audio/generations: a prompt in, a sound (or music, or speech) out. */
export async function handleAudioGeneration(request: Request): Promise<Response> {
  const { body, error } = await readJsonObject(request, { logTag: "AUDIO" });
  if (error) return error;

  const apiKey = extractApiKey(request);
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    if (!(await isValidApiKey(apiKey))) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
  }

  const noModel = missingModel(body.model, "AUDIO");
  if (noModel) return noModel;
  const hasPrompt = typeof body.prompt === "string" && body.prompt.trim();
  if (!hasPrompt && body.transcript == null) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: prompt");
  const format = body.response_format ?? "wav";
  if (typeof format !== "string" || !RESPONSE_FORMATS.includes(format)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, `response_format must be one of ${RESPONSE_FORMATS.join(", ")}`);
  }
  const modelStr = body.model as string;
  const limitDenied = await checkApiKeyLimits(apiKey, { model: modelStr });
  if (limitDenied) return limitDenied;

  const { provider, model } = await getModelInfo(modelStr);
  if (!provider) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  // The adapter runs Sound whatever the id says, so only an audio model may reach
  // it: a key allowed another of the provider's models isn't allowed this one.
  const isAudioModel = getModelsByProviderId(provider).some((m: { id: string }) => m.id === model && getModelKind(m) === "audio");
  if (!supportsAudioGeneration(provider) || !isAudioModel) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, `'${modelStr}' is not an audio generation model`);
  }
  log.request("POST", `/v1/audio/generations | ${modelStr}`);

  const preferredConnectionId = request.headers.get("x-connection-id") || null;
  const excluded = new Set<string>();
  let lastError: string | null = null;
  let lastStatus: number | null = null;

  while (true) {
    const credentials = await getProviderCredentials(provider, excluded, model, { preferredConnectionId });
    if (credentials?.allRateLimited) {
      const locked = allLockedError(lastStatus, lastError, credentials);
      const response = unavailableResponse(locked.status, `[${provider}/${model}] ${locked.error || "Unavailable"}`, credentials.retryAfter, credentials.retryAfterHuman);
      // Set here, not in the shared helper: the Go gateway mirrors that one's headers.
      response.headers.set("Access-Control-Allow-Origin", "*");
      return response;
    }
    if (!credentials) {
      if (lastStatus) return errorResponse(lastStatus, lastError || "All accounts unavailable");
      return errorResponse(HTTP_STATUS.BAD_REQUEST, `No ${provider} account can generate audio. It needs a connected account on a paid plan.`);
    }

    const result = await handleAudioGenerationCore({
      provider,
      body,
      credentials: await checkAndRefreshToken(provider, credentials) as AudioCredentials,
      json: format === "json",
      signal: request.signal,
      onCredentialsRefreshed: (refreshed) => updateProviderCredentials(credentials.connectionId, refreshed),
    });
    if (result.success) {
      await clearAccountError(credentials.connectionId, credentials, model)
        .catch((err: Error) => log.warn("AUTH", `Could not clear ${credentials.connectionName} errors: ${err.message}`));
      return result.response;
    }
    log.warn("AUDIO", `${credentials.connectionName} [${result.status}] ${result.error}`);

    // A clip may already exist after any other failure, so only these two move on.
    if (result.blame !== "account" && result.blame !== "unsupported") return result.response;
    if (!credentials.connectionId || excluded.has(credentials.connectionId)) return result.response;
    if (result.blame === "account") {
      const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model);
      if (!shouldFallback) return result.response;
    }
    excluded.add(credentials.connectionId);
    lastError = result.error;
    lastStatus = result.status;
  }
}
