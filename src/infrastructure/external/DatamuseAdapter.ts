import { CollocationSuggestion } from '../../domain/interfaces/IDictionaryGateway';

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

      const followers =
        followersRes.status === 'fulfilled' && Array.isArray(followersRes.value)
          ? followersRes.value
          : [];
      const predecessors =
        predecessorsRes.status === 'fulfilled' && Array.isArray(predecessorsRes.value)
          ? predecessorsRes.value
          : [];

      const suggestions: CollocationSuggestion[] = [];

      for (const item of followers) {
        suggestions.push({
          phrase: `${cleaned} ${item.word}`,
          score: item.score,
        });
      }

      for (const item of predecessors) {
        suggestions.push({
          phrase: `${item.word} ${cleaned}`,
          score: item.score,
        });
      }

      // Sort by frequency score descending and deduplicate
      const seen = new Set<string>();
      return suggestions
        .filter((s) => {
          if (seen.has(s.phrase)) return false;
          seen.add(s.phrase);
          return true;
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 15);
    } catch {
      return [];
    }
  }

  /**
   * Fetches contextually similar words or synonyms (0-Token).
   */
  public async getSynonyms(word: string): Promise<string[]> {
    const cleaned = word.trim().toLowerCase();
    if (!cleaned) return [];

    const results = await this.fetchJsonWithTimeout<DatamuseResultItem[]>(
      `${DatamuseAdapter.BASE_URL}?rel_syn=${encodeURIComponent(cleaned)}&max=10`
    );
    return Array.isArray(results) ? results.map((r) => r.word) : [];
  }
}
