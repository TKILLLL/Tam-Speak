import { IAIProviderStrategy, ChatMessagePayload } from './IAIProviderStrategy';
import { SensitiveDataRedactor } from '../../security/SensitiveDataRedactor';

export class OpenRouterProviderStrategy implements IAIProviderStrategy {
  public readonly providerId = 'openrouter';

  constructor(
    public readonly modelName: string = 'meta-llama/llama-3.3-70b-instruct:free'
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
      maxOutputTokens,
      timeoutMs = 25_000,
    } = params;

    if (!apiKey || !apiKey.trim()) {
      const fatalErr = new Error('OpenRouter API Key is required.');
      (fatalErr as any).isFatalAuthOrClientError = true;
      throw fatalErr;
    }

    const sanitizedMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
    for (const msg of messages) {
      const text = msg.content?.trim() || '';
      if (!text && msg.inlineData) {
        const unsupportedErr = new Error('OpenRouter provider does not support inline audio payloads.');
        (unsupportedErr as any).isFatalAuthOrClientError = true;
        throw unsupportedErr;
      }
      if (!text) continue;
      sanitizedMessages.push({ role: msg.role, content: msg.content });
    }

    const url = 'https://openrouter.ai/api/v1/chat/completions';

    const fullMessages = [
      { role: 'system' as const, content: systemPrompt },
      ...sanitizedMessages,
    ];

    const requestBody: Record<string, unknown> = {
      model: this.modelName,
      messages: fullMessages,
      temperature,
    };

    if (typeof maxOutputTokens === 'number' && maxOutputTokens > 0) {
      requestBody.max_tokens = maxOutputTokens;
    }

    if (jsonMode) {
      requestBody.response_format = { type: 'json_object' };
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey.trim()}`,
          'HTTP-Referer': 'https://tamspeak.local',
          'X-Title': 'TamSpeak English Coach',
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        const redacted = SensitiveDataRedactor.redactString(errorText);
        const err = new Error(
          `OpenRouter API Error [${response.status} ${response.statusText}]: ${redacted}`
        );
        if (response.status === 400 || response.status === 401 || response.status === 403) {
          (err as any).isFatalAuthOrClientError = true;
        }
        throw err;
      }

      const json = (await response.json()) as {
        choices?: Array<{
          message?: {
            content?: string;
          };
        }>;
      };

      const content = json.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error('OpenRouter returned empty response content.');
      }

      return content;
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        throw new Error('OpenRouter API request timed out.');
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }
  }
}
