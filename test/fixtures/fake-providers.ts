import { appendFileSync, readFileSync } from "node:fs";
import {
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  Model,
  SimpleStreamOptions,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface ScriptResponse {
  text?: string;
  toolCall?: { name: string; arguments: ToolCall["arguments"]; id?: string };
  error?: string;
  hang?: boolean;
  match?: string;
}

const responseIndexes = new Map<string, number>();

function scriptedResponse(provider: string, context: TranscriptContext): ScriptResponse {
  const scriptPath = process.env.PI_FUSION_FAKE_SCRIPT;
  if (!scriptPath) return { text: "fake provider response" };
  try {
    const parsed = JSON.parse(readFileSync(scriptPath, "utf8")) as Record<string, ScriptResponse[]>;
    const responses = parsed[provider] ?? [];
    const transcript = JSON.stringify(context.messages.slice(-1));
    const matched = responses.find((item) => item.match && transcript.includes(item.match));
    if (matched) return matched;
    const queued = responses.filter((item) => !item.match);
    const index = responseIndexes.get(provider) ?? 0;
    responseIndexes.set(provider, index + 1);
    return queued[index] ?? { text: "fake provider response" };
  } catch {
    return { text: "fake provider script is unavailable" };
  }
}

function streamSimple(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) {
  const stream = createAssistantMessageEventStream();
  if (process.env.PI_FUSION_FAKE_TRACE) {
    appendFileSync(process.env.PI_FUSION_FAKE_TRACE, `${model.provider}/${model.id}\n`, "utf8");
  }
  const response = scriptedResponse(model.provider, context);
  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 4,
      output: 6,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 10,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
  stream.push({ type: "start", partial: output });

  if (response.error) {
    output.stopReason = "error";
    output.errorMessage = response.error;
    stream.push({ type: "error", reason: "error", error: output });
    return stream;
  }
  if (response.hang) {
    const text = response.text ?? "partial fake output";
    output.content.push({ type: "text", text });
    stream.push({ type: "text_start", contentIndex: 0, partial: output });
    stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
    const abort = () => {
      output.stopReason = "aborted";
      stream.push({ type: "error", reason: "aborted", error: output });
    };
    if (options?.signal?.aborted) abort();
    else options?.signal?.addEventListener("abort", abort, { once: true });
    return stream;
  }
  if (response.toolCall) {
    const args = { ...response.toolCall.arguments };
    if (args.jobId === "$first-job") {
      const jobs = [...JSON.stringify(context.messages).matchAll(/Subagent job ([a-f0-9]+) is (?:queued|running)/g)];
      if (jobs[0]) args.jobId = jobs[0][1];
    }
    const call: ToolCall = {
      type: "toolCall",
      id: response.toolCall.id ?? `fake-${Date.now()}`,
      name: response.toolCall.name,
      arguments: {},
    };
    output.content.push(call);
    const contentIndex = output.content.length - 1;
    const serializedArgs = JSON.stringify(args);
    stream.push({ type: "toolcall_start", contentIndex, partial: output });
    call.arguments = args;
    stream.push({ type: "toolcall_delta", contentIndex, delta: serializedArgs, partial: output });
    stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: output });
    output.stopReason = "toolUse";
    stream.push({ type: "done", reason: "toolUse", message: output });
    return stream;
  }

  const text = response.text ?? "fake provider response";
  output.content.push({ type: "text", text: "" });
  stream.push({ type: "text_start", contentIndex: 0, partial: output });
  output.content[0] = { type: "text", text };
  stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
  stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
  output.stopReason = "stop";
  stream.push({ type: "done", reason: "stop", message: output });
  return stream;
}

function providerConfig(name: string, models: Array<{ id: string; name: string; thinkingLevelMap?: Record<string, string | null> }>) {
  return {
    name,
    api: "openai-completions" as const,
    baseUrl: "http://127.0.0.1/fake",
    apiKey: process.env.PI_FUSION_FAKE_KEY ?? "$PI_FUSION_FAKE_KEY",
    streamSimple,
    models: models.map((model) => ({
      id: model.id,
      name: model.name,
      reasoning: true,
      input: ["text"] as ("text")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 64000,
      maxTokens: 4096,
      thinkingLevelMap: model.thinkingLevelMap,
    })),
  };
}

export default function fakeProviders(pi: ExtensionAPI): void {
  const gptModels = [
    { id: "gpt-6.3-astra", name: "Fake Astra", thinkingLevelMap: { xhigh: "xhigh", max: "max" } },
    { id: "gpt-6.2-sol", name: "Fake Sol" },
  ];
  pi.registerProvider("openai", providerConfig("Fake ChatGPT", gptModels));
  pi.registerProvider("openai-codex", providerConfig("Fake Codex", gptModels));
  pi.registerProvider("vercel-ai-gateway", providerConfig("Fake Token Pass", [
    { id: "deepseek/deepseek-v4.1-flash", name: "Fake Token Pass" },
  ]));
  pi.registerProvider("baseten", providerConfig("Fake Baseten", [
    {
      id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
      name: "Fake Baseten",
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
    },
  ]));
}
