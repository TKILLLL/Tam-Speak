import { DictionaryEntry } from '../../domain/interfaces/IDictionaryGateway';
import { IPAPhonetic } from '../../domain/value-objects/IPAPhonetic';
import { BoundedAsyncCache } from './lruDedupCache';

interface RawDictionaryResponseEntry {
  word: string;
  phonetic?: string;
  phonetics?: Array<{
    text?: string;
    audio?: string;
  }>;
  meanings: Array<{
    partOfSpeech: string;
    definitions: Array<{
      definition: string;
      example?: string;
      synonyms: string[];
      antonyms: string[];
    }>;
    synonyms: string[];
    antonyms: string[];
  }>;
}

/**
 * FreeDictionaryAdapter
 * Communicates with https://api.dictionaryapi.dev (0-Token, Free API)
 * to retrieve full Oxford-based definitions, IPA phonetics, and native speaker audio samples.
 */
export class FreeDictionaryAdapter {
  private static readonly BASE_URL = 'https://api.dictionaryapi.dev/api/v2/entries/en';
  private readonly cache = new BoundedAsyncCache<DictionaryEntry | null>(200);

  public hasCached(word: string): boolean {
    const cleanedWord = word.trim().toLowerCase();
    return Boolean(cleanedWord && this.cache.has(cleanedWord));
  }

  public async fetchWordDetails(word: string): Promise<DictionaryEntry | null> {
    const cleanedWord = word.trim().toLowerCase();
    if (!cleanedWord) return null;

    return this.cache.getOrFetch(cleanedWord, async () => {
      const url = `${FreeDictionaryAdapter.BASE_URL}/${encodeURIComponent(cleanedWord)}`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      try {
        const response = await fetch(url, {
          signal: controller.signal,
        });
        if (response.status === 404) {
          return { value: null, cacheable: true };
        }
        if (!response.ok) {
          return { value: null, cacheable: false };
        }

        const json = (await response.json()) as RawDictionaryResponseEntry[];
        if (!Array.isArray(json) || json.length === 0) {
          return { value: null, cacheable: true };
        }

        const entry = json[0]!;

        // Find first valid IPA string and audio URL
        let ipaString = entry.phonetic;
        let audioUrl: string | undefined;

        if (Array.isArray(entry.phonetics)) {
          for (const p of entry.phonetics) {
            if (!ipaString && p?.text) {
              ipaString = p.text;
            }
            if (!audioUrl && p?.audio && p.audio.trim().length > 0) {
              const trimmedAudio = p.audio.trim();
              audioUrl = trimmedAudio.startsWith('//') ? `https:${trimmedAudio}` : trimmedAudio;
            }
          }
        }

        let ipaVo: IPAPhonetic | null = null;
        if (ipaString) {
          try {
            ipaVo = IPAPhonetic.create(ipaString);
          } catch {
            // If raw IPA contains unsupported characters, gracefully handle without breaking
            ipaVo = null;
          }
        }

        const meanings = (Array.isArray(entry.meanings) ? entry.meanings : []).map((m) => {
          const firstDef = Array.isArray(m.definitions) ? m.definitions[0] : undefined;
          const allSynonyms = Array.from(
            new Set([
              ...(Array.isArray(m.synonyms) ? m.synonyms : []),
              ...(Array.isArray(firstDef?.synonyms) ? firstDef.synonyms : []),
            ])
          );
          const allAntonyms = Array.from(
            new Set([
              ...(Array.isArray(m.antonyms) ? m.antonyms : []),
              ...(Array.isArray(firstDef?.antonyms) ? firstDef.antonyms : []),
            ])
          );

          return {
            partOfSpeech: typeof m.partOfSpeech === 'string' && m.partOfSpeech ? m.partOfSpeech : 'word',
            definition: firstDef?.definition || 'No definition available.',
            example: firstDef?.example,
            synonyms: allSynonyms,
            antonyms: allAntonyms,
          };
        });

        const result: DictionaryEntry = {
          word: typeof entry.word === 'string' && entry.word.trim().length > 0 ? entry.word : cleanedWord,
          ipa: ipaVo,
          audioSampleUrl: audioUrl,
          meanings,
        };

        return { value: result, cacheable: true };
      } catch {
        // Do not cache transient network failures or timeouts
        return { value: null, cacheable: false };
      } finally {
        clearTimeout(timeoutId);
      }
    });
  }
}
