import {
  IDictionaryGateway,
  DictionaryEntry,
  CollocationSuggestion,
  GrammarCheckError,
} from '../../domain/interfaces/IDictionaryGateway';
import { FreeDictionaryAdapter } from './FreeDictionaryAdapter';
import { DatamuseAdapter } from './DatamuseAdapter';
import { LanguageToolAdapter } from './LanguageToolAdapter';
import { FreeTranslateAdapter } from './FreeTranslateAdapter';
import { dexieDb } from '../database/dexie/TamSpeakDexieDatabase';
import { IPAPhonetic } from '../../domain/value-objects/IPAPhonetic';
import { BoundedAsyncCache } from './lruDedupCache';

/**
 * UnifiedDictionaryGateway
 * Implements IDictionaryGateway interface from Domain Layer.
 * Combines offline IndexedDB CMUdict (0ms latency), Free Dictionary API,
 * Datamuse Collocations API, LanguageTool Grammar API, and GTX Translate.
 */
export class UnifiedDictionaryGateway implements IDictionaryGateway {
  private readonly lookupCache = new BoundedAsyncCache<DictionaryEntry | null>(200);
  private readonly collocationsCache = new BoundedAsyncCache<CollocationSuggestion[]>(150);
  private readonly grammarCache = new BoundedAsyncCache<GrammarCheckError[]>(100);
  private readonly translateCache = new BoundedAsyncCache<string>(200);

  constructor(
    private readonly freeDictionaryAdapter: FreeDictionaryAdapter = new FreeDictionaryAdapter(),
    private readonly datamuseAdapter: DatamuseAdapter = new DatamuseAdapter(),
    private readonly languageToolAdapter: LanguageToolAdapter = new LanguageToolAdapter(),
    private readonly translateAdapter: FreeTranslateAdapter = new FreeTranslateAdapter()
  ) {}

  /**
   * Looks up a word:
   * 1. Checks in-memory LRU cache & deduplicates concurrent requests
   * 2. Checks Dexie client-side offline dictionary and FreeDictionary API concurrently
   */
  public async lookupWord(word: string): Promise<DictionaryEntry | null> {
    const cleaned = word.trim().toLowerCase();
    if (!cleaned) return null;

    return this.lookupCache.getOrFetch(cleaned, async () => {
      // 1. Check offline dictionary in Dexie (best-effort; IndexedDB may be unavailable)
      const offlineLookupPromise = dexieDb.lookupIPA(cleaned).catch(() => undefined);

      // 2. Fetch full definitions from Free Dictionary API
      const [offlineRecord, onlineResult] = await Promise.all([
        offlineLookupPromise,
        this.freeDictionaryAdapter.fetchWordDetails(cleaned),
      ]);

      if (onlineResult) {
        // If online result has no IPA but offline has, merge them
        if (!onlineResult.ipa && offlineRecord?.ipa) {
          try {
            return {
              value: {
                ...onlineResult,
                ipa: IPAPhonetic.create(offlineRecord.ipa),
              },
              cacheable: true,
            };
          } catch {
            return { value: onlineResult, cacheable: true };
          }
        }
        return { value: onlineResult, cacheable: true };
      }

      const definitiveMiss = this.freeDictionaryAdapter.hasCached?.(cleaned) ?? false;

      // 3. Fallback to offline entry if online request failed or offline
      if (offlineRecord) {
        let ipaVo: IPAPhonetic | null = null;
        try {
          ipaVo = IPAPhonetic.create(offlineRecord.ipa);
        } catch {
          ipaVo = null;
        }

        return {
          value: {
            word: offlineRecord.word,
            ipa: ipaVo,
            meanings: [
              {
                partOfSpeech: 'word',
                definition: 'Definition stored offline in CMUdict lexicon.',
                synonyms: [],
                antonyms: [],
              },
            ],
          },
          cacheable: definitiveMiss,
        };
      }

      return { value: null, cacheable: definitiveMiss };
    });
  }

  public async getCollocations(word: string): Promise<CollocationSuggestion[]> {
    const cleaned = word.trim().toLowerCase();
    if (!cleaned) return [];

    return this.collocationsCache.getOrFetch(cleaned, async () => {
      const result = await this.datamuseAdapter.getCollocations(cleaned);
      const cacheable =
        result.length > 0 || (this.datamuseAdapter.hasCachedCollocations?.(cleaned) ?? false);
      return { value: result, cacheable };
    });
  }

  public async checkGrammar(text: string): Promise<GrammarCheckError[]> {
    const trimmed = text.trim();
    if (!trimmed || trimmed.length < 3) return [];

    return this.grammarCache.getOrFetch(trimmed, async () => {
      const result = await this.languageToolAdapter.checkGrammar(trimmed);
      const cacheable =
        result.length > 0 || (this.languageToolAdapter.hasCached?.(trimmed) ?? false);
      return { value: result, cacheable };
    });
  }

  public async translateText(text: string, fromLang = 'en', toLang = 'vi'): Promise<string> {
    const trimmed = text.trim();
    if (!trimmed) return '';

    const src = fromLang.trim().toLowerCase() || 'en';
    const dst = toLang.trim().toLowerCase() || 'vi';
    if (src === dst) return trimmed;

    const cacheKey = `${src}::${dst}::${trimmed}`;
    return this.translateCache.getOrFetch(cacheKey, async () => {
      const result = await this.translateAdapter.translateText(trimmed, src, dst);
      const cacheable =
        result !== trimmed || (this.translateAdapter.hasCached?.(trimmed, src, dst) ?? false);
      return { value: result, cacheable };
    });
  }
}
