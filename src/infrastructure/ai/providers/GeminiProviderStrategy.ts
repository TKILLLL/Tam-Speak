import { IAIProviderStrategy, ChatMessagePayload } from './IAIProviderStrategy';
import { SensitiveDataRedactor } from '../../security/SensitiveDataRedactor';
import { normalizeGeminiContents } from '../normalizeGeminiContents';
import {
  fetchGemini,
  formatLocationUnsupportedMessage,
  isLocationUnsupportedError,
} from '../geminiFetch';

export class GeminiProviderStrategy implements IAIProviderStrategy {
  constructor(
    public readonly providerId: string, // e.g. 'gemini_3_8_flash', 'gemini_3_5_flash_lite', 'gemini_3_6_flash'
    public readonly modelName: string   // e.g. 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'
  ) {}

  public async generateChatCompletion(params: {
    systemPrompt: string;
    messages: ChatMessagePayload[];
    apiKey: string;
    temperature?: number;
    jsonMode?: boolean;
    maxOutputTokens?: number;
    timeoutMs?: number;
  }): Promise<string> {
    const {
      systemPrompt,
      messages,
      apiKey,
      temperature = 0.7,
      jsonMode = false,
      maxOutputTokens = 1200,
      timeoutMs = 12_000,
    } = params;

    if (!apiKey || !apiKey.trim()) {
      const fatalErr = new Error('Chưa cấu hình Google Gemini API Key.');
      (fatalErr as any).isFatalAuthOrClientError = true;
      throw fatalErr;
    }

    const geminiPath = `models/${this.modelName}:generateContent`;

    // Standardize multi-turn conversation format with strict user-first alternation
    const contents = normalizeGeminiContents(messages);

    const requestBody: Record<string, unknown> = {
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

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchGemini(geminiPath, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-goog-api-key': apiKey.trim(),
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        const redactedError = SensitiveDataRedactor.redactString(errorText);

        // Immediate stop for non-retryable client/auth errors (Case 3)
        if (response.status === 401 || response.status === 403) {
          const fatalErr = new Error(
            `API Key không hợp lệ hoặc không có quyền truy cập (HTTP ${response.status}). Vui lòng kiểm tra lại Google Gemini API Key trong mục Cài Đặt.`
          );
          (fatalErr as any).isFatalAuthOrClientError = true;
          throw fatalErr;
        }

        if (response.status === 400) {
          const fatalErr = new Error(
            isLocationUnsupportedError(response.status, errorText)
              ? formatLocationUnsupportedMessage()
              : `Gemini API Error [HTTP 400] on model ${this.modelName}: ${redactedError}`
          );
          (fatalErr as any).isFatalAuthOrClientError = true;
          throw fatalErr;
        }

        const retryDelay = redactedError.match(/"retryDelay"\s*:\s*"([^"]+)"/i)?.[1];
        throw new Error(
          `Gemini API Error [${response.status} ${response.statusText}] on model ${this.modelName}${retryDelay ? `; thử lại sau khoảng ${retryDelay}` : ''}: ${redactedError}`
        );
      }

      const jsonResponse = (await response.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{ text?: string; thought?: boolean }>;
          };
        }>;
      };

      const candidate = jsonResponse.candidates?.[0];
      const parts = candidate?.content?.parts || [];
      // In Gemini 3, handle potential internal reasoning thought parts (thought: true)
      const answerParts = parts.filter((p) => !p.thought && typeof p.text === 'string');
      const text =
        answerParts.length > 0
          ? answerParts.map((p) => p.text).join('')
          : parts.find((p) => typeof p.text === 'string')?.text;

      if (!text) {
        throw new Error(`Gemini returned empty candidate for model ${this.modelName}`);
      }

      return text;
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        throw new Error(`Gemini API request timed out on model ${this.modelName}`);
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

