/** Settings for the local model benchmark. They are written to a file and never sent to the server. */
export type ModelType = "decision" | "chat";

export const SETTINGS_FILE = "triage-model.json";
/** Fixed text: nothing the reader types ever becomes part of a shell command. */
export const BENCH_COMMAND = `python3 -m tools.intelligence.bench --settings ${SETTINGS_FILE} --opencode-cli --allow-network`;

export const MIN_CONTEXT_TOKENS = 1;
export const MAX_CONTEXT_TOKENS = 32_000;
export const SUGGESTED_CONTEXT_TOKENS = 7_900;

export interface ModelTrial {
  /** Empty means the default profile. */
  profileId: string;
  modelType: ModelType;
  /** One per type, because a decision model is not a chat model. Switching back brings the choice back. */
  models: Record<ModelType, string>;
  /** As typed, so an unfinished number is not corrected under the reader's hands. */
  contextTokens: string;
  /** Contents of the last downloaded file. */
  downloaded: string;
}

export const newModelTrial = (): ModelTrial => ({
  profileId: "",
  modelType: "chat",
  models: { decision: "", chat: "" },
  contextTokens: String(SUGGESTED_CONTEXT_TOKENS),
  downloaded: "",
});

/** Starts the form with the model that runs in production, unless someone already chose something. */
export function withActiveModel(trial: ModelTrial, model: string, profileId: string): ModelTrial {
  const isUntouched = !trial.profileId && trial.modelType === "chat" && !trial.models.chat && !trial.models.decision;
  if (!isUntouched || !isModelRef(model)) return trial;
  return { ...trial, profileId, modelType: "decision", models: { ...trial.models, decision: model } };
}

/** `provider/model` or `provider/model#variant`. A model name may itself contain slashes. */
export function isModelRef(value: string): boolean {
  const [base, variant, extra] = value.trim().split("#");
  const [provider, ...segments] = (base ?? "").split("/");
  const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  return extra === undefined && identifier.test(provider ?? "") && (variant === undefined || identifier.test(variant))
    && segments.length > 0 && segments.every((s) => s !== "." && s !== ".." && /^[A-Za-z0-9._:@+~-]+$/.test(s));
}

export function parseContextTokens(value: string): number | null {
  const text = value.trim();
  if (!/^\d+$/.test(text)) return null;
  const tokens = Number(text);
  return tokens >= MIN_CONTEXT_TOKENS && tokens <= MAX_CONTEXT_TOKENS ? tokens : null;
}

/** The file the benchmark reads, or null while something is missing or wrong. */
export function settingsJson({ modelType, models, contextTokens }: ModelTrial): string | null {
  const model = models[modelType].trim();
  const tokens = parseContextTokens(contextTokens);
  if (!isModelRef(model) || tokens === null) return null;
  return JSON.stringify({ model, model_type: modelType, context_tokens: tokens });
}
