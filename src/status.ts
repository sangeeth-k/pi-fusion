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
  const jobs = `jobs ${state.jobsRunning}/${state.maxConcurrent}`;
  if (state.mode === "fusion" && state.lead && state.sidekick) {
    return `Fusion · ${state.lead.model.name ?? state.lead.model.id} (${state.lead.effort}) @${state.lead.model.provider} + ${state.sidekick.model.name ?? state.sidekick.model.id} (${state.sidekick.effort}) @${state.sidekick.model.provider} · ${jobs}`;
  }
  if (state.solo) {
    return `Solo · ${state.solo.model.name ?? state.solo.model.id} (${state.solo.effort}) @${state.solo.model.provider} · ${jobs}`;
  }
  return `Solo · No model · ${jobs}`;
}
