// Audio generation (sound effects, ambience, music): one adapter per provider
// in ./audioProviders.
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { getExecutor } from "../executors/index.js";
import { applyRefreshedCredentials } from "../services/oauthCredentialManager.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { clientAbortResult, createErrorResult } from "../utils/error.js";
import codex from "./audioProviders/codex.js";
import { AudioError, type AudioBlame } from "./audioProviders/error.js";
import type { AudioAdapter, AudioCredentials } from "./audioProviders/types.js";

const ADAPTERS: Record<string, AudioAdapter> = { codex };

export const supportsAudioGeneration = (provider: string) => Object.hasOwn(ADAPTERS, provider);

interface AudioRequest {
  provider: string;
  body: Record<string, unknown>;
  credentials: AudioCredentials;
  json?: boolean;
  signal?: AbortSignal | null;
  onCredentialsRefreshed?: (refreshed: Record<string, unknown>) => Promise<unknown>;
}

export type AudioResult =
  | { success: true; response: Response }
  | { success: false; status: number; error: string; blame: AudioBlame; response: Response };

export async function handleAudioGenerationCore({ provider, body, credentials, json = false, signal, onCredentialsRefreshed }: AudioRequest): Promise<AudioResult> {
  const adapter = ADAPTERS[provider];
  const generate = () => adapter.generate(body, { credentials, signal });
  try {
    let clip;
    try {
      clip = await generate();
    } catch (error) {
      // blame "account" means nothing was started, so sending again is safe.
      if (!(error instanceof AudioError) || error.status !== HTTP_STATUS.UNAUTHORIZED || error.blame !== "account") throw error;
      const refreshed = await refreshWithRetry(() => getExecutor(provider).refreshCredentials(credentials, null));
      if (!refreshed?.accessToken) throw error;
      applyRefreshedCredentials(credentials, refreshed);
      await onCredentialsRefreshed?.(refreshed);
      clip = await generate();
    }
    return { success: true, response: audioResponse(clip, json) };
  } catch (error) {
    if (signal?.aborted) return { ...clientAbortResult(), success: false, blame: "upstream" };
    const status = error instanceof AudioError ? error.status : HTTP_STATUS.BAD_GATEWAY;
    const message = error instanceof Error ? error.message : String(error);
    // Without an answer the upstream may still be making the clip.
    return { ...createErrorResult(status, message), success: false, blame: error instanceof AudioError ? error.blame : "upstream" };
  }
}

function audioResponse({ bytes, format }: { bytes: Uint8Array<ArrayBuffer>; format: string }, json: boolean) {
  const cors = { "Access-Control-Allow-Origin": "*" };
  if (json) {
    const b64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    return Response.json({ created: Math.floor(Date.now() / 1000), data: [{ b64_json: b64, format }] }, { headers: cors });
  }
  return new Response(bytes, {
    headers: { ...cors, "Content-Type": `audio/${format}`, "Content-Length": String(bytes.byteLength) },
  });
}
