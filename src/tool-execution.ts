import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import type { FusionToolInvocation, ToolResult } from "./runtime-types.ts";

export function bindToolExecution<TParams>(
  handler: (params: TParams, invocation: FusionToolInvocation) => Promise<ToolResult>,
  buildResult: (result: ToolResult) => AgentToolResult,
): (
  toolCallId: string,
  params: TParams,
  signal: AbortSignal | undefined,
  onUpdate: AgentToolUpdateCallback | undefined,
  ctx: FusionToolInvocation["ctx"],
) => Promise<AgentToolResult> {
  return async (_toolCallId, params, signal, onUpdate, ctx) => (
    buildResult(await handler(params, { signal, onUpdate, ctx }))
  );
}
