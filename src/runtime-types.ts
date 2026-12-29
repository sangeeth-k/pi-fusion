import type { Effort } from "./config.ts";
import type { ModelLike } from "./models.ts";

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

export interface ChildRunResult {
  text: string;
  usage: UsageTotals;
  aborted: boolean;
}

export interface ChildRunOptions {
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface ChildAgent {
  run(text: string, options?: ChildRunOptions): Promise<ChildRunResult>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
  activeToolNames(): string[];
}

export interface ChildAgentSpec {
  cwd: string;
  agentDir: string;
  model: ModelLike;
  effort: Effort;
  tools: string[];
  systemPromptAppend: string;
  sessionFile: string;
  trustedProject: boolean;
}

export interface ChildAgentFactory {
  createChildAgent(spec: ChildAgentSpec, context?: unknown): Promise<ChildAgent>;
}

export interface ToolResult {
  text: string;
  details?: unknown;
  isError?: boolean;
}

export interface FusionToolHandlers {
  sidekick(brief: string, context: unknown): Promise<ToolResult>;
  subagent(role: string, task: string, background: boolean, context: unknown): Promise<ToolResult>;
  jobs(action: "list" | "status" | "cancel" | "resume", jobId: string | undefined, message: string | undefined): Promise<ToolResult>;
}

export interface ModelCatalogAdapter {
  listAvailableModels(): ModelLike[];
  findModel(provider: string, id: string): ModelLike | undefined;
  hasAuth(provider: string): boolean | Promise<boolean>;
  getSupportedEfforts(model: ModelLike): Effort[];
}
