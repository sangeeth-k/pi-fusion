import type { Effort } from "./config.ts";

const EFFORTS: readonly Effort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface ParsedEffortCommand {
  roleName: string;
  effort: Effort;
}

export function parseEffortCommand(roleName: string | undefined, effort: string | undefined): ParsedEffortCommand | undefined {
  if (!roleName || !effort || !EFFORTS.includes(effort as Effort)) return undefined;
  return { roleName, effort: effort as Effort };
}
