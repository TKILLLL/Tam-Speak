import Dexie, { type EntityTable } from 'dexie';

export interface AudioRecordingRecord {
  id: string;
  userId: string;
  sessionId: string;
  audioBlob: Blob;
  mimeType: string;
  durationSeconds: number;
  recordedAt: Date;
  isBookmarked: boolean;
  ttlExpiresAt: Date;
}

export interface OfflineDictionaryRecord {
  word: string; // Primary key (lowercase)
  ipa: string;
  syllables: string[];
  stressPattern: string; // e.g., '10' (primary stress on 1st syllable)
}

export interface CustomVocabularyRecord {
  word: string; // Primary key (lowercase)
  ipa?: string;
  definitionEn: string;
  definitionVi?: string;
  exampleSentence?: string;
  collocations: string[];
  synonyms: string[];
  createdAt: Date;
}

export interface RawQuestionRecord {
  id: string; // Primary key
  category: 'ielts_part1' | 'ielts_part2' | 'ielts_part3' | 'conversation' | 'interview';
  topic: string;
  part?: number;
  questionText: string;
  targetKeywords: string[];
  suggestedCollocations?: string[];
  sampleBand8Response?: string;
  createdAt: Date;
}

export class TamSpeakDexieDatabase extends Dexie {
  audioRecordings!: EntityTable<AudioRecordingRecord, 'id'>;
  offlineDictionary!: EntityTable<OfflineDictionaryRecord, 'word'>;
  rawQuestions!: EntityTable<RawQuestionRecord, 'id'>;
  customVocabulary!: EntityTable<CustomVocabularyRecord, 'word'>;

  // Default TTL duration: 30 days in milliseconds
  public static readonly TTL_DURATION_MS = 30 * 24 * 60 * 60 * 1000;

  constructor() {
    super('TamSpeakClientDB');

    this.version(1).stores({
      audioRecordings: 'id, userId, sessionId, recordedAt, isBookmarked, ttlExpiresAt, [userId+isBookmarked]',
      offlineDictionary: 'word',
      rawQuestions: 'id, category, topic, part',
    });

    this.version(2).stores({
      audioRecordings: 'id, userId, sessionId, recordedAt, isBookmarked, ttlExpiresAt, [userId+isBookmarked]',
      offlineDictionary: 'word',
      rawQuestions: 'id, category, topic, part',
      customVocabulary: 'word, createdAt',
    });

    // Run non-blocking TTL purge once at startup when IndexedDB is available
    if (typeof indexedDB !== 'undefined') {
      Promise.resolve().then(() => this.purgeExpiredAudioRecordings()).catch(() => {});
    }
  }

  /**
   * Saves an audio recording with automatic 30-day TTL expiration calculation.
   * Retries once after purging expired recordings on QuotaExceededError.
   */
  public async saveAudioRecording(params: {
    id: string;
    userId: string;
    sessionId: string;
    audioBlob: Blob;
    mimeType: string;
    durationSeconds: number;
    isBookmarked?: boolean;
  }): Promise<string> {
    const recordedAt = new Date();
    const ttlExpiresAt = new Date(recordedAt.getTime() + TamSpeakDexieDatabase.TTL_DURATION_MS);

    const record: AudioRecordingRecord = {
      id: params.id,
      userId: params.userId,
      sessionId: params.sessionId,
      audioBlob: params.audioBlob,
      mimeType: params.mimeType,
      durationSeconds: Math.max(
        0,
        Number.isFinite(params.durationSeconds) ? params.durationSeconds : 0
      ),
      recordedAt,
      isBookmarked: params.isBookmarked ?? false,
      ttlExpiresAt,
    };

    try {
      await this.audioRecordings.put(record);
      return record.id;
    } catch (err) {
      const errorName = (err as { name?: string })?.name || '';
      if (errorName === 'QuotaExceededError') {
        await this.purgeExpiredAudioRecordings();
        try {
          await this.audioRecordings.put(record);
          return record.id;
        } catch (retryErr) {
          console.warn('Dexie audio save failed after TTL purge:', retryErr);
          throw new Error('IndexedDB storage quota exceeded while saving audio recording.');
        }
      }
      console.warn('Dexie audio save failed:', err);
      throw new Error('IndexedDB unavailable while saving audio recording.');
    }
  }

  /**
   * Toggles the bookmark status of an audio recording.
   * Bookmarking protects audio from the automatic 30-day TTL purge.
   */
  public async setBookmarkStatus(
    id: string,
    isBookmarked: boolean,
    userId?: string
  ): Promise<void> {
    try {
      const record = await this.audioRecordings.get(id);
      if (!record) {
        throw new Error(`Audio recording with id "${id}" not found.`);
      }
      if (userId && record.userId !== userId) {
        throw new Error(`Unauthorized access to audio recording "${id}".`);
      }
      await this.audioRecordings.update(id, { isBookmarked });
    } catch (err) {
      if (err instanceof Error && (err.message.includes('not found') || err.message.includes('Unauthorized'))) {
        throw err;
      }
      console.warn('Dexie setBookmarkStatus failed:', err);
      throw new Error('Failed to update audio bookmark status in IndexedDB.');
    }
  }

  /**
   * Purges audio records that have passed their 30-day TTL and are NOT bookmarked.
   * Protects user storage quota from being saturated by audio blobs.
   * Returns count of deleted records.
   */
  public async purgeExpiredAudioRecordings(userId?: string): Promise<number> {
    try {
      const now = new Date();
      const expiredIds = userId
        ? await this.audioRecordings
            .where('userId')
            .equals(userId)
            .filter((rec) => !rec.isBookmarked && rec.ttlExpiresAt <= now)
            .primaryKeys()
        : await this.audioRecordings
            .where('ttlExpiresAt')
            .belowOrEqual(now)
            .filter((rec) => !rec.isBookmarked)
            .primaryKeys();

      if (expiredIds.length === 0) {
        return 0;
      }

      await this.audioRecordings.bulkDelete(expiredIds);
      return expiredIds.length;
    } catch (err) {
      console.warn('Dexie purgeExpiredAudioRecordings failed:', err);
      return 0;
    }
  }

  /**
   * Look up offline IPA phonetic transcription (0ms, 0-token latency).
   */
  public async lookupIPA(word: string): Promise<OfflineDictionaryRecord | undefined> {
    try {
      const normalizedWord = word.trim().toLowerCase();
      if (!normalizedWord) return undefined;
      return await this.offlineDictionary.get(normalizedWord);
    } catch (err) {
      console.warn('Dexie lookupIPA failed:', err);
      return undefined;
    }
  }

  /**
   * Ingest batch CMUdict or raw dictionary entries into client IndexedDB.
   */
  public async bulkInsertDictionary(entries: OfflineDictionaryRecord[]): Promise<void> {
    if (entries.length === 0) return;
    try {
      await this.offlineDictionary.bulkPut(entries);
    } catch (err) {
      console.warn('Dexie bulkInsertDictionary failed:', err);
      throw new Error('Failed to write offline dictionary entries to IndexedDB.');
    }
  }

  /**
   * Multi-Tenant clean-up on logout: deletes non-bookmarked audio for the user by default,
   * or all audio (including bookmarked) when `includeBookmarked` is true (e.g. guest wipe).
   */
  public async clearUserDataOnLogout(userId: string, includeBookmarked = false): Promise<void> {
    if (!userId) return;
    try {
      if (includeBookmarked) {
        await this.audioRecordings.where('userId').equals(userId).delete();
        return;
      }
      const nonBookmarkedIds = await this.audioRecordings
        .where('userId')
        .equals(userId)
        .filter((rec) => !rec.isBookmarked)
        .primaryKeys();

      if (nonBookmarkedIds.length > 0) {
        await this.audioRecordings.bulkDelete(nonBookmarkedIds);
      }
    } catch (err) {
      console.warn('Dexie clearUserDataOnLogout failed:', err);
    }
  }
}

// Singleton database instance
export const dexieDb = new TamSpeakDexieDatabase();
