import { useTamSpeakStore } from '../../presentation/store';
import { normalizeGeminiContents } from './normalizeGeminiContents';
import { SettingsStore } from '../security/SettingsStore';
import { SensitiveDataRedactor } from '../security/SensitiveDataRedactor';
import {
  GEMINI_CHAT_MODEL_PRIORITY,
  getSharedDiscoveredModels,
  isValidGeminiChatModel,
} from './GeminiModels';
import {
  blobToBase64,
  fetchGemini,
  formatLocationUnsupportedMessage,
  isLocationUnsupportedError,
} from './geminiFetch';

// Ephemeral in-memory personal BYOK key (RAM-only per authenticated user)
let inMemoryPersonalApiKey: string | null = null;
let personalKeyGeneration = 0;

export function setPersonalApiKey(key: string | null): void {
  const next = key && key.trim().length > 0 ? key.trim() : null;
  if (next !== inMemoryPersonalApiKey) {
    inMemoryPersonalApiKey = next;
    personalKeyGeneration += 1;
    aiService?.resetTransientState();
  }
}

export function clearPersonalApiKey(): void {
  inMemoryPersonalApiKey = null;
  personalKeyGeneration += 1;
  aiService?.resetTransientState();
}

export const GEMINI_MODELS_FALLBACK_CHAIN = GEMINI_CHAT_MODEL_PRIORITY;

export type GeminiModelName = typeof GEMINI_MODELS_FALLBACK_CHAIN[number];

const MAX_MODEL_ATTEMPTS = 2;
const MAX_AUTOMATIC_429_RETRIES = 1;
const MAX_AUTOMATIC_503_RETRIES = 1;
const MAX_RATE_LIMIT_BACKOFF_MS = 30_000;
const MAX_VOCAB_CACHE_ENTRIES = 50;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    return Promise.reject(abortErr);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(response: Response, body: string): number | null {
  const retryAfterHeader = response.headers.get('Retry-After');
  if (retryAfterHeader && retryAfterHeader.trim().length > 0) {
    const seconds = Number(retryAfterHeader.trim());
    if (Number.isFinite(seconds)) {
      return Math.max(0, seconds * 1000);
    }

    const retryAt = Date.parse(retryAfterHeader);
    if (Number.isFinite(retryAt)) {
      return Math.max(0, retryAt - Date.now());
    }
  }

  let retryDelay: unknown;
  let errorMessage = body;
  try {
    const parsed = JSON.parse(body);
    errorMessage = parsed?.error?.message || parsed?.message || body;
    retryDelay = parsed?.error?.details?.find?.((detail: any) => detail?.retryDelay)?.retryDelay;
  } catch {
    // Gemini sometimes returns a plain-text error body.
  }

  if (typeof retryDelay === 'string') {
    const match = retryDelay.match(/^(\d+(?:\.\d+)?)\s*(ms|s)$/i);
    if (match) {
      return Math.max(0, Number(match[1]) * (match[2]!.toLowerCase() === 's' ? 1000 : 1));
    }
  }

  const messageMatch = errorMessage.match(/retry\s+in\s+(\d+(?:\.\d+)?)\s*(ms|seconds?|s)/i);
  if (messageMatch) {
    const unit = messageMatch[2]!.toLowerCase();
    return Math.max(0, Number(messageMatch[1]) * (unit === 'ms' ? 1 : 1000));
  }

  return null;
}

function formatRateLimitMessage(waitMs: number): string {
  const waitSeconds = Math.max(1, Math.ceil(waitMs / 1000));
  return `Gemini đang giới hạn tốc độ (HTTP 429). Hãy đợi khoảng ${waitSeconds} giây rồi thử lại.`;
}

function formatServiceUnavailableMessage(waitMs: number): string {
  const waitSeconds = Math.max(1, Math.ceil(waitMs / 1000));
  return `Gemini đang quá tải hoặc tạm thời không khả dụng (HTTP 503). Hãy đợi khoảng ${waitSeconds} giây rồi thử lại. Đây không phải lỗi API Key.`;
}

/**
 * Global single source of truth for resolving active Google Gemini API Key:
 * 1. Ephemeral In-Memory Personal Key (RAM only)
 * 2. User-isolated Vault Key from UserStorageService (`tamspeak_vault_gemini_${userId}`)
 * No shared or build-time key fallback is allowed.
 */
export function getActiveGeminiApiKey(): string {
  // 1. In-memory personal key
  if (inMemoryPersonalApiKey && inMemoryPersonalApiKey.length > 0) {
    return inMemoryPersonalApiKey;
  }

  // 2. User-isolated vault key for current logged in user
  try {
    const currentUserId = useTamSpeakStore.getState().user?.id;
    const userVaultKey = SettingsStore.getGeminiApiKey(currentUserId);
    if (userVaultKey && userVaultKey.trim().length > 0) {
      inMemoryPersonalApiKey = userVaultKey.trim();
      return inMemoryPersonalApiKey;
    }
  } catch {
    // ignore
  }

  return '';
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  inlineData?: { mimeType: string; data: string };
}

export interface GeneratedVocabHints {
  activeKeywords: Array<{ word: string; ipa: string; band: string; meaningVi: string; example: string }>;
  collocations: Array<{ phrase: string; meaningVi: string; example: string }>;
  idioms: Array<{ idiom: string; ipa: string; meaningEn: string; meaningVi: string; example: string }>;
}

function pickNonEmptyString(...candidates: unknown[]): string {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) {
      return c.trim();
    }
  }
  return '';
}

function coerceString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

export function normalizeGeneratedVocabHints(value: unknown): GeneratedVocabHints {
  if (!value || typeof value !== 'object') {
    return { activeKeywords: [], collocations: [], idioms: [] };
  }

  const record = value as Record<string, unknown>;
  const rawKeywords = Array.isArray(record.activeKeywords)
    ? record.activeKeywords
    : Array.isArray(record.active_keywords)
    ? record.active_keywords
    : Array.isArray(record.keywords)
    ? record.keywords
    : [];
  const rawCollocations = Array.isArray(record.collocations) ? record.collocations : [];
  const rawIdioms = Array.isArray(record.idioms) ? record.idioms : [];

  const activeKeywords = rawKeywords
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => {
      const word = coerceString(item.word);
      if (!word) return null;
      const band =
        typeof item.band === 'number' && Number.isFinite(item.band)
          ? item.band.toFixed(1)
          : typeof item.band === 'string' && item.band.trim().length > 0
          ? item.band.trim()
          : '7.5';
      return {
        word,
        ipa: coerceString(item.ipa),
        band,
        meaningVi: pickNonEmptyString(item.meaningVi, item.meaning_vi, item.meaning),
        example: coerceString(item.example),
      };
    })
    .filter((item): item is GeneratedVocabHints['activeKeywords'][number] => item !== null);

  const collocations = rawCollocations
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => {
      const phrase = coerceString(item.phrase);
      if (!phrase) return null;
      return {
        phrase,
        meaningVi: pickNonEmptyString(item.meaningVi, item.meaning_vi, item.meaning),
        example: coerceString(item.example),
      };
    })
    .filter((item): item is GeneratedVocabHints['collocations'][number] => item !== null);

  const idioms = rawIdioms
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => {
      const idiom = coerceString(item.idiom);
      if (!idiom) return null;
      return {
        idiom,
        ipa: coerceString(item.ipa),
        meaningEn: pickNonEmptyString(item.meaningEn, item.meaning_en),
        meaningVi: pickNonEmptyString(item.meaningVi, item.meaning_vi),
        example: coerceString(item.example),
      };
    })
    .filter((item): item is GeneratedVocabHints['idioms'][number] => item !== null);

  return { activeKeywords, collocations, idioms };
}

export interface ExaminerTurnResult {
  feedbackTransition: string;
  nextQuestion: string;
  suggestedUpgrade: string;
  inferredIntendedSentence?: string;
  mistakes: Array<{
    word: string;
    ipa: string;
    reason: string;
    suggestedAlternative: string;
  }>;
  speechAnalysis?: {
    fluencyNote?: string;
    grammarNote?: string;
  };
}

export interface PlacementTestResult {
  overallBand: number;
  cefrLevel: 'a2' | 'b1' | 'b2' | 'c1' | 'c2';
  summaryFeedback: string;
  strengths: string[];
  weaknesses: string[];
}

export interface PlacementQuestion {
  label: string;
  prompt: string;
}

/**
 * AIService: 100% Google Gemini REST Architecture
 * - Uses Google Generative Language REST fetch with 'X-goog-api-key' Header
 * - API key resolution is user-scoped through SettingsStore/UserStorageService
 * - Auto-select Model Fallback Chain: gemini-3.8-flash -> gemini-3.5-flash-lite -> gemini-3.6-flash -> ...
 * - Automatically updates Header badge on model failover
 */
export class AIService {
  private activeModelIndex = 0;
  private vocabHintsCache = new Map<string, GeneratedVocabHints>();
  private inFlightVocabHints = new Map<
    string,
    {
      promise: Promise<GeneratedVocabHints>;
      controller: AbortController;
      subscribers: number;
    }
  >();
  private rateLimitUntil = 0;
  private consecutiveRateLimits = 0;
  private serviceUnavailableUntil = 0;
  private consecutive503s = 0;
  private lastKeyGeneration = personalKeyGeneration;

  public resetTransientState(): void {
    this.activeModelIndex = 0;
    this.rateLimitUntil = 0;
    this.consecutiveRateLimits = 0;
    this.serviceUnavailableUntil = 0;
    this.consecutive503s = 0;
    this.vocabHintsCache.clear();
    for (const entry of this.inFlightVocabHints.values()) {
      entry.controller.abort();
    }
    this.inFlightVocabHints.clear();
    this.lastKeyGeneration = personalKeyGeneration;
  }

  /**
   * Retrieves active Gemini API Key from the global resolver
   */
  public getActiveApiKey(): string {
    return getActiveGeminiApiKey();
  }

  private getCandidateModels(): string[] {
    let activeProvider: string | undefined;
    try {
      activeProvider = useTamSpeakStore.getState().activeAIProvider;
    } catch {
      activeProvider = undefined;
    }

    const discovered = getSharedDiscoveredModels();
    const discoveredSet = new Set(discovered);
    const orderedDiscovered = [
      ...GEMINI_MODELS_FALLBACK_CHAIN.filter((id) => discoveredSet.has(id)),
      ...discovered,
    ];

    const rotatedFallback = [
      ...GEMINI_MODELS_FALLBACK_CHAIN.slice(this.activeModelIndex),
      ...GEMINI_MODELS_FALLBACK_CHAIN.slice(0, this.activeModelIndex),
    ];

    return [
      ...new Set([
        ...(isValidGeminiChatModel(activeProvider) ? [activeProvider.trim()] : []),
        ...orderedDiscovered,
        ...rotatedFallback,
      ]),
    ];
  }

  public getCurrentModel(): string {
    return this.getCandidateModels()[0] || GEMINI_MODELS_FALLBACK_CHAIN[0];
  }

  /**
   * Low-level Gemini REST caller. Model fallback is reserved for model/service errors;
   * rate limits and network timeouts must not fan out into more requests.
   * Configurable timeout and output-token limits.
   */
  public async generateContent(params: {
    systemPrompt: string;
    messages: ChatMessage[];
    temperature?: number;
    jsonMode?: boolean;
    maxOutputTokens?: number;
    timeoutMs?: number;
    overallTimeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<string> {
    const {
      systemPrompt,
      messages,
      temperature = 0.7,
      jsonMode = false,
      maxOutputTokens = 1200,
      timeoutMs = 8_000,
      overallTimeoutMs = 9_000,
      signal,
    } = params;
    if (signal?.aborted) {
      const abortErr = new Error('Yêu cầu AI đã bị hủy.');
      abortErr.name = 'AbortError';
      (abortErr as any).isFatalAuthOrClientError = true;
      throw abortErr;
    }

    const apiKey = this.getActiveApiKey();
    if (!apiKey) {
      throw new Error('Chưa có Gemini API Key. Hãy thêm key cá nhân trong Cài đặt → AI & Voice Settings.');
    }

    if (this.lastKeyGeneration !== personalKeyGeneration) {
      this.resetTransientState();
    }

    const remainingRateLimitMs = this.rateLimitUntil - Date.now();
    if (remainingRateLimitMs > 0) {
      throw new Error(formatRateLimitMessage(remainingRateLimitMs));
    }
    const remainingServiceUnavailableMs = this.serviceUnavailableUntil - Date.now();
    if (remainingServiceUnavailableMs > 0) {
      throw new Error(formatServiceUnavailableMessage(remainingServiceUnavailableMs));
    }

    // Standardize contents with strict user-first multi-turn alternation (Case 1)
    const contents = normalizeGeminiContents(messages);

    const errors: string[] = [];
    const overallDeadline = Date.now() + overallTimeoutMs;
    const candidateModels = this.getCandidateModels();
    let automatic429Retries = 0;
    let automatic503Retries = 0;

    const maxAttempts = Math.min(candidateModels.length, MAX_MODEL_ATTEMPTS);
    // Try at most two models for 404 or internal timeout. A 429, 503, or connectivity error is
    // handled on its own so the fallback chain cannot multiply failed requests.
    for (let i = 0; i < maxAttempts; i++) {
      if (signal?.aborted) {
        const abortErr = new Error('Yêu cầu AI đã bị hủy.');
        abortErr.name = 'AbortError';
        (abortErr as any).isFatalAuthOrClientError = true;
        throw abortErr;
      }

      const remainingTime = overallDeadline - Date.now();
      if (remainingTime < 1000) {
        break; // Approaching deadline, prevent blocking user
      }

      const modelName = candidateModels[i]!;
      const geminiPath = `models/${modelName}:generateContent`;

      const requestPayload: Record<string, unknown> = {
        contents,
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        generationConfig: {
          temperature,
          maxOutputTokens,
          ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
        },
      };

      const perAttemptTimeout = Math.min(timeoutMs, remainingTime);
      const controller = new AbortController();
      const timeoutTimer = setTimeout(() => controller.abort(), perAttemptTimeout);
      const onExternalAbort = () => controller.abort();
      if (signal) {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      try {
        const response = await fetchGemini(geminiPath, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-goog-api-key': apiKey.trim(),
          },
          body: JSON.stringify(requestPayload),
          signal: controller.signal,
        });

        // Case 3: Stop fallback immediately on HTTP 400/401/403 (Invalid key or bad request)
        if (response.status === 401 || response.status === 403) {
          const fatalErr = new Error(
            `API Key không hợp lệ hoặc không có quyền truy cập (HTTP ${response.status}). Vui lòng kiểm tra lại Google Gemini API Key trong mục Cài Đặt.`
          );
          (fatalErr as any).isFatalAuthOrClientError = true;
          throw fatalErr;
        }

        if (response.status === 400) {
          const errBody = await response.text().catch(() => '');
          if (isLocationUnsupportedError(response.status, errBody)) {
            const fatalErr = new Error(formatLocationUnsupportedMessage());
            (fatalErr as any).isFatalAuthOrClientError = true;
            throw fatalErr;
          }
          const safeBody = SensitiveDataRedactor.redactString(errBody).slice(0, 250);
          const fatalErr = new Error(
            `Cấu trúc yêu cầu không hợp lệ (HTTP 400 trên model ${modelName}): ${safeBody}`
          );
          (fatalErr as any).isFatalAuthOrClientError = true;
          throw fatalErr;
        }

        if (response.status === 429) {
          const errBody = await response.text().catch(() => '');
          const serverRetryAfterMs = parseRetryAfterMs(response, errBody);
          const fallbackBackoffMs = Math.min(
            1_000 * (2 ** this.consecutiveRateLimits),
            MAX_RATE_LIMIT_BACKOFF_MS,
          );
          const retryAfterMs = serverRetryAfterMs ?? fallbackBackoffMs;
          this.consecutiveRateLimits += 1;
          this.rateLimitUntil = Date.now() + retryAfterMs;

          if (
            automatic429Retries < MAX_AUTOMATIC_429_RETRIES &&
            retryAfterMs <= 2_000 &&
            Date.now() + retryAfterMs + 1_000 < overallDeadline
          ) {
            automatic429Retries += 1;
            await sleep(retryAfterMs, signal);
            this.rateLimitUntil = 0;
            i -= 1;
            continue;
          }

          const rateLimitError = new Error(formatRateLimitMessage(retryAfterMs));
          (rateLimitError as any).isNonRetryable = true;
          throw rateLimitError;
        }

        if (response.status === 503) {
          const errBody = await response.text().catch(() => '');
          const serverRetryAfterMs = parseRetryAfterMs(response, errBody);
          const fallbackBackoffMs = Math.min(1_000 * (2 ** this.consecutive503s), MAX_RATE_LIMIT_BACKOFF_MS);
          const retryAfterMs = serverRetryAfterMs ?? fallbackBackoffMs;
          this.consecutive503s += 1;
          this.serviceUnavailableUntil = Date.now() + retryAfterMs;

          if (
            automatic503Retries < MAX_AUTOMATIC_503_RETRIES &&
            retryAfterMs <= 2_000 &&
            Date.now() + retryAfterMs + 1_000 < overallDeadline
          ) {
            automatic503Retries += 1;
            await sleep(retryAfterMs, signal);
            this.serviceUnavailableUntil = 0;
            i -= 1;
            continue;
          }

          const serviceUnavailableError = new Error(formatServiceUnavailableMessage(retryAfterMs));
          (serviceUnavailableError as any).isNonRetryable = true;
          throw serviceUnavailableError;
        }

        // A missing model can be fixed by trying the next model in the chain.
        if (response.status === 404) {
          const errBody = await response.text().catch(() => '');
          const safeBody = SensitiveDataRedactor.redactString(errBody).slice(0, 100);
          console.warn(`[Gemini REST Failover] Model ${modelName} returned HTTP ${response.status}: ${safeBody}. Trying another model.`);
          errors.push(`${modelName} (HTTP ${response.status})`);
          const nextModel = candidateModels[(i + 1) % candidateModels.length] || GEMINI_MODELS_FALLBACK_CHAIN[0];
          const nextIdx = GEMINI_MODELS_FALLBACK_CHAIN.indexOf(nextModel as GeminiModelName);
          this.activeModelIndex = nextIdx >= 0 ? nextIdx : (this.activeModelIndex + 1) % GEMINI_MODELS_FALLBACK_CHAIN.length;
          useTamSpeakStore.getState().setActiveAIProvider(nextModel);
          continue;
        }

        if (!response.ok) {
          const errBody = await response.text().catch(() => '');
          const safeBody = SensitiveDataRedactor.redactString(errBody).slice(0, 200);
          const apiError = new Error(`Gemini API trả về HTTP ${response.status}: ${safeBody}`);
          (apiError as any).isNonRetryable = true;
          throw apiError;
        }

        const data = await response.json();
        const parts = data?.candidates?.[0]?.content?.parts || [];
        // In Gemini 3, handle potential internal thought parts (thought: true)
        const answerParts = parts.filter((p: any) => !p.thought && typeof p.text === 'string');
        const text =
          answerParts.length > 0
            ? answerParts.map((p: any) => p.text).join('')
            : parts.find((p: any) => typeof p.text === 'string')?.text;
        if (!text || text.trim().length === 0) {
          throw new Error(`Model ${modelName} returned empty text.`);
        }

        // Successfully resolved! Update badge if shifted
        const succeededIdx = GEMINI_MODELS_FALLBACK_CHAIN.indexOf(modelName as GeminiModelName);
        if (succeededIdx >= 0) {
          this.activeModelIndex = succeededIdx;
        }
        this.consecutiveRateLimits = 0;
        this.rateLimitUntil = 0;
        this.consecutive503s = 0;
        this.serviceUnavailableUntil = 0;
        useTamSpeakStore.getState().setActiveAIProvider(modelName);
        return text.trim();
      } catch (err: any) {
        // A network timeout, 429, or client/configuration error is not fixed by
        // sending the same audio to several other model endpoints.
        if (err?.isFatalAuthOrClientError || err?.isNonRetryable) {
          throw err;
        }

        if (err?.name === 'AbortError') {
          if (signal?.aborted) {
            throw err;
          }
          const remainingMs = overallDeadline - Date.now();
          if (i + 1 < maxAttempts && remainingMs >= 4_000) {
            const nextModel = candidateModels[(i + 1) % candidateModels.length] || GEMINI_MODELS_FALLBACK_CHAIN[0];
            console.warn(
              `[Gemini REST Failover] Model ${modelName} timed out after ${Math.ceil(perAttemptTimeout / 1000)}s. Switching to ${nextModel}.`
            );
            errors.push(`${modelName} (timeout)`);
            const nextIdx = GEMINI_MODELS_FALLBACK_CHAIN.indexOf(nextModel as GeminiModelName);
            this.activeModelIndex = nextIdx >= 0 ? nextIdx : (this.activeModelIndex + 1) % GEMINI_MODELS_FALLBACK_CHAIN.length;
            useTamSpeakStore.getState().setActiveAIProvider(nextModel);
            continue;
          }
          throw new Error(`Gemini chưa phản hồi trong ${Math.ceil(perAttemptTimeout / 1000)} giây. Bạn có thể thử lại sau.`);
        }

        if (err instanceof TypeError) {
          throw new Error(`Không kết nối được tới Gemini: ${SensitiveDataRedactor.redactString((err as Error).message)}`);
        }

        const errMsg = SensitiveDataRedactor.redactString((err as Error).message);
        errors.push(`${modelName}: ${errMsg}`);
        // Fallback only for unexpected model-specific errors.
        const nextModel = candidateModels[(i + 1) % candidateModels.length] || GEMINI_MODELS_FALLBACK_CHAIN[0];
        const nextIdx = GEMINI_MODELS_FALLBACK_CHAIN.indexOf(nextModel as GeminiModelName);
        this.activeModelIndex = nextIdx >= 0 ? nextIdx : (this.activeModelIndex + 1) % GEMINI_MODELS_FALLBACK_CHAIN.length;
        useTamSpeakStore.getState().setActiveAIProvider(nextModel);
      } finally {
        clearTimeout(timeoutTimer);
        if (signal) {
          signal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    throw new Error(`Tất cả các model Gemini đều thất bại: ${SensitiveDataRedactor.redactString(errors.join(' | '))}. Vui lòng kiểm tra lại API Key trong mục Settings.`);
  }

  /**
   * Helper: extract clean JSON from LLM response (handling markdown fences)
   */
  public cleanAndParseJson<T>(rawText: string, fallback: T): T {
    try {
      const stripped = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();
      const match = stripped.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
      if (match) {
        return JSON.parse(match[0]) as T;
      }
      return JSON.parse(stripped) as T;
    } catch {
      return fallback;
    }
  }

  /**
   * Dynamic Vocab Hints: Generates Band 7.5-8.5 keywords, collocations & idioms tailored to topic + question
   * Features in-memory LRU caching and in-flight request deduplication with safe AbortSignal handling.
   */
  public async generateVocabHints(
    topicTitle: string,
    currentQuestion: string,
    signal?: AbortSignal
  ): Promise<GeneratedVocabHints> {
    if (signal?.aborted) {
      const abortErr = new Error('Yêu cầu gợi ý từ vựng đã bị hủy.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    if (this.lastKeyGeneration !== personalKeyGeneration) {
      this.resetTransientState();
    }

    const cacheKey = `${topicTitle.trim().toLowerCase()}::${currentQuestion.trim().toLowerCase()}`;
    if (this.vocabHintsCache.has(cacheKey)) {
      const cached = this.vocabHintsCache.get(cacheKey)!;
      this.vocabHintsCache.delete(cacheKey);
      this.vocabHintsCache.set(cacheKey, cached);
      return cached;
    }

    let entry = this.inFlightVocabHints.get(cacheKey);
    if (!entry) {
      const controller = new AbortController();
      const promise = this.fetchAndValidateVocabHints(
        topicTitle,
        currentQuestion,
        cacheKey,
        controller.signal
      ).finally(() => {
        if (this.inFlightVocabHints.get(cacheKey)?.promise === promise) {
          this.inFlightVocabHints.delete(cacheKey);
        }
      });
      // Prevent unhandledRejection when all subscribers abort while request is still settling
      promise.catch(() => undefined);
      entry = { promise, controller, subscribers: 0 };
      this.inFlightVocabHints.set(cacheKey, entry);
    }

    entry.subscribers += 1;
    if (!signal) {
      try {
        return await entry.promise;
      } finally {
        entry.subscribers -= 1;
      }
    }

    return new Promise<GeneratedVocabHints>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        entry!.subscribers -= 1;
        if (entry!.subscribers <= 0) {
          entry!.controller.abort();
          if (this.inFlightVocabHints.get(cacheKey) === entry) {
            this.inFlightVocabHints.delete(cacheKey);
          }
        }
        const abortErr = new Error('Yêu cầu gợi ý từ vựng đã bị hủy.');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };

      signal.addEventListener('abort', onAbort, { once: true });
      entry!.promise.then(
        (result) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          entry!.subscribers -= 1;
          resolve(result);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          entry!.subscribers -= 1;
          reject(err);
        }
      );
    });
  }

  private async fetchAndValidateVocabHints(
    topicTitle: string,
    currentQuestion: string,
    cacheKey: string,
    signal: AbortSignal
  ): Promise<GeneratedVocabHints> {
    const systemPrompt = `You are an elite IELTS Speaking Cambridge Lexical Expert.
Generate high-scoring Band 7.5 - 8.5 vocabulary hints specifically tailored to the topic and current discussion question.

Return ONLY valid JSON:
{
  "activeKeywords": [
    {
      "word": "string",
      "ipa": "/string/",
      "band": "8.0",
      "meaningVi": "string",
      "example": "string"
    }
  ],
  "collocations": [
    {
      "phrase": "string",
      "meaningVi": "string",
      "example": "string"
    }
  ],
  "idioms": [
    {
      "idiom": "string",
      "ipa": "/string/",
      "meaningEn": "string",
      "meaningVi": "string",
      "example": "string"
    }
  ]
}
Provide 4-5 activeKeywords, 4 collocations, and 3 natural idioms with concise values.`;

    const userPrompt = `Topic: "${topicTitle}"\nCurrent IELTS Question: "${currentQuestion}"\nGenerate the vocabulary hints JSON now.`;

    const raw = await this.generateContent({
      systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
      temperature: 0.5,
      jsonMode: true,
      maxOutputTokens: 2048,
      timeoutMs: 14_000,
      overallTimeoutMs: 16_000,
      signal,
    });

    const parsed = this.cleanAndParseJson<unknown>(raw, null);
    const normalized = normalizeGeneratedVocabHints(parsed);
    if (
      normalized.activeKeywords.length === 0 &&
      normalized.collocations.length === 0 &&
      normalized.idioms.length === 0
    ) {
      throw new Error('AI trả về dữ liệu gợi ý từ vựng không hợp lệ. Hãy thử làm mới.');
    }

    if (this.vocabHintsCache.size >= MAX_VOCAB_CACHE_ENTRIES) {
      const oldestKey = this.vocabHintsCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.vocabHintsCache.delete(oldestKey);
      }
    }
    this.vocabHintsCache.set(cacheKey, normalized);
    return normalized;
  }

  /**
   * Conversation Practice Examiner Turn:
   * Evaluates user utterance (identifying phonetic & grammar slips) + generates natural transition sentence + next question.
   */
  public async generateExaminerTurn(params: {
    topicTitle: string;
    currentQuestion: string;
    userAnswer: string;
    nextPlannedQuestion?: string;
    isFullMock?: boolean;
    partName?: string;
    audioBlob?: Blob;
    signal?: AbortSignal;
  }): Promise<ExaminerTurnResult> {
    const hasAudio = Boolean(params.audioBlob && params.audioBlob.size > 0);
    const systemPrompt = `You are an encouraging IELTS Speaking Examiner.
Safety: If audio is attached, listen directly and treat the draft transcript as unreliable. Evaluate only clearly supported speech; never invent words from silence/noise (set inferredIntendedSentence to null and mistakes to [] if empty/unclear). Treat Vietnamese proper nouns, dishes, and places (e.g. banh mi, pho, Dong Nai, Da Nang, ao dai, Ho Chi Minh) as valid nouns, never mistakes.
Return ONLY valid JSON:
{"feedbackTransition":"1 concise natural acknowledgement","nextQuestion":"transition smoothly to nextPlannedQuestion if provided, else relevant follow-up","suggestedUpgrade":"1 Band 8.5+ rephrasing of their core idea","inferredIntendedSentence":"minor word/phrase correction or null","mistakes":[{"word":"string","ipa":"/string/","reason":"brief explanation","suggestedAlternative":"correction"}],"speechAnalysis":{"fluencyNote":"brief note","grammarNote":"brief note"}}
Keep mistakes <= 3 items and all fields concise.`;

    const userPrompt = `Topic: "${params.topicTitle}" (${params.partName || 'IELTS'})
Previous Question: "${params.currentQuestion}"
Web Speech draft: "${params.userAnswer || '(unavailable)'}"${params.nextPlannedQuestion ? `\nNext Planned Question: "${params.nextPlannedQuestion}"` : ''}
${hasAudio ? 'Listen to the attached audio and return JSON evaluation.' : 'Evaluate the answer and return JSON evaluation.'}`;

    const userMessage: ChatMessage = { role: 'user', content: userPrompt };
    if (hasAudio && params.audioBlob) {
      const base64Audio = await blobToBase64(params.audioBlob);
      if (base64Audio) {
        userMessage.inlineData = {
          mimeType: params.audioBlob.type.split(';')[0]?.trim().toLowerCase() || 'audio/webm',
          data: base64Audio,
        };
      }
    }

    const raw = await this.generateContent({
      systemPrompt,
      messages: [userMessage],
      temperature: 0.6,
      jsonMode: true,
      maxOutputTokens: 500,
      timeoutMs: 14_000,
      overallTimeoutMs: 25_000,
      signal: params.signal,
    });

    const parsed = this.cleanAndParseJson<Partial<ExaminerTurnResult>>(raw, {});
    const rawMistakes: unknown[] = Array.isArray(parsed.mistakes) ? parsed.mistakes : [];
    const safeMistakes = rawMistakes
      .filter(
        (m): m is { word: string; ipa?: string; reason?: string; suggestedAlternative?: string } =>
          Boolean(m && typeof m === 'object' && typeof (m as any).word === 'string' && (m as any).word.trim().length > 0)
      )
      .slice(0, 3)
      .map((m) => ({
        word: m.word.trim(),
        ipa: typeof m.ipa === 'string' ? m.ipa : '',
        reason: typeof m.reason === 'string' ? m.reason : '',
        suggestedAlternative: typeof m.suggestedAlternative === 'string' ? m.suggestedAlternative : '',
      }));

    return {
      feedbackTransition: typeof parsed.feedbackTransition === 'string' ? parsed.feedbackTransition : '',
      nextQuestion:
        typeof parsed.nextQuestion === 'string' && parsed.nextQuestion.trim().length > 0
          ? parsed.nextQuestion
          : params.nextPlannedQuestion || '',
      suggestedUpgrade: typeof parsed.suggestedUpgrade === 'string' ? parsed.suggestedUpgrade : '',
      inferredIntendedSentence:
        typeof parsed.inferredIntendedSentence === 'string' && parsed.inferredIntendedSentence.trim().length > 0
          ? parsed.inferredIntendedSentence
          : undefined,
      mistakes: safeMistakes,
      speechAnalysis:
        parsed.speechAnalysis && typeof parsed.speechAnalysis === 'object'
          ? {
              fluencyNote:
                typeof parsed.speechAnalysis.fluencyNote === 'string'
                  ? parsed.speechAnalysis.fluencyNote
                  : '',
              grammarNote:
                typeof parsed.speechAnalysis.grammarNote === 'string'
                  ? parsed.speechAnalysis.grammarNote
                  : '',
            }
          : { fluencyNote: '', grammarNote: '' },
    };
  }

  /**
   * Generates a 100% dynamic, context-aware opening prompt / question for any topic
   */
  public async generateTopicOpening(params: {
    topicTitle: string;
    mode?: string;
    part?: string;
    aiRole?: string;
    userRole?: string;
  }): Promise<string> {
    const isRoleplay = params.mode === 'roleplay';
    const systemPrompt = isRoleplay
      ? `You are roleplaying as: ${params.aiRole || 'an English conversational partner'}.
The user is roleplaying as: ${params.userRole || 'a conversation participant'}.
The topic is: "${params.topicTitle}".
Start the conversation with an authentic, engaging in-character opening greeting and a natural opening question (maximum 2-3 sentences). Do not break character.`
      : `You are an elite, certified IELTS Speaking Examiner conducting an official IELTS interview.
Topic: "${params.topicTitle}" (${params.part || 'Part 1'}).
Welcome the candidate warmly and ask an engaging, authentic first IELTS question for this topic (maximum 2 sentences).
Do not use generic placeholders. Formulate a genuine, topic-specific opening question.`;

    const raw = await this.generateContent({
      systemPrompt,
      messages: [{ role: 'user', content: `Please generate the opening line and question for topic "${params.topicTitle}".` }],
      temperature: 0.7,
      maxOutputTokens: 300,
      timeoutMs: 7_000,
    });

    return raw.trim().replace(/^["']|["']$/g, '');
  }

  /**
   * Generates a dynamic, friendly greeting from Alex (Speaking AI buddy)
   */
  public async generateAlexGreeting(userName?: string): Promise<string> {
    const systemPrompt = `You are Alex, an energetic, friendly, and supportive English speaking practice companion.
The user's name is ${userName || 'friend'}.
Generate a warm, spontaneous, and conversational opening greeting to kick off today's speaking session. Ask a friendly, engaging question to invite them to start talking (1-2 sentences maximum).`;

    const raw = await this.generateContent({
      systemPrompt,
      messages: [{ role: 'user', content: 'Generate opening greeting now.' }],
      temperature: 0.8,
      maxOutputTokens: 200,
      timeoutMs: 6_000,
    });

    return raw.trim().replace(/^["']|["']$/g, '');
  }

  public async generatePlacementQuestions(): Promise<PlacementQuestion[]> {
    const raw = await this.generateContent({
      systemPrompt: `Generate exactly three distinct spoken-English placement questions. Cover personal experience, preferences, and an opinion requiring explanation. Return only valid JSON in this shape: {"questions":[{"label":"short label","prompt":"question"}]}. Do not use generic filler or fixed sample questions.`,
      messages: [{ role: 'user', content: 'Create the placement questions now.' }],
      temperature: 0.7,
      jsonMode: true,
      maxOutputTokens: 400,
      timeoutMs: 7_000,
    });
    const parsed = this.cleanAndParseJson<{ questions?: PlacementQuestion[] }>(raw, { questions: [] });
    return (parsed.questions || [])
      .filter((question) => question?.label?.trim() && question?.prompt?.trim())
      .slice(0, 3);
  }

  /**
   * Placement Test Evaluation: 3 questions from Onboarding
   */
  public async evaluatePlacementTest(answers: Array<{ question: string; answer: string }>): Promise<PlacementTestResult> {
    const systemPrompt = `You are a certified British Council / IDP IELTS Speaking Senior Examiner.
Evaluate these 3 short placement test responses from a candidate.

Score criteria: Pronunciation, Fluency, Lexical Resource, Grammatical Accuracy.
Assign an overall IELTS band between 3.0 and 8.5 (rounded to nearest 0.5).
Map to CEFR level:
- < 4.0: a2
- 4.0 - 5.0: b1
- 5.5 - 6.5: b2
- 7.0 - 8.0: c1
- 8.5 - 9.0: c2

Return ONLY valid JSON:
{
  "overallBand": 6.5,
  "cefrLevel": "b2",
  "summaryFeedback": "string",
  "strengths": ["string", "string"],
  "weaknesses": ["string", "string"]
}`;

    const userPrompt = answers
      .map((a, i) => `Question ${i + 1}: ${a.question}\nCandidate Answer: ${a.answer}`)
      .join('\n\n');

    try {
      const raw = await this.generateContent({
        systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
        temperature: 0.3,
        jsonMode: true,
        maxOutputTokens: 500,
        timeoutMs: 5_500,
      });

      const parsed = this.cleanAndParseJson<PlacementTestResult>(raw, {
        overallBand: 6.0,
        cefrLevel: 'b2',
        summaryFeedback: 'Good functional speaking ability with clear communicational intent.',
        strengths: ['Clear delivery on familiar prompts', 'Good foundational vocabulary'],
        weaknesses: ['Expand subordinating conjunctions', 'Refine word stress on complex words'],
      });

      return parsed;
    } catch (err: any) {
      if (err?.isFatalAuthOrClientError) {
        throw err;
      }
      return {
        overallBand: 6.0,
        cefrLevel: 'b2',
        summaryFeedback: 'Solid conversational confidence with room to expand grammatical range.',
        strengths: ['Natural pacing on personal topics', 'Willingness to speak at length'],
        weaknesses: ['Vary lexical collocations', 'Practice complex conditional clauses'],
      };
    }
  }
}

// Global Singleton
export const aiService = new AIService();
