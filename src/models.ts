import type { ModelRef, Effort } from "./config.ts";

export interface ModelLike {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<Effort, string | null>>;
}

export type SupportedEfforts = (model: ModelLike) => readonly Effort[];

export type ModelResolution =
  | { ok: true; model: ModelLike; effort: Effort }
  | { ok: false; reason: "no-auth" | "not-found"; hint: string };

const EFFORT_ORDER: readonly Effort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function supportedEfforts(model: ModelLike, helper?: SupportedEfforts): Effort[] {
  if (helper) return [...helper(model)];
  if (!model.reasoning) return ["off"];
  return EFFORT_ORDER.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return typeof mapped === "string";
    return true;
  });
}

export function clampEffort(model: ModelLike, requested: Effort, helper?: SupportedEfforts): Effort {
  const available = supportedEfforts(model, helper);
  if (available.includes(requested)) return requested;
  if (available.length === 0) return "off";
  const target = EFFORT_ORDER.indexOf(requested);
  return [...available].sort((left, right) => {
    const leftDistance = Math.abs(EFFORT_ORDER.indexOf(left) - target);
    const rightDistance = Math.abs(EFFORT_ORDER.indexOf(right) - target);
    if (leftDistance !== rightDistance) return leftDistance - rightDistance;
    return EFFORT_ORDER.indexOf(left) - EFFORT_ORDER.indexOf(right);
  })[0];
}

export async function resolveRef(
  ref: ModelRef,
  findModel: (provider: string, id: string) => ModelLike | undefined,
  hasAuth: (provider: string) => boolean | Promise<boolean>,
  helper?: SupportedEfforts,
): Promise<ModelResolution> {
  if (!(await hasAuth(ref.provider))) {
    return {
      ok: false,
      reason: "no-auth",
      hint: `Provider ${ref.provider} has no usable credentials; run /login ${ref.provider}.`,
    };
  }
  const model = findModel(ref.provider, ref.id);
  if (!model) {
    return {
      ok: false,
      reason: "not-found",
      hint: `Model ${ref.provider}/${ref.id} is not available in the installed catalog.`,
    };
  }
  return { ok: true, model, effort: clampEffort(model, ref.effort, helper) };
}

export function formatModel(model: ModelLike, effort: Effort): string {
  return `${model.name ?? model.id} (${effort}) @${model.provider}`;
}

export function parseModelRef(value: string, defaultEffort: Effort = "high"): ModelRef | undefined {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return undefined;
  const provider = value.slice(0, slash);
  const modelAndEffort = value.slice(slash + 1);
  const colon = modelAndEffort.lastIndexOf(":");
  const id = colon > 0 ? modelAndEffort.slice(0, colon) : modelAndEffort;
  const effortValue = colon > 0 ? modelAndEffort.slice(colon + 1) : defaultEffort;
  if (!EFFORT_ORDER.includes(effortValue as Effort)) return undefined;
  return { provider, id, effort: effortValue as Effort };
}
