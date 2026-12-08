import { CollocationSuggestion } from '../../domain/interfaces/IDictionaryGateway';
import { BoundedAsyncCache } from './lruDedupCache';

interface DatamuseResultItem {
  word: string;
  score: number;
  tags?: string[];
}

/**
 * DatamuseAdapter
 * Queries the public Datamuse API (0-Token, Free API) to discover:
 * 1. Frequent followers and collocations (e.g., 'heavy' -> 'rain', 'traffic')
 * 2. Frequent preceding adjectives and verbs
 * 3. Topic-specific natural collocations and idioms
 */
export class DatamuseAdapter {
  private static readonly BASE_URL = 'https://api.datamuse.com/words';
  private static readonly REQUEST_TIMEOUT_MS = 5000;
  private readonly collocationsCache = new BoundedAsyncCache<CollocationSuggestion[]>(150);
  private readonly synonymsCache = new BoundedAsyncCache<string[]>(150);

  public hasCachedCollocations(word: string): boolean {
    const cleaned = word.trim().toLowerCase();
    return Boolean(cleaned && this.collocationsCache.has(cleaned));
  }

  private async fetchJsonWithTimeout<T>(url: string): Promise<T | null> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), DatamuseAdapter.REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) return null;
      return (await response.json()) as T;
    } catch {
      return null;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Fetches collocations for a word (combining frequent subsequent and preceding words).
   */
  public async getCollocations(word: string): Promise<CollocationSuggestion[]> {
    const cleaned = word.trim().toLowerCase();
    if (!cleaned) return [];

    return this.collocationsCache.getOrFetch(cleaned, async () => {
      try {
        // 1. Fetch frequent words that follow this word (e.g., 'make' -> 'decision')
        const followersPromise = this.fetchJsonWithTimeout<DatamuseResultItem[]>(
          `${DatamuseAdapter.BASE_URL}?rel_bga=${encodeURIComponent(cleaned)}&max=10`
        );
        // 2. Fetch frequent words that precede this word (e.g., 'decision' -> 'make', 'difficult')
        const predecessorsPromise = this.fetchJsonWithTimeout<DatamuseResultItem[]>(
          `${DatamuseAdapter.BASE_URL}?rel_bgb=${encodeURIComponent(cleaned)}&max=10`
        );

        const [followersRes, predecessorsRes] = await Promise.allSettled([
          followersPromise,
          predecessorsPromise,
        ]);

        const followersRaw = followersRes.status === 'fulfilled' ? followersRes.value : null;
        const predecessorsRaw = predecessorsRes.status === 'fulfilled' ? predecessorsRes.value : null;
        const hadSuccess = Array.isArray(followersRaw) || Array.isArray(predecessorsRaw);

        const followers = Array.isArray(followersRaw) ? followersRaw : [];
        const predecessors = Array.isArray(predecessorsRaw) ? predecessorsRaw : [];

        const suggestions: CollocationSuggestion[] = [];

        for (const item of followers) {
          const token = typeof item?.word === 'string' ? item.word.trim() : '';
          if (!token || !Number.isFinite(item.score)) continue;
          suggestions.push({
            phrase: `${cleaned} ${token}`,
            score: item.score,
          });
        }

        for (const item of predecessors) {
          const token = typeof item?.word === 'string' ? item.word.trim() : '';
          if (!token || !Number.isFinite(item.score)) continue;
          suggestions.push({
            phrase: `${token} ${cleaned}`,
            score: item.score,
          });
        }

        // Sort by frequency score descending and deduplicate
        const seen = new Set<string>();
        const result = suggestions
          .filter((s) => {
            if (seen.has(s.phrase)) return false;
            seen.add(s.phrase);
            return true;
          })
          .sort((a, b) => b.score - a.score)
          .slice(0, 15);

        return { value: result, cacheable: hadSuccess };
      } catch {
        return { value: [], cacheable: false };
      }
    });
  }

  /**
   * Fetches contextually similar words or synonyms (0-Token).
   */
  public async getSynonyms(word: string): Promise<string[]> {
    const cleaned = word.trim().toLowerCase();
    if (!cleaned) return [];

    return this.synonymsCache.getOrFetch(cleaned, async () => {
      const results = await this.fetchJsonWithTimeout<DatamuseResultItem[]>(
        `${DatamuseAdapter.BASE_URL}?rel_syn=${encodeURIComponent(cleaned)}&max=10`
      );
      if (!Array.isArray(results)) {
        return { value: [], cacheable: false };
      }
      const words = results
        .map((r) => (typeof r?.word === 'string' ? r.word.trim() : ''))
        .filter(Boolean);
      return { value: words, cacheable: true };
    });
  }
}
