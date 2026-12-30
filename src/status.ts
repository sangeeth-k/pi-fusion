import type { ModelLike } from "./models.ts";
import type { Effort } from "./config.ts";

export interface FooterState {
  mode: "solo" | "fusion";
  solo?: { model: ModelLike; effort: Effort };
  lead?: { model: ModelLike; effort: Effort };
  sidekick?: { model: ModelLike; effort: Effort };
  jobsRunning: number;
  maxConcurrent: number;
}

export function formatFooter(state: FooterState): string {
  const jobs = `${state.jobsRunning}/${state.maxConcurrent} jobs`;
  if (state.mode === "fusion" && state.lead && state.sidekick) {
    return `Fusion · Lead ${state.lead.model.name ?? state.lead.model.id}·${state.lead.effort} · Sidekick ${state.sidekick.model.name ?? state.sidekick.model.id}·${state.sidekick.effort} · ${jobs}`;
  }
  if (state.solo) {
    return `Solo · ${state.solo.model.name ?? state.solo.model.id}·${state.solo.effort} · ${jobs}`;
  }
  return `Solo · no model · ${jobs}`;
}

export function formatCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return "<$0.01";
  return `$${cost.toFixed(2)}`;
}

export function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export interface JobStatusLike {
  id: string;
  role: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  usage: { input: number; output: number; costUsd: number };
  result?: string;
  error?: string;
}

export function formatJobLine(job: JobStatusLike, modelName: string, now = Date.now()): string {
  const end = job.status === "running" || job.status === "queued" ? now : job.updatedAt;
  return `#${job.id} ${job.role} · ${job.status} · ${formatDuration(end - job.createdAt)} · ${modelName}`;
}

export function formatJobDetails(job: JobStatusLike, modelName: string, now = Date.now()): string {
  const end = job.status === "running" || job.status === "queued" ? now : job.updatedAt;
  const preview = (job.result ?? job.error ?? "No result yet").replace(/\s+/g, " ").trim().slice(0, 120);
  return [
    formatJobLine(job, modelName, now),
    `Input: ${job.usage.input} tokens`,
    `Output: ${job.usage.output} tokens`,
    `Duration: ${formatDuration(end - job.createdAt)}`,
    `Cost: ${formatCost(job.usage.costUsd)}`,
    `Result: ${preview}`,
  ].join("\n");
}
