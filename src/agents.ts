import path from "node:path";
import type { ModelLike } from "./models.ts";
import type { ChildAgentFactory, ChildAgentSpec } from "./runtime-types.ts";
import { projectKey, sanitizePathSegment } from "./paths.ts";

export function childSessionFile(
  sessionsDir: string,
  cwd: string,
  piSessionId: string,
  agentName: string,
  model: Pick<ModelLike, "provider" | "id">,
): string {
  const sessionDirectory = path.join(
    sessionsDir,
    projectKey(cwd),
    sanitizePathSegment(piSessionId),
  );
  const fileName = [
    sanitizePathSegment(agentName),
    sanitizePathSegment(model.provider),
    sanitizePathSegment(model.id),
  ].join("--");
  return path.join(sessionDirectory, `${fileName}.jsonl`);
}

export async function createChildAgent(
  factory: ChildAgentFactory,
  spec: ChildAgentSpec,
): ReturnType<ChildAgentFactory["createChildAgent"]> {
  return factory.createChildAgent(spec);
}

export function allowedTools(requested: string[], available: string[]): string[] {
  const set = new Set(available);
  return [...new Set(requested)].filter((name) => set.has(name));
}
