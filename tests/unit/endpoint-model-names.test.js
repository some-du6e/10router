// The custom endpoint page names and orders the ids an upstream's /models returns.
import { describe, it, expect } from "vitest";
import { prettyModel, sortModelIds } from "@/app/(dashboard)/dashboard/providers/components/modelNames.ts";

describe("endpoint model names", () => {
  it("names free twins the same way for -free and :free", () => {
    expect(prettyModel("deepseek/deepseek-v4.1-flash-1214-free")).toBe("DeepSeek V4.1 Flash 1214 Free");
    expect(prettyModel("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free")).toBe("Nemotron 3 Nano Omni 30b A3b Reasoning Free");
    expect(prettyModel("openai-gpt-6.1-sol")).toBe("GPT-6.1 Sol");
  });

  it("sorts naturally, each free twin right after its paid model", () => {
    expect(sortModelIds([
      "deepseek/deepseek-v4.1-flash-1214-free",
      "deepseek/deepseek-v4.1-flash-1017",
      "deepseek/deepseek-v4.1-flash-1017-free",
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash-1214",
      "deepseek/deepseek-v3.2",
      "z-ai/glm-5.3:free",
      "z-ai/glm-5.3",
    ])).toEqual([
      "deepseek/deepseek-v3.2",
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash-1017",
      "deepseek/deepseek-v4.1-flash-1017-free",
      "deepseek/deepseek-v4.1-flash-1214",
      "deepseek/deepseek-v4.1-flash-1214-free",
      "z-ai/glm-5.3",
      "z-ai/glm-5.3:free",
    ]);
  });
});
