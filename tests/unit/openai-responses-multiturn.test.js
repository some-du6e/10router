/**
 * Multi-turn continuity for store=false Responses backends (Grok CLI / Codex).
 * Prior-turn reasoning (+ encrypted_content) must survive Chat Completions ↔ Responses.
 */
import { describe, it, expect } from "vitest";
import {
  openaiToOpenAIResponsesRequest,
  openaiResponsesToOpenAIRequest,
} from "../../open-sse/translator/request/openai-responses.js";
import { GrokCliExecutor, _resetGrokCliTurnStore } from "../../open-sse/executors/grok-cli.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { stripUnsupportedModalities } from "../../open-sse/translator/concerns/modality.js";

describe("Responses audio on Chat targets", () => {
  const audio = { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" };
  const bodyWithOutputs = (outputs) => ({
    input: [
      { role: "user", content: [{ type: "input_text", text: "Listen." }] },
      ...outputs.map((output, index) => ({ type: "function_call", call_id: `call_${index}`, name: "play_clip", arguments: "{}" })),
      ...outputs.map((output, index) => ({ type: "function_call_output", call_id: `call_${index}`, output })),
    ],
  });
  const toChat = (body) => translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "gpt-6.3-astra", body, true, {}, null);

  it("moves audio-only tool results after all parallel tool messages in Chat audio format", () => {
    const body = bodyWithOutputs([[audio], [audio]]);
    const original = structuredClone(body);
    const result = toChat(body);
    expect(result.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
    expect(result.messages.filter((message) => message.role === "tool").map((message) => message.content))
      .toEqual(["[audio 1 attached below]", "[audio 2 attached below]"]);
    expect(result.messages.at(-1).content).toEqual([
      { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
      { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
    ]);
    expect(body).toEqual(original);
  });

  it("keeps text and images when moving audio out of a mixed tool result", () => {
    const image = { type: "input_image", image_url: "data:image/png;base64,aW1hZ2U=" };
    const result = toChat(bodyWithOutputs([[{ type: "input_text", text: "Result" }, image, audio]]));
    expect(result.messages.find((message) => message.role === "tool").content)
      .toBe("Result\n[image 1 attached below]\n[audio 1 attached below]");
    expect(result.messages[0].content).toBe("Listen.");
    expect(result.messages.filter((message) => message.role === "user").flatMap((message) => Array.isArray(message.content) ? message.content : []).map((part) => part.type))
      .toEqual(["image_url", "input_audio"]);
  });

  it.each([
    { type: "input_audio", file_id: "file-audio" },
    { type: "input_audio", audio_url: "https://example.com/clip.wav" },
  ])("uses a placeholder for audio a Chat target cannot read: %j", (unsupported) => {
    const result = toChat(bodyWithOutputs([[unsupported]]));
    expect(result.messages.find((message) => message.role === "tool").content).toBe("[audio omitted]");
    expect(result.messages.at(-1).role).toBe("tool");
  });

  it("keeps unsupported model audio out of both user and tool content", () => {
    const body = bodyWithOutputs([[audio]]);
    body.input.unshift({ role: "user", content: [audio] });
    stripUnsupportedModalities(body, FORMATS.OPENAI_RESPONSES, { audioInput: false });
    const result = toChat(body);
    expect(JSON.stringify(result)).not.toContain("input_audio");
    expect(result.messages.find((message) => message.role === "tool").content).toContain("audio omitted");
  });

  it.each([
    [audio, { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } }],
    [{ type: "input_audio", audio_url: "data:audio/mpeg;base64,bXAz" }, { type: "input_audio", input_audio: { data: "bXAz", format: "mp3" } }],
    [{ type: "input_audio", input_audio: { data: "ZmxhYw==", format: "flac" } }, { type: "input_audio", input_audio: { data: "ZmxhYw==", format: "flac" } }],
  ])("normalizes native audio in user messages and preserves existing Chat audio: %j", (input, expected) => {
    const result = toChat({ input: [{ role: "user", content: [input] }] });
    expect(result.messages[0].content).toEqual([expected]);
  });
});

describe("openai ↔ responses multi-turn reasoning", () => {
  it.each([
    { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" },
    { type: "input_audio", file_id: "file-audio" },
  ])("keeps native input audio intact across a Responses to Chat to Responses round trip: %j", (audio) => {
    const body = {
      input: [{ type: "message", role: "user", content: [audio] }],
    };
    const chat = openaiResponsesToOpenAIRequest("gpt-6.3-astra", structuredClone(body), true, {});
    const roundTrip = openaiToOpenAIResponsesRequest("gpt-6.3-astra", chat, true, {});
    expect(roundTrip.input[0].content).toEqual([audio]);
  });

  it.each([
    { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" },
    { type: "input_audio", file_id: "file-audio" },
  ])("keeps native tool audio intact across a Responses to Chat to Responses round trip: %j", (audio) => {
    const output = [{ type: "input_text", text: "Listen to this clip." }, audio];
    const body = {
      input: [
        { type: "function_call", call_id: "call_audio", name: "play_clip", arguments: "{}" },
        { type: "function_call_output", call_id: "call_audio", output },
      ],
    };
    const chat = openaiResponsesToOpenAIRequest("gpt-6.3-astra", structuredClone(body), true, {});
    const roundTrip = openaiToOpenAIResponsesRequest("gpt-6.3-astra", chat, true, {});
    expect(roundTrip.input.find((item) => item.type === "function_call_output").output).toEqual(output);
  });

  it("openai→responses re-emits reasoning item with summary + encrypted_content", () => {
    const body = {
      model: "grok-4.5",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "hello",
          reasoning_content: "thinking hard about greeting",
          encrypted_content: "enc_blob_turn1",
        },
        { role: "user", content: "next" },
      ],
    };

    const out = openaiToOpenAIResponsesRequest("grok-4.5", body, true, null);
    expect(out.store).toBe(false);

    const reasoning = out.input.filter((i) => i.type === "reasoning");
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0].encrypted_content).toBe("enc_blob_turn1");
    expect(reasoning[0].summary?.[0]?.text).toMatch(/thinking hard/);

    // Order: user → reasoning → assistant → user
    const types = out.input.map((i) => i.type || i.role);
    expect(types).toEqual(["message", "reasoning", "message", "message"]);
    expect(out.input[0].role).toBe("user");
    expect(out.input[2].role).toBe("assistant");
    expect(out.input[3].role).toBe("user");
  });

  it("accepts reasoning_encrypted_content alias on assistant messages", () => {
    const out = openaiToOpenAIResponsesRequest(
      "m",
      {
        messages: [
          {
            role: "assistant",
            content: "ok",
            reasoning_encrypted_content: "alt_enc",
          },
        ],
      },
      true,
      null
    );
    expect(out.input.find((i) => i.type === "reasoning")?.encrypted_content).toBe("alt_enc");
  });

  it("responses→openai attaches reasoning_content + encrypted_content to assistant", () => {
    const body = {
      model: "grok-4.5",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "plan A" }],
          encrypted_content: "enc_xyz",
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "hello" }],
        },
      ],
    };

    const out = openaiResponsesToOpenAIRequest("grok-4.5", body, true, null);
    const assistant = out.messages.find((m) => m.role === "assistant");
    expect(assistant).toBeTruthy();
    expect(assistant.reasoning_content).toBe("plan A");
    expect(assistant.encrypted_content).toBe("enc_xyz");
  });

  it("round-trips encrypted_content through openai → responses → openai", () => {
    const original = {
      model: "grok-4.5",
      messages: [
        { role: "user", content: "q1" },
        {
          role: "assistant",
          content: "a1",
          reasoning_content: "r1",
          encrypted_content: "ENC_KEEP_ME",
        },
        { role: "user", content: "q2" },
      ],
    };

    const responses = openaiToOpenAIResponsesRequest("grok-4.5", structuredClone(original), true, null);
    const back = openaiResponsesToOpenAIRequest("grok-4.5", responses, true, null);
    const again = openaiToOpenAIResponsesRequest("grok-4.5", back, true, null);

    const enc = again.input.find((i) => i.type === "reasoning")?.encrypted_content;
    expect(enc).toBe("ENC_KEEP_ME");
  });

  it("translateRequest openai→openai-responses preserves encrypted blob", () => {
    const body = {
      model: "grok-4.5",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "yo",
          reasoning_content: "why",
          encrypted_content: "blob_via_registry",
        },
        { role: "user", content: "go" },
      ],
    };
    const out = translateRequest(
      "openai",
      "openai-responses",
      "grok-4.5",
      structuredClone(body),
      true,
      {},
      "grok-cli"
    );
    expect(out.input.some((i) => i.type === "reasoning" && i.encrypted_content === "blob_via_registry")).toBe(
      true
    );
  });
});

describe("GrokCliExecutor multi-turn input", () => {
  it("keeps native Grok reasoning and item ids", () => {
    _resetGrokCliTurnStore();
    const executor = new GrokCliExecutor();
    const body = {
      model: "grok-4.5",
      input: [
        { type: "message", role: "system", content: "You are Grok" },
        { type: "message", role: "user", content: "hi", id: "msg_3e3f6187-892a-96db-893b-904eff019e19" },
        {
          type: "reasoning",
          id: "rs_3e3f6187-892a-96db-893b-904eff019e19",
          summary: [{ type: "summary_text", text: "prior plan" }],
          encrypted_content: "enc_from_cli",
        },
        { type: "message", role: "assistant", content: "hello", id: "msg_4e3f6187-892a-96db-893b-904eff019e19" },
        { type: "message", role: "user", content: "again" },
      ],
      include: ["reasoning.encrypted_content"],
    };

    const out = executor.transformRequest("grok-4.5", structuredClone(body), true, {
      connectionId: "mt-1",
    });

    const reasoning = out.input.filter((i) => i.type === "reasoning");
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0].encrypted_content).toBe("enc_from_cli");
    expect(reasoning[0].summary?.[0]?.text).toBe("prior plan");
    expect(reasoning[0].id).toBe("rs_3e3f6187-892a-96db-893b-904eff019e19");

    // system preserved (not developer)
    expect(out.input[0].role).toBe("system");
    // Native Grok IDs are required for encrypted continuity.
    for (const item of out.input) {
      if (item.type === "message" && item.id) expect(item.id).toMatch(/^msg_[0-9a-f-]{36}$/);
    }
    expect(out.include).toContain("reasoning.encrypted_content");
    expect(out.store).toBe(false);
    expect(executor._currentTurnIdx).toBe(2);
  });
});
