import { handleAudioGeneration } from "@/sse/handlers/audioGeneration.js";

export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/** POST /v1/audio/generations - sound effects, ambience and music from a prompt */
export async function POST(request: Request) {
  return await handleAudioGeneration(request);
}
