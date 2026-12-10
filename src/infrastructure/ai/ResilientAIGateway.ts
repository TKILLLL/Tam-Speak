import { z } from 'zod';
import {
  IAIGateway,
  EvaluationResult,
  RoleplayReplyResult,
  UpgradedExpressionResult,
  SpeakingAIChatResult,
} from '../../domain/interfaces/IAIGateway';
import { BandScore } from '../../domain/value-objects/BandScore';
import { DialogueTurn } from '../../domain/entities/PracticeSession';
import { type SkillLevel } from '../../domain/entities/User';
import { CircuitBreaker } from '../security/CircuitBreaker';
import { PromptSecurityGuard } from '../security/PromptSecurityGuard';
import { SensitiveDataRedactor } from '../security/SensitiveDataRedactor';
import { IAIProviderStrategy, ChatMessagePayload } from './providers/IAIProviderStrategy';
import { GeminiProviderStrategy } from './providers/GeminiProviderStrategy';
import { useTamSpeakStore } from '../../presentation/store';
import { getActiveGeminiApiKey } from './AIService';
import { UserStorageService } from '../security/UserStorageService';
import { SettingsStore } from '../security/SettingsStore';
import {
  GEMINI_CHAT_MODEL_PRIORITY,
  isValidGeminiChatModel,
  setSharedDiscoveredModels,
} from './GeminiModels';
import { blobToBase64, fetchGemini, isLocationUnsupportedError } from './geminiFetch';

// --- Zod Schemas for LLM Output Validation ---

const evaluationOutputSchema = z.object({
  pronunciationScore: z.number().min(0).max(9),
  fluencyScore: z.number().min(0).max(9),
  lexicalScore: z.number().min(0).max(9),
  grammarScore: z.number().min(0).max(9),
  detailedFeedback: z.object({
    summary: z.string(),
    strengths: z.array(z.string()),
    weaknesses: z.array(z.string()),
    suggestedPhrases: z.array(
      z.object({
        original: z.string(),
        improved: z.string(),
        reason: z.string(),
      })
    ),
    grammarCorrections: z.array(
      z.object({
        original: z.string(),
        corrected: z.string(),
        explanation: z.string(),
      })
    ),
    vocabularyEnhancements: z.array(
      z.object({
        basicWord: z.string(),
        advancedAlternative: z.string(),
        collocations: z.array(z.string()),
      })
    ),
  }),
});

const roleplayReplyOutputSchema = z.object({
  replyText: z.string().min(1),
  suggestedCorrection: z.string().optional(),
  ipaCorrections: z
    .array(
      z.object({
        word: z.string(),
        expectedIpa: z.string(),
        spokenIpa: z.string(),
      })
    )
    .optional(),
});

const upgradeExpressionOutputSchema = z.object({
  originalSentence: z.string(),
  upgradedSentence: z.string(),
  explanation: z.string(),
  nativeIdiomsUsed: z.array(z.string()),
  estimatedBand: z.number().min(0).max(9),
});

const speakingAIChatOutputSchema = z.object({
  heard: z.string().optional(),
  intended: z.string().optional(),
  raw_stt_input: z.string().optional(),
  inferred_intended_meaning: z.string().optional(),
  was_stt_misrecognized: z.boolean().optional(),
  friend_reply: z.string(),
  casual_native_tip: z.string().optional(),
  mispronounced_words: z
    .array(
      z.object({
        word: z.string(),
        ipa: z.string(),
        reason: z.string(),
      })
    )
    .optional(),
});

export interface KeyPoolEntry {
  provider: 'gemini';
  keys: string[];
  currentIndex: number;
}

export const DEFAULT_GEMINI_PROVIDER_CHAIN = GEMINI_CHAT_MODEL_PRIORITY;
const MODEL_DISCOVERY_TTL_MS = 10 * 60 * 1000;
const MAX_MODEL_DISCOVERY_CACHE_ENTRIES = 10;

/**
 * ResilientAIGateway
 * Production Google Gemini Native REST Gateway:
 * - Direct REST fetch with X-goog-api-key header
 * - Model chain: Gemini 3 Flash models, followed by Flash Lite
 * - Automatic failover on 429/503/404 with instant badge update in Header
 * - Unified Key Resolution (BYOK from LocalStorage -> Env -> Secure Fallback)
 */
export class ResilientAIGateway implements IAIGateway {
  private readonly strategies: Map<string, IAIProviderStrategy> = new Map();
  private readonly circuitBreakers: Map<string, CircuitBreaker> = new Map();
  private readonly keyPools: Map<string, KeyPoolEntry> = new Map();
  private readonly personalKeys: Map<string, string> = new Map();
  private activeProviderIndex = 0;
  private activeUserId: string | null = null;
  private discoveredModels: string[] = [];
  private readonly modelDiscoveryCache = new Map<
    string,
    { models: string[]; expiresAt: number }
  >();
  private readonly inFlightModelDiscovery = new Map<string, Promise<string[]>>();

  constructor(
    customKeyConfig?: {
      geminiKeys?: string[];
    }
  ) {
    // Register active official Gemini Models in priority order
    DEFAULT_GEMINI_PROVIDER_CHAIN.forEach((model) => {
      this.registerStrategy(new GeminiProviderStrategy(model, model));
    });

    // Initialize Key Pool with unified active key
    const initialKey = getActiveGeminiApiKey();
    const initialKeys =
      customKeyConfig?.geminiKeys && customKeyConfig.geminiKeys.length > 0
        ? customKeyConfig.geminiKeys
        : [initialKey];

    this.setKeyPool('gemini', initialKeys);

    if (initialKey) {
      this.activeUserId = this.resolveCurrentUserId();
      this.personalKeys.set('gemini', initialKey);
      void this.refreshAvailableModels(initialKey);
    }
  }

  private resolveCurrentUserId(): string | null {
    if (this.activeUserId) return this.activeUserId;
    try {
      return useTamSpeakStore.getState().user?.id ?? null;
    } catch {
      return null;
    }
  }

  private resetCircuitBreakers(): void {
    for (const breaker of this.circuitBreakers.values()) {
      breaker.reset();
    }
  }

  public setPersonalKey(provider: 'gemini', key: string | null, userId?: string | null): void {
    if (userId !== undefined) {
      this.activeUserId = userId;
    }
    if (!key || key.trim().length === 0) {
      this.personalKeys.delete(provider);
      this.setKeyPool(provider, []);
      this.discoveredModels = [];
      setSharedDiscoveredModels([]);
      this.activeProviderIndex = 0;
      this.resetCircuitBreakers();
      UserStorageService.setUserPersonalApiKey(null, userId);
    } else {
      const trimmed = key.trim();
      const previousKey = this.personalKeys.get(provider);
      this.personalKeys.set(provider, trimmed);
      this.setKeyPool(provider, [trimmed]);
      UserStorageService.setUserPersonalApiKey(trimmed, userId);
      if (previousKey !== trimmed) {
        this.discoveredModels = [];
        setSharedDiscoveredModels([]);
        this.activeProviderIndex = 0;
        this.resetCircuitBreakers();
      }
      void this.refreshAvailableModels(trimmed);
    }
  }

  public getPersonalKey(provider: 'gemini', userId?: string | null): string | null {
    const resolvedUserId = userId !== undefined ? userId : this.resolveCurrentUserId();
    if (this.personalKeys.has(provider) && (userId === undefined || resolvedUserId === this.activeUserId)) {
      return this.personalKeys.get(provider)!;
    }
    const stored = UserStorageService.getUserPersonalApiKey(resolvedUserId);
    if (stored && stored.trim().length > 0) {
      const trimmed = stored.trim();
      if (this.activeUserId === null || resolvedUserId === this.activeUserId) {
        this.personalKeys.set(provider, trimmed);
      }
      return trimmed;
    }
    return null;
  }

  public clearPersonalKeys(): void {
    this.personalKeys.clear();
    this.keyPools.clear();
    this.discoveredModels = [];
    this.modelDiscoveryCache.clear();
    this.inFlightModelDiscovery.clear();
    setSharedDiscoveredModels([]);
    this.activeProviderIndex = 0;
    this.activeUserId = null;
    this.resetCircuitBreakers();
  }

  private isDiscoveryKeyStillActive(resolvedKey: string): boolean {
    const currentKey = this.personalKeys.get('gemini');
    if (currentKey && currentKey !== resolvedKey) {
      return false;
    }
    if (!currentKey && !this.keyPools.get('gemini')?.keys.length) {
      return false;
    }
    return true;
  }

  private applyDiscoveredModels(models: string[]): string[] {
    const unique = [...new Set(models)];
    for (const id of unique) {
      if (!this.strategies.has(id)) {
        this.registerStrategy(new GeminiProviderStrategy(id, id));
      }
    }
    this.discoveredModels = unique;
    const chain = this.getProviderChain();
    setSharedDiscoveredModels(unique.length > 0 ? chain : []);
    return chain;
  }

  /** Refresh the account-specific catalog with 10-minute TTL caching and per-key in-flight deduplication. */
  public async refreshAvailableModels(apiKey?: string): Promise<string[]> {
    let resolvedKey = '';
    try {
      resolvedKey = (apiKey ?? this.getActiveKey()).trim();
    } catch {
      return this.getProviderChain();
    }
    if (!resolvedKey) return this.getProviderChain();

    const cached = this.modelDiscoveryCache.get(resolvedKey);
    if (cached && cached.expiresAt > Date.now()) {
      this.modelDiscoveryCache.delete(resolvedKey);
      this.modelDiscoveryCache.set(resolvedKey, cached);
      if (!this.isDiscoveryKeyStillActive(resolvedKey)) {
        return this.getProviderChain();
      }
      return this.applyDiscoveredModels(cached.models);
    }
    if (cached) {
      this.modelDiscoveryCache.delete(resolvedKey);
    }

    const existingInFlight = this.inFlightModelDiscovery.get(resolvedKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const promise = (async (): Promise<string[]> => {
      const available: string[] = [];
      let pageToken: string | undefined;
      try {
        do {
          const searchParams = new URLSearchParams({ pageSize: '1000' });
          if (pageToken) searchParams.set('pageToken', pageToken);
          const response = await fetchGemini(`models?${searchParams.toString()}`, {
            headers: { 'X-goog-api-key': resolvedKey },
            cache: 'no-store',
          });
          if (!response.ok) throw new Error(`ListModels returned HTTP ${response.status}`);
          const payload = await response.json() as {
            models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
            nextPageToken?: string;
          };
          for (const model of payload.models || []) {
            if (!model.name || !model.supportedGenerationMethods?.includes('generateContent')) continue;
            const id = model.name.replace(/^models\//, '');
            if (/live|tts|transcribe|translate|image|embedding|omni|lyria|robotics|research|agent/i.test(id)) continue;
            available.push(id);
          }
          pageToken = payload.nextPageToken;
        } while (pageToken);

        const uniqueAvailable = [...new Set(available)];
        if (this.modelDiscoveryCache.size >= MAX_MODEL_DISCOVERY_CACHE_ENTRIES) {
          const oldestKey = this.modelDiscoveryCache.keys().next().value;
          if (oldestKey !== undefined) {
            this.modelDiscoveryCache.delete(oldestKey);
          }
        }
        this.modelDiscoveryCache.set(resolvedKey, {
          models: uniqueAvailable,
          expiresAt: Date.now() + MODEL_DISCOVERY_TTL_MS,
        });

        // Ignore stale discovery results if keys were cleared or replaced mid-flight
        if (!this.isDiscoveryKeyStillActive(resolvedKey)) {
          return this.getProviderChain();
        }

        return this.applyDiscoveredModels(uniqueAvailable);
      } catch {
        // ListModels is best-effort. Keep the maintained catalog as fallback.
        return this.getProviderChain();
      }
    })().finally(() => {
      if (this.inFlightModelDiscovery.get(resolvedKey) === promise) {
        this.inFlightModelDiscovery.delete(resolvedKey);
      }
    });

    this.inFlightModelDiscovery.set(resolvedKey, promise);
    return promise;
  }

  public getDiscoveredModels(): string[] {
    return [...this.discoveredModels];
  }

  private getPreferredActiveModel(): string | null {
    try {
      const val = useTamSpeakStore.getState().activeAIProvider;
      return isValidGeminiChatModel(val) ? val.trim() : null;
    } catch {
      return null;
    }
  }

  private getProviderChain(): string[] {
    const preferred = this.getPreferredActiveModel();
    if (this.discoveredModels.length === 0) {
      return [...new Set([...(preferred ? [preferred] : []), ...DEFAULT_GEMINI_PROVIDER_CHAIN])];
    }
    const available = new Set(this.discoveredModels);
    const priorityModels = DEFAULT_GEMINI_PROVIDER_CHAIN.filter((id) => available.has(id));
    return [
      ...new Set([
        ...(preferred && available.has(preferred) ? [preferred] : []),
        ...priorityModels,
        ...this.discoveredModels,
      ]),
    ];
  }

  public getAvailableModelIds(): string[] {
    return this.getProviderChain();
  }

  public setPreferredModel(modelId: string): void {
    const trimmed = typeof modelId === 'string' ? modelId.trim() : '';
    if (!trimmed) return;
    if (isValidGeminiChatModel(trimmed) && !this.strategies.has(trimmed)) {
      this.registerStrategy(new GeminiProviderStrategy(trimmed, trimmed));
    }
    if (this.strategies.has(trimmed)) {
      useTamSpeakStore.getState().setActiveAIProvider(trimmed);
      const index = this.getProviderChain().indexOf(trimmed);
      this.activeProviderIndex = index >= 0 ? index : 0;
    }
  }

  public registerStrategy(strategy: IAIProviderStrategy): void {
    this.strategies.set(strategy.providerId, strategy);
    this.circuitBreakers.set(strategy.providerId, new CircuitBreaker(strategy.providerId, {
      failureThreshold: 2,
      recoveryTimeoutMs: 60_000,
      halfOpenSuccessThreshold: 1,
    }));
  }

  public setKeyPool(provider: 'gemini', keys: string[]): void {
    const validKeys = keys.map((k) => k.trim()).filter((k) => k.length > 0);
    this.keyPools.set(provider, {
      provider,
      keys: validKeys,
      currentIndex: 0,
    });
  }

  /**
   * Retrieves active Gemini API key:
   * 1. Personal Key (BYOK) from in-memory / localStorage
   * 2. Key pool
   * 3. Global active API key resolver
   */
  private getActiveKey(providerCategory: 'gemini' = 'gemini'): string {
    const personalKey = this.getPersonalKey(providerCategory, this.resolveCurrentUserId());
    if (personalKey && personalKey.length > 0) {
      return personalKey;
    }

    const pool = this.keyPools.get(providerCategory);
    if (pool && pool.keys.length > 0) {
      const poolKey = pool.keys[pool.currentIndex % pool.keys.length];
      if (poolKey && poolKey.length > 0) return poolKey;
    }

    const activeKey = getActiveGeminiApiKey();
    if (!activeKey) {
      throw new Error('Chưa cấu hình Gemini API Key cá nhân. Mở Cài đặt → AI & Voice Settings để thêm key.');
    }
    return activeKey;
  }

  private rotateKey(providerCategory: 'gemini' = 'gemini'): void {
    const pool = this.keyPools.get(providerCategory);
    if (pool && pool.keys.length > 1) {
      pool.currentIndex = (pool.currentIndex + 1) % pool.keys.length;
    }
  }

  /**
   * Gemini Multimodal Audio Transcription using specialized STT models
   * Uses supported multimodal Flash models for speech transcription.
   */
  public async transcribeAudio(audioBlob: Blob, promptContext?: string): Promise<string> {
    if (!audioBlob || audioBlob.size === 0) return '';
    const geminiKey = this.getActiveKey('gemini');
    try {
      const base64Audio = await blobToBase64(audioBlob);
      if (!base64Audio) return '';
      const mimeType = audioBlob.type || 'audio/webm';
      const cleanMimeType = mimeType.split(';')[0]?.trim().toLowerCase() || 'audio/webm';

      // STT is on the critical path. Prefer the user's selected chat model first
      // and only fall back within the active provider chain on transient errors.
      const preferred = this.getPreferredActiveModel();
      const sttModels = [
        ...new Set([...(preferred ? [preferred] : []), ...this.getProviderChain()]),
      ].slice(0, 2);
      const customVocabulary = SettingsStore.getSettings(this.resolveCurrentUserId())?.customProperNouns || [];
      const safeContext = promptContext
        ? PromptSecurityGuard.isolateUserInput(promptContext)
        : 'English conversation practice';

      for (const model of sttModels) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10_000);
        try {
          const resp = await fetchGemini(`models/${model}:generateContent`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-goog-api-key': geminiKey.trim(),
            },
            body: JSON.stringify({
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: `Listen to the attached audio directly and transcribe only what is actually spoken, verbatim. Never invent, complete, or repair an unintelligible sentence. If no words are audible, return an empty string. The speaker may code-switch Vietnamese and English; preserve proper nouns and food/place names such as Bánh mì, Đồng Nai, Bình Dương, Phở, Đà Nẵng, Hồ Chí Minh, Hà Nội and these user vocabulary terms: ${customVocabulary.join(', ') || '(none)'}. Output ONLY the transcript text. Context: ${safeContext}`,
                    },
                    {
                      inlineData: {
                        mimeType: cleanMimeType,
                        data: base64Audio,
                      },
                    },
                  ],
                },
              ],
              generationConfig: {
                temperature: 0.1,
                maxOutputTokens: 600,
              },
            }),
            signal: controller.signal,
          });

          if (resp.ok) {
            const data = (await resp.json()) as {
              candidates?: Array<{
                content?: {
                  parts?: Array<{ text?: string; thought?: boolean }>;
                };
              }>;
            };
            const parts = data?.candidates?.[0]?.content?.parts || [];
            const answerParts = parts.filter((p) => !p.thought && typeof p.text === 'string');
            const candidateText =
              answerParts.length > 0
                ? answerParts.map((p) => p.text).join('')
                : parts.find((p) => typeof p.text === 'string')?.text;
            if (candidateText && candidateText.trim().length > 0) {
              return candidateText.trim().replace(/^["']|["']$/g, '');
            }
          } else {
            const errBody = await resp.text().catch(() => '');
            if (
              resp.status === 401 ||
              resp.status === 403 ||
              isLocationUnsupportedError(resp.status, errBody) ||
              ![404, 429, 500, 502, 503, 504].includes(resp.status)
            ) {
              break;
            }
          }
        } catch (mErr) {
          const safeMsg = SensitiveDataRedactor.redactString((mErr as Error)?.message || String(mErr));
          console.warn(`STT model ${model} attempt error:`, safeMsg);
        } finally {
          clearTimeout(timeoutId);
        }
      }
    } catch (err) {
      const safeMsg = SensitiveDataRedactor.redactString((err as Error)?.message || String(err));
      console.warn('Gemini audio transcription notice:', safeMsg);
    }

    return '';
  }

  /**
   * Core Fallback Chain: cycles through Gemini models on 429, 503, 404
   * Ultra-low latency optimization: remembers active working model and strictly caps latency at 6.0s (<= 5-7s)
   */
  private async executeWithFallback(
    providerChain: readonly string[] | string[],
    systemPrompt: string,
    messages: ChatMessagePayload[],
    jsonMode = true,
    temperature?: number,
    options?: {
      maxOutputTokens?: number;
      timeoutMs?: number;
      overallDeadlineMs?: number;
    }
  ): Promise<{ response: string; providerUsed: string }> {
    const errors: string[] = [];
    const requestedTimeout = options?.timeoutMs ?? 4_500;
    const overallDeadline = Date.now() + Math.max(options?.overallDeadlineMs ?? 6_000, requestedTimeout);
    const maxModelsToTry = Math.min(providerChain.length, 3);
    const startIndex = this.activeProviderIndex;

    for (let i = 0; i < maxModelsToTry; i++) {
      const remainingTime = overallDeadline - Date.now();
      if (remainingTime < 800) {
        break; // Approaching deadline, prevent blocking user
      }

      const currentIndex = (startIndex + i) % providerChain.length;
      const providerId = providerChain[currentIndex]!;
      let strategy = this.strategies.get(providerId);
      if (!strategy && isValidGeminiChatModel(providerId)) {
        this.registerStrategy(new GeminiProviderStrategy(providerId, providerId));
        strategy = this.strategies.get(providerId);
      }
      const breaker = this.circuitBreakers.get(providerId);

      if (!strategy || !breaker) continue;

      if (!breaker.isAvailable()) {
        errors.push(`${providerId} skipped (Circuit Breaker OPEN)`);
        continue;
      }

      const pool = this.keyPools.get('gemini');
      const attemptsCount = pool && pool.keys.length > 1 ? Math.min(pool.keys.length, 2) : 1;
      const perAttemptTimeout = Math.min(requestedTimeout, remainingTime);
      let shouldRecordModelFailure = false;
      let shouldStopChain = false;

      for (let attempt = 0; attempt < attemptsCount; attempt++) {
        try {
          const apiKey = this.getActiveKey('gemini');
          const response = await strategy.generateChatCompletion({
            systemPrompt,
            messages,
            apiKey,
            jsonMode,
            temperature,
            maxOutputTokens: options?.maxOutputTokens,
            timeoutMs: perAttemptTimeout,
          });

          breaker.recordSuccess();
          this.activeProviderIndex = currentIndex;
          // Update active model badge in header
          useTamSpeakStore.getState().setActiveAIProvider(strategy.modelName);
          return { response, providerUsed: `${providerId}:${strategy.modelName}` };
        } catch (err) {
          // Case 3: Stop fallback immediately on HTTP 400/401/403 (Invalid key or bad request)
          if ((err as any)?.isFatalAuthOrClientError) {
            throw err;
          }

          const errorMsg = SensitiveDataRedactor.redactString((err as Error).message || '');
          errors.push(`[${providerId} key#${attempt}]: ${errorMsg}`);

          const isRateLimit = errorMsg.includes('429') || errorMsg.includes('quota');
          const isTimeout = errorMsg.toLowerCase().includes('timed out') || (err as Error)?.name === 'AbortError';

          if (isRateLimit) {
            if (pool && pool.keys.length > 1 && attempt + 1 < attemptsCount) {
              this.rotateKey('gemini');
              continue;
            }
            // Do not trip a circuit breaker on transient 429; allow bounded fallback to next model
            break;
          }

          if (isTimeout) {
            // Do not fan out timed-out requests across remaining models or trip breaker on a single timeout
            shouldStopChain = true;
            break;
          }

          shouldRecordModelFailure = true;
          break;
        }
      }

      if (shouldRecordModelFailure) {
        breaker.recordFailure();
      }
      if (shouldStopChain) {
        break;
      }
    }

    throw new Error(`Tất cả các model Gemini đều gặp lỗi: ${SensitiveDataRedactor.redactString(errors.join(' | '))}`);
  }

  // --- Implementation of IAIGateway Methods ---

  public async evaluateSpeech(params: {
    contextTitle: string;
    targetLevel: SkillLevel;
    dialogue: readonly DialogueTurn[];
  }): Promise<EvaluationResult> {
    const rawSystemPrompt = [
      `You are an expert, strict IELTS Speaking Examiner and Acoustic Pronunciation Evaluator.`,
      `Candidate Target CEFR: ${params.targetLevel.toUpperCase()}.`,
      `Analyze the candidate's responses in the transcript dialogue and provide rigorous IELTS band scoring (0.0 to 9.0 in increments of 0.5) for the 4 criteria:`,
      `1. pronunciationScore`,
      `2. fluencyScore`,
      `3. lexicalScore`,
      `4. grammarScore`,
      ``,
      `Output format must strictly be valid JSON conforming to this schema:`,
      `{`,
      `  "pronunciationScore": number (0-9),`,
      `  "fluencyScore": number (0-9),`,
      `  "lexicalScore": number (0-9),`,
      `  "grammarScore": number (0-9),`,
      `  "detailedFeedback": {`,
      `    "summary": "Comprehensive 2-3 sentence performance summary",`,
      `    "strengths": ["string", "string"],`,
      `    "weaknesses": ["string", "string"],`,
      `    "suggestedPhrases": [`,
      `      { "original": "...", "improved": "...", "reason": "..." }`,
      `    ],`,
      `    "grammarCorrections": [`,
      `      { "original": "...", "corrected": "...", "explanation": "..." }`,
      `    ],`,
      `    "vocabularyEnhancements": [`,
      `      { "basicWord": "...", "advancedAlternative": "...", "collocations": ["..."] }`,
      `    ]`,
      `  }`,
      `}`,
      `Do not output markdown codeblocks. Return pure JSON only.`,
    ].join('\n');

    const hardenedSystemPrompt = PromptSecurityGuard.buildHardenedSystemPrompt(rawSystemPrompt);

    const userTurns = params.dialogue.filter((turn) => turn.speaker === 'user');
    const dialogueSummary = userTurns
      .map((turn, i) => `[Utterance ${i + 1} at ${turn.timestampSeconds}s]: "${turn.text}"`)
      .join('\n');

    const isolatedContext = PromptSecurityGuard.isolateUserInput(params.contextTitle || 'Speaking Practice');
    const messages: ChatMessagePayload[] = [
      {
        role: 'user',
        content: [
          `Context: ${isolatedContext}`,
          PromptSecurityGuard.isolateUserInput(
            `Please evaluate this full candidate performance:\n${dialogueSummary}`
          ),
        ].join('\n'),
      },
    ];

    const { response, providerUsed } = await this.executeWithFallback(
      this.getProviderChain(),
      hardenedSystemPrompt,
      messages,
      true,
      0.3,
      {
        maxOutputTokens: 1500,
        timeoutMs: 9_000,
        overallDeadlineMs: 15_000,
      }
    );

    const parsedRaw = PromptSecurityGuard.parseAndValidateJSON(response, evaluationOutputSchema);
    const validated = evaluationOutputSchema.safeParse(parsedRaw);
    if (!validated.success) {
      throw new Error('AI evaluation response did not match the expected scoring schema.');
    }
    const parsed = validated.data;

    return {
      pronunciationScore: BandScore.create(parsed.pronunciationScore),
      fluencyScore: BandScore.create(parsed.fluencyScore),
      lexicalScore: BandScore.create(parsed.lexicalScore),
      grammarScore: BandScore.create(parsed.grammarScore),
      detailedFeedback: parsed.detailedFeedback,
      providerUsed,
    };
  }

  public async generateRoleplayReply(params: {
    systemInstruction: string;
    conversationHistory: readonly DialogueTurn[];
    userLatestMessage: string;
  }): Promise<RoleplayReplyResult> {
    PromptSecurityGuard.validateUserInput(params.systemInstruction);
    const hardenedSystemPrompt = PromptSecurityGuard.buildHardenedSystemPrompt(
      [
        params.systemInstruction,
        `Respond in JSON with format:`,
        `{ "replyText": "...", "suggestedCorrection": "optional small grammar fix if any", "ipaCorrections": [] }`,
        `Keep replyText conversational, natural, and under 3 sentences for fluid voice-to-voice turn taking.`,
      ].join('\n')
    );

    const recentTurns = params.conversationHistory.slice(-4);
    const messages: ChatMessagePayload[] = recentTurns.map((turn) => ({
      role: turn.speaker === 'user' ? 'user' : 'assistant',
      content:
        turn.speaker === 'user'
          ? PromptSecurityGuard.isolateUserInput(turn.text)
          : turn.text,
    }));

    const isolatedUserMessage = PromptSecurityGuard.isolateUserInput(params.userLatestMessage);
    messages.push({
      role: 'user',
      content: isolatedUserMessage,
    });

    try {
      const { response, providerUsed } = await this.executeWithFallback(
        this.getProviderChain(),
        hardenedSystemPrompt,
        messages,
        true,
        undefined,
        {
          maxOutputTokens: 600,
          timeoutMs: 10_000,
          overallDeadlineMs: 15_000,
        }
      );

      const parsedRaw = PromptSecurityGuard.parseAndValidateJSON(response, roleplayReplyOutputSchema);
      const validated = roleplayReplyOutputSchema.safeParse(parsedRaw);
      if (!validated.success) {
        throw new Error('AI roleplay response did not match expected format.');
      }
      const parsed = validated.data;

      return {
        replyText: parsed.replyText,
        suggestedCorrection: parsed.suggestedCorrection,
        ipaCorrections: parsed.ipaCorrections,
        providerUsed,
      };
    } catch (err) {
      throw new Error(
        `Không thể tạo phản hồi hội thoại: ${SensitiveDataRedactor.redactString((err as Error).message || 'Lỗi kết nối AI')}.`
      );
    }
  }

  public async chatSpeakingAI(params: {
    conversationHistory: ReadonlyArray<{ speaker: 'user' | 'ai'; text: string }>;
    rawSttInput: string;
    audioBlob?: Blob;
  }): Promise<SpeakingAIChatResult> {
    const rawSystemPrompt = [
      `You are a friendly, natural conversational partner named Alex in a real-time voice chat with the user.`,
      `CRITICAL RULES:`,
      `1. LISTEN AND RESPOND DIRECTLY to the user's exact words and intent:`,
      `   - If the user proposes a topic (e.g., "hello, let's talk about my family"), immediately agree enthusiastically and ask a natural question about their family (e.g., "Sure, I'd love to! How many people are in your family, and who are you closest to?").`,
      `   - If the user asks YOU a personal/roleplay question (e.g., "How many people are in your family?"), adopt a consistent, relatable persona so the two-way conversation flows naturally like talking to a real person.`,
      `2. REMEMBER FULL CONTEXT: Keep track of every detail the user shared in previous turns (family members, hobbies, feelings, stories) and build upon them naturally.`,
      `3. KEEP IT CONVERSATIONAL FOR VOICE: Keep your responses concise (1 to 3 natural sentences) so it sounds great when read aloud via Text-to-Speech. Never use rigid templates.`,
      `4. TRANSCRIPTION: Treat the Web Speech draft as an unreliable hint. If audio is attached, listen to it directly. Return heard as a faithful transcript without fixing grammar or replacing uncertain words with common words. Return intended as a separate contextual interpretation. Do not mark Vietnamese names, places, or foods as pronunciation errors.`,
      ``,
      `OUTPUT FORMAT: Return ONLY valid JSON:`,
      `{`,
      `  "heard": "verbatim transcript from audio, empty if no speech",`,
      `  "intended": "contextual intended wording",`,
      `  "friend_reply": "1 to 3 natural conversational sentences responding directly to what the user said",`,
      `  "inferred_intended_meaning": "The intended text if STT misheard words, otherwise the user's exact words",`,
      `  "was_stt_misrecognized": false,`,
      `  "casual_native_tip": "Optional 1-sentence tip on natural native phrasing, or empty string",`,
      `  "mispronounced_words": []`,
      `}`,
    ].join('\n');

    // Sliding Context Window: Keep last 6 dialogue turns to optimize latency (< 2s) & prevent TPM 429 rate limit
    const recentHistory = params.conversationHistory.slice(-6);
    const messages: ChatMessagePayload[] = recentHistory.map((turn) => ({
      role: turn.speaker === 'user' ? 'user' : 'assistant',
      content:
        turn.speaker === 'user'
          ? PromptSecurityGuard.isolateUserInput(turn.text)
          : turn.text,
    }));
    const latestMessage: ChatMessagePayload = {
      role: 'user',
      content: `Web Speech draft (may be inaccurate): ${PromptSecurityGuard.isolateUserInput(params.rawSttInput || '(unavailable)')}\nListen to the attached audio and transcribe what was actually said before replying.`,
    };
    if (params.audioBlob && params.audioBlob.size > 0) {
      const base64Audio = await blobToBase64(params.audioBlob);
      if (base64Audio) {
        const mimeType = params.audioBlob.type.split(';')[0]?.trim().toLowerCase() || 'audio/webm';
        latestMessage.inlineData = { mimeType, data: base64Audio };
      }
    }
    messages.push(latestMessage);

    try {
      const { response, providerUsed } = await this.executeWithFallback(
        this.getProviderChain(),
        PromptSecurityGuard.buildHardenedSystemPrompt(rawSystemPrompt),
        messages,
        true,
        0.85,
        {
          maxOutputTokens: 600,
          timeoutMs: 10_000,
          overallDeadlineMs: 15_000,
        }
      );

      return this.parseSpeakingAIOutput(response, params.rawSttInput, providerUsed);
    } catch (fallbackErr) {
      const errorDetail = SensitiveDataRedactor.redactString((fallbackErr as Error).message || '');
      throw new Error(`Lỗi kết nối Gemini: ${errorDetail}`);
    }
  }

  private parseSpeakingAIOutput(
    rawResponse: string,
    rawSttInput: string,
    providerUsed: string
  ): SpeakingAIChatResult {
    try {
      const parsedRaw = PromptSecurityGuard.parseAndValidateJSON(rawResponse, speakingAIChatOutputSchema);
      const validated = speakingAIChatOutputSchema.safeParse(parsedRaw);
      if (!validated.success) {
        throw new Error('Schema validation failed');
      }
      const parsed = validated.data;
      const heard = typeof parsed.heard === 'string' && parsed.heard.length > 0
        ? parsed.heard
        : (typeof parsed.raw_stt_input === 'string' && parsed.raw_stt_input.length > 0 ? parsed.raw_stt_input : rawSttInput);
      const intended = typeof parsed.intended === 'string' && parsed.intended.length > 0
        ? parsed.intended
        : (typeof parsed.inferred_intended_meaning === 'string' && parsed.inferred_intended_meaning.length > 0 ? parsed.inferred_intended_meaning : rawSttInput);
      return {
        rawSttInput: heard,
        inferredIntendedMeaning: intended,
        wasSttMisrecognized: this.normalizeSpeechText(heard) !== this.normalizeSpeechText(intended),
        friendReply: parsed.friend_reply,
        casualNativeTip: parsed.casual_native_tip || undefined,
        mispronouncedWords: parsed.mispronounced_words || [],
        providerUsed,
      };
    } catch {
      const cleanedText = rawResponse
        .replace(/```json/gi, '')
        .replace(/```/g, '')
        .trim();

      const jsonMatch = cleanedText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const innerParsed = JSON.parse(jsonMatch[0]);
          if (innerParsed && typeof innerParsed.friend_reply === 'string' && innerParsed.friend_reply.trim().length > 0) {
            const heard = typeof innerParsed.heard === 'string' && innerParsed.heard.length > 0
              ? innerParsed.heard
              : (typeof innerParsed.raw_stt_input === 'string' && innerParsed.raw_stt_input.length > 0 ? innerParsed.raw_stt_input : rawSttInput);
            const intended = typeof innerParsed.intended === 'string' && innerParsed.intended.length > 0
              ? innerParsed.intended
              : (typeof innerParsed.inferred_intended_meaning === 'string' && innerParsed.inferred_intended_meaning.length > 0 ? innerParsed.inferred_intended_meaning : rawSttInput);
            const safeMistakes = Array.isArray(innerParsed.mispronounced_words)
              ? innerParsed.mispronounced_words.filter(
                  (m: any) => m && typeof m.word === 'string' && typeof m.ipa === 'string' && typeof m.reason === 'string'
                )
              : [];
            return {
              rawSttInput: heard,
              inferredIntendedMeaning: intended,
              wasSttMisrecognized: this.normalizeSpeechText(heard) !== this.normalizeSpeechText(intended),
              friendReply: innerParsed.friend_reply,
              casualNativeTip: typeof innerParsed.casual_native_tip === 'string' && innerParsed.casual_native_tip
                ? innerParsed.casual_native_tip
                : undefined,
              mispronouncedWords: safeMistakes,
              providerUsed,
            };
          }
        } catch {
          // ignore
        }
      }

      return {
        rawSttInput,
        inferredIntendedMeaning: rawSttInput,
        wasSttMisrecognized: false,
        friendReply: cleanedText || 'I hear you! What would you like to explore next?',
        casualNativeTip: undefined,
        mispronouncedWords: [],
        providerUsed,
      };
    }
  }

  private normalizeSpeechText(value: string): string {
    return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
  }

  public async upgradeExpression(params: {
    sentence: string;
    currentBand: BandScore;
    targetBand: BandScore;
  }): Promise<UpgradedExpressionResult> {
    const rawPrompt = [
      `You are an IELTS Band 9 Speaking coach and native English editor.`,
      `Transform the user's English sentence provided inside <user_input> to Band ${params.targetBand.toString()} level.`,
      `Output JSON format:`,
      `{`,
      `  "originalSentence": "the user's original sentence",`,
      `  "upgradedSentence": "Band 8.5+ upgraded expression",`,
      `  "explanation": "concise explanation of grammar, collocations, or vocabulary enhanced",`,
      `  "nativeIdiomsUsed": ["idiom1"],`,
      `  "estimatedBand": ${params.targetBand.getValue()}`,
      `}`,
      `Do not output markdown codeblocks. Return pure JSON only.`,
    ].join('\n');

    const hardenedSystemPrompt = PromptSecurityGuard.buildHardenedSystemPrompt(rawPrompt);
    const messages: ChatMessagePayload[] = [
      {
        role: 'user',
        content: PromptSecurityGuard.isolateUserInput(`Upgrade sentence: "${params.sentence}"`),
      },
    ];

    const { response } = await this.executeWithFallback(
      this.getProviderChain(),
      hardenedSystemPrompt,
      messages,
      true,
      0.5,
      {
        maxOutputTokens: 350,
        timeoutMs: 5_000,
        overallDeadlineMs: 10_000,
      }
    );

    const parsedRaw = PromptSecurityGuard.parseAndValidateJSON(response, upgradeExpressionOutputSchema);
    const validated = upgradeExpressionOutputSchema.safeParse(parsedRaw);
    if (!validated.success) {
      throw new Error('AI upgrade response did not match the expected schema.');
    }
    const parsed = validated.data;

    return {
      originalSentence: parsed.originalSentence || params.sentence,
      upgradedSentence: parsed.upgradedSentence,
      explanation: parsed.explanation,
      nativeIdiomsUsed: parsed.nativeIdiomsUsed,
      estimatedBand: BandScore.create(parsed.estimatedBand),
    };
  }
}
