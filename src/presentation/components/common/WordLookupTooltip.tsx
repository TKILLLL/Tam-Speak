import React, { useState, useEffect, useRef } from 'react';
import { Volume2, Bookmark, X, Loader2 } from 'lucide-react';
import { container } from '../../../di/DIContainer';
import { DictionaryEntry, IDictionaryGateway } from '../../../domain/interfaces/IDictionaryGateway';
import { useTamSpeakStore } from '../../store';
import { VocabularyItem } from '../../../domain/entities/VocabularyItem';

export interface CachedWordLookupResult {
  entry: DictionaryEntry | null;
  translatedText: string;
}

const WORD_LOOKUP_CACHE_LIMIT = 100;
const wordLookupCache = new Map<string, CachedWordLookupResult>();

export function clearWordLookupCache(): void {
  wordLookupCache.clear();
}

export async function lookupWordWithCache(
  rawWord: string,
  gateway: Pick<IDictionaryGateway, 'lookupWord' | 'translateText'> = container.dictionaryGateway
): Promise<CachedWordLookupResult> {
  const cleaned = rawWord.trim().replace(/[^a-zA-Z-]/g, '');
  if (!cleaned) {
    return { entry: null, translatedText: '' };
  }
  const cacheKey = cleaned.toLowerCase();
  const cached = wordLookupCache.get(cacheKey);
  if (cached) {
    // Refresh recency in insertion-ordered Map
    wordLookupCache.delete(cacheKey);
    wordLookupCache.set(cacheKey, cached);
    return cached;
  }

  const [dictData, translation] = await Promise.all([
    gateway.lookupWord(cleaned),
    gateway.translateText(cleaned, 'en', 'vi'),
  ]);
  const result: CachedWordLookupResult = { entry: dictData, translatedText: translation };
  if (wordLookupCache.size >= WORD_LOOKUP_CACHE_LIMIT) {
    const oldestKey = wordLookupCache.keys().next().value;
    if (oldestKey !== undefined) {
      wordLookupCache.delete(oldestKey);
    }
  }
  wordLookupCache.set(cacheKey, result);
  return result;
}

interface WordLookupTooltipProps {
  selectedText: string;
  position: { top: number; left: number };
  onClose: () => void;
}

export const WordLookupTooltip: React.FC<WordLookupTooltipProps> = React.memo(({
  selectedText,
  position,
  onClose,
}) => {
  const user = useTamSpeakStore((s) => s.user);
  const [loading, setLoading] = useState(true);
  const [entry, setEntry] = useState<DictionaryEntry | null>(null);
  const [translatedText, setTranslatedText] = useState<string>('');
  const [saved, setSaved] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const handleClickOutside = (e: MouseEvent) => {
      if (tooltipRef.current && !tooltipRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [onClose]);

  useEffect(() => {
    let isActive = true;
    setSaveFeedback(null);
    setSaved(false);

    const cleaned = selectedText.trim().replace(/[^a-zA-Z-]/g, '');
    if (!cleaned) {
      setEntry(null);
      setTranslatedText('');
      setLoading(false);
      return;
    }

    const cached = wordLookupCache.get(cleaned.toLowerCase());
    if (cached) {
      setEntry(cached.entry);
      setTranslatedText(cached.translatedText);
      setLoading(false);
      return;
    }

    setLoading(true);
    const debounceTimer = setTimeout(async () => {
      try {
        const result = await lookupWordWithCache(cleaned);
        if (isActive && isMountedRef.current) {
          setEntry(result.entry);
          setTranslatedText(result.translatedText);
        }
      } catch {
        // Safe ignore
      } finally {
        if (isActive && isMountedRef.current) {
          setLoading(false);
        }
      }
    }, 200);

    return () => {
      isActive = false;
      clearTimeout(debounceTimer);
    };
  }, [selectedText]);

  const handlePlayAudio = () => {
    if (entry?.audioSampleUrl) {
      const audio = new Audio(entry.audioSampleUrl);
      audio.play().catch(() => {
        container.speechTTSEngine.speak(selectedText);
      });
    } else {
      container.speechTTSEngine.speak(selectedText);
    }
  };

  const handleSaveToVocabBank = async () => {
    setSaveFeedback(null);
    if (!user) {
      setSaveFeedback('Vui lòng đăng nhập để lưu từ vựng.');
      return;
    }
    const wordToSave = entry?.word || selectedText.trim().replace(/[^a-zA-Z-]/g, '');
    if (!wordToSave) {
      setSaveFeedback('Không tìm thấy từ hợp lệ để lưu.');
      return;
    }
    try {
      const firstMeaning = entry?.meanings?.[0];
      await container.vocabRepository.save(
        VocabularyItem.create({
          id: `vocab-${Date.now()}`,
          userId: user.id,
          word: wordToSave,
          ipa: entry?.ipa || null,
          definitionEn: firstMeaning?.definition || 'Saved from transcript',
          definitionVi: translatedText || '',
          exampleSentence: firstMeaning?.example || null,
        })
      );
      if (isMountedRef.current) {
        setSaved(true);
      }
    } catch {
      if (isMountedRef.current) {
        setSaveFeedback('Không thể lưu từ vựng. Vui lòng thử lại.');
      }
    }
  };

  const maxLeft = typeof window !== 'undefined' ? Math.max(10, window.innerWidth - 298) : 10;

  return (
    <div
      ref={tooltipRef}
      style={{
        top: `${Math.max(10, position.top - 120)}px`,
        left: `${Math.max(10, Math.min(maxLeft, position.left - 144))}px`,
      }}
      className="fixed z-50 w-72 max-w-[calc(100vw-20px)] rounded-xl border border-slate-200 bg-white p-3.5 shadow-xl transition-all duration-150 animate-in fade-in zoom-in-95 text-left"
    >
      <div className="flex items-center justify-between border-b border-slate-100 pb-2 mb-2">
        <div className="flex items-center gap-2">
          <span className="font-bold text-slate-900 text-sm">{selectedText}</span>
          {entry?.ipa && (
            <span className="text-xs font-mono text-teal-600 bg-teal-50 px-1.5 py-0.5 rounded">
              {entry.ipa.toEnclosedString()}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={handlePlayAudio}
            title="Listen native pronunciation (0-Token)"
            className="p-1 text-slate-500 hover:text-teal-600 hover:bg-slate-100 rounded-lg transition-colors"
          >
            <Volume2 className="w-4 h-4" />
          </button>
          <button
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-600 rounded-lg transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-4 text-slate-400">
          <Loader2 className="w-5 h-5 animate-spin" />
        </div>
      ) : (
        <div className="space-y-1.5 text-xs">
          {translatedText && (
            <p className="font-medium text-slate-700">
              <span className="text-slate-400 font-normal">Dịch: </span>
              {translatedText}
            </p>
          )}

          {entry?.meanings[0] && (
            <p className="text-slate-600 line-clamp-2">
              <span className="text-slate-400 italic">({entry.meanings[0].partOfSpeech}) </span>
              {entry.meanings[0].definition}
            </p>
          )}

          {saveFeedback && (
            <p className="text-[11px] text-rose-600 font-medium">{saveFeedback}</p>
          )}

          <div className="pt-2 flex justify-end">
            <button
              onClick={handleSaveToVocabBank}
              disabled={saved}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-all ${
                saved
                  ? 'bg-teal-50 text-teal-700 border border-teal-200 cursor-default'
                  : 'bg-slate-900 text-white hover:bg-slate-800'
              }`}
            >
              <Bookmark className="w-3 h-3" />
              {saved ? 'Saved in Bank' : 'Save Word'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
