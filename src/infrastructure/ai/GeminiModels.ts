/** Text/chat models from AI Studio that fit TamSpeak's generateContent flow.
 * Account-specific availability is validated at runtime with ListModels.
 * Live, TTS, transcription, image, embedding, media-generation and agent models
 * are excluded because they use specialized endpoints or output formats.
 */
export const GEMINI_CHAT_MODEL_PRIORITY = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-flash-latest',
  'gemini-3-flash-preview',
  'gemini-3.1-pro-preview',
  'gemini-4-argon',
  'gemini-4-carbon',
] as const;

const NON_CHAT_GEMINI_MODEL_PATTERN =
  /live|tts|transcribe|translate|image|embedding|omni|lyria|robotics|research|agent/i;

let sharedDiscoveredModels: string[] = [];

/** Returns whether a model ID represents a valid Gemini text/chat generateContent model. */
export function isValidGeminiChatModel(modelId: unknown): modelId is string {
  if (typeof modelId !== 'string') return false;
  const trimmed = modelId.trim();
  if (!trimmed || /\s/.test(trimmed) || !/^gemini-/i.test(trimmed)) return false;
  return !NON_CHAT_GEMINI_MODEL_PATTERN.test(trimmed);
}

/** Reads the shared account-discovered Gemini models populated by ResilientAIGateway. */
export function getSharedDiscoveredModels(): string[] {
  return [...sharedDiscoveredModels];
}

/** Updates the shared account-discovered Gemini models across AI services. */
export function setSharedDiscoveredModels(models: readonly string[]): void {
  sharedDiscoveredModels = [
    ...new Set(models.map((m) => m.trim()).filter((m) => isValidGeminiChatModel(m))),
  ];
}
