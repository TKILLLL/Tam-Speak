import { GrammarCheckError } from '../../domain/interfaces/IDictionaryGateway';
import { BoundedAsyncCache } from './lruDedupCache';

interface LanguageToolMatch {
  message: string;
  offset: number;
  length: number;
  replacements?: Array<{ value?: string }>;
  rule?: {
    id?: string;
    description?: string;
  };
}

interface LanguageToolResponse {
  matches?: LanguageToolMatch[];
}

/**
 * LanguageToolAdapter
 * Instant client-side grammar & spell checking via LanguageTool Public API (0-Token).
 * Identifies grammatical errors, typos, and phrasing flaws without calling any LLM.
 */
export class LanguageToolAdapter {
  private static readonly API_ENDPOINT = 'https://api.languagetool.org/v2/check';
  private readonly cache = new BoundedAsyncCache<GrammarCheckError[]>(100);

  public hasCached(text: string): boolean {
    const trimmed = text.trim();
    return trimmed.length >= 3 && this.cache.has(trimmed);
  }

  public async checkGrammar(text: string): Promise<GrammarCheckError[]> {
    const trimmed = text.trim();
    if (!trimmed || trimmed.length < 3) return [];

    return this.cache.getOrFetch(trimmed, async () => {
      const bodyParams = new URLSearchParams();
      bodyParams.append('text', trimmed);
      bodyParams.append('language', 'en-US');

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000); // 8s timeout

      try {
        const response = await fetch(LanguageToolAdapter.API_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: bodyParams.toString(),
          signal: controller.signal,
        });

        if (!response.ok) {
          return { value: [], cacheable: false };
        }

        const data = (await response.json()) as LanguageToolResponse;
        if (!data?.matches || !Array.isArray(data.matches)) {
          return { value: [], cacheable: false };
        }

        const matches = data.matches.map((m) => ({
          message: typeof m.message === 'string' ? m.message : '',
          offset: Number.isFinite(m.offset) ? m.offset : 0,
          length: Number.isFinite(m.length) ? m.length : 0,
          replacements: Array.isArray(m.replacements)
            ? m.replacements
                .slice(0, 3)
                .map((r) => r?.value)
                .filter((v): v is string => typeof v === 'string')
            : [],
          ruleId: m.rule?.id || 'UNKNOWN',
        }));

        return { value: matches, cacheable: true };
      } catch {
        // In case of timeout or offline, return empty list without poisoning cache
        return { value: [], cacheable: false };
      } finally {
        clearTimeout(timeoutId);
      }
    });
  }
}
