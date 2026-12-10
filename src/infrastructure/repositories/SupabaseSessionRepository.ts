import { SupabaseClient } from '@supabase/supabase-js';
import { ISessionRepository, AggregatedUserStats } from '../../domain/interfaces/ISessionRepository';
import {
  PracticeSession,
  PracticeMode,
  SessionStatus,
  DialogueTurn,
  DetailedFeedbackPayload,
} from '../../domain/entities/PracticeSession';
import { BandScore } from '../../domain/value-objects/BandScore';
import { SpeechMetrics } from '../../domain/value-objects/SpeechMetrics';
import { UserStorageService } from '../security/UserStorageService';
import { isSupabaseConfigured } from '../database/supabase/supabaseClient';
import { SensitiveDataRedactor } from '../security/SensitiveDataRedactor';
import { RepositoryReadCache } from './RepositoryReadCache';

interface PracticeSessionRow {
  id: string;
  user_id: string;
  topic_id: string | null;
  mode: string;
  duration_seconds: number;
  overall_score: number | null;
  pronunciation_score: number | null;
  fluency_score: number | null;
  lexical_score: number | null;
  grammar_score: number | null;
  words_per_minute: number | null;
  hesitation_count: number | null;
  transcript_dialogue: DialogueTurn[];
  detailed_feedback: DetailedFeedbackPayload;
  ai_provider_used: string | null;
  created_at: string;
}

export class SupabaseSessionRepository implements ISessionRepository {
  private readonly inMemorySessions = new Map<string, PracticeSession>();
  private readonly loadedUsers = new Set<string>();
  private readonly readCache = new RepositoryReadCache(5_000);

  constructor(private readonly client: SupabaseClient) {}

  public clearMemoryCache(): void {
    this.inMemorySessions.clear();
    this.loadedUsers.clear();
    this.readCache.invalidateAll();
  }

  public loadFromLocalStorage(userId?: string): void {
    if (typeof window === 'undefined') return;
    const normalizedUser = UserStorageService.normalizeUserId(userId);
    try {
      const rows = UserStorageService.getUserPracticeSessions(normalizedUser);
      if (Array.isArray(rows)) {
        for (const row of rows) {
          try {
            const domainSession = this.mapToDomain(row);
            this.inMemorySessions.set(domainSession.id, domainSession);
          } catch (rowErr) {
            console.warn('Skipped malformed local session row:', rowErr);
          }
        }
      }
      this.loadedUsers.add(normalizedUser);
    } catch (err) {
      console.warn('Failed to load local sessions:', err);
    }
  }

  private ensureLocalLoaded(userId: string): void {
    const normalized = UserStorageService.normalizeUserId(userId);
    if (!this.loadedUsers.has(normalized)) {
      this.loadFromLocalStorage(normalized);
    }
  }

  private persistToLocalStorage(userId?: string): void {
    if (typeof window === 'undefined') return;
    const normalizedUser = userId ? UserStorageService.normalizeUserId(userId) : undefined;
    try {
      const userSessions = Array.from(this.inMemorySessions.values())
        .filter((s) => !normalizedUser || UserStorageService.normalizeUserId(s.userId) === normalizedUser)
        .map((s) => this.mapToRow(s));
      UserStorageService.setUserPracticeSessions(userSessions, normalizedUser);
    } catch (err) {
      console.warn('Failed to persist local sessions:', err);
    }
  }

  private isValidUUID(str: string | null | undefined): boolean {
    if (!str || typeof str !== 'string') return false;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    return uuidRegex.test(str.trim());
  }

  private mapProviderToColumn(provider: string | null): string | null {
    if (!provider || typeof provider !== 'string') return null;
    const trimmed = provider.trim();
    if (!trimmed) return null;
    // Preserve readable model string (supported by TEXT column); also maps clean enum-like values safely
    return trimmed;
  }

  public async findById(id: string, userId?: string): Promise<PracticeSession | null> {
    if (this.inMemorySessions.has(id)) {
      const cached = this.inMemorySessions.get(id)!;
      if (userId && UserStorageService.normalizeUserId(cached.userId) !== UserStorageService.normalizeUserId(userId)) {
        return null;
      }
      return cached;
    }

    if (!isSupabaseConfigured() || !this.isValidUUID(id)) {
      return null;
    }

    const cacheKey = `findById:${id}:${userId ? UserStorageService.normalizeUserId(userId) : ''}`;
    return await this.readCache.getOrLoad(cacheKey, async (isCurrent) => {
      try {
        let query = this.client
          .from('practice_sessions')
          .select('*')
          .eq('id', id);

        if (userId && this.isValidUUID(userId)) {
          query = query.eq('user_id', userId);
        }

        const { data, error } = await query.maybeSingle<PracticeSessionRow>();

        if (error) {
          return { value: null, cacheable: false };
        }
        if (!data) {
          return { value: null, cacheable: true };
        }
        const session = this.mapToDomain(data);
        if (isCurrent()) {
          this.inMemorySessions.set(session.id, session);
        }
        return { value: session, cacheable: true };
      } catch {
        return { value: null, cacheable: false };
      }
    });
  }

  public async findRecentByUserId(userId: string, limit = 20): Promise<PracticeSession[]> {
    this.ensureLocalLoaded(userId);
    const normalizedUser = UserStorageService.normalizeUserId(userId);
    const cacheKey = `findRecentByUserId:${normalizedUser}:${limit}`;

    const sessions = await this.readCache.getOrLoad(cacheKey, async (isCurrent) => {
      const memoryMatches = Array.from(this.inMemorySessions.values())
        .filter((s) => UserStorageService.normalizeUserId(s.userId) === normalizedUser)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

      if (!isSupabaseConfigured() || !this.isValidUUID(userId)) {
        return { value: memoryMatches.slice(0, limit), cacheable: false };
      }

      try {
        const { data, error } = await this.client
          .from('practice_sessions')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false })
          .limit(limit)
          .returns<PracticeSessionRow[]>();

        if (error || !data) {
          if (error) {
            console.warn(
              'Supabase practice_sessions query failed:',
              SensitiveDataRedactor.redactString(error.message)
            );
          }
          return { value: memoryMatches.slice(0, limit), cacheable: false };
        }

        const merged = new Map<string, PracticeSession>();
        for (const localSession of memoryMatches) {
          merged.set(localSession.id, localSession);
        }
        for (const row of data) {
          const dbSession = this.mapToDomain(row);
          if (isCurrent()) {
            this.inMemorySessions.set(dbSession.id, dbSession);
          }
          merged.set(dbSession.id, dbSession);
        }

        const result = Array.from(merged.values())
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, limit);
        return { value: result, cacheable: true };
      } catch {
        return { value: memoryMatches.slice(0, limit), cacheable: false };
      }
    });

    return [...sessions];
  }

  private isTopicForeignKeyViolation(
    error: { code?: string; message?: string; details?: string } | null | undefined
  ): boolean {
    if (!error) return false;
    if (error.code === '23503') return true;
    return /foreign key|topic_id|practice_sessions_topic_id_fkey/i.test(
      `${error.message || ''} ${error.details || ''}`
    );
  }

  private async upsertSessionRow(row: PracticeSessionRow, label: 'sync' | 'update'): Promise<void> {
    const { error } = await this.client
      .from('practice_sessions')
      .upsert(row, { onConflict: 'id' });

    if (!error) return;

    if (row.topic_id !== null && this.isTopicForeignKeyViolation(error)) {
      const { error: retryError } = await this.client
        .from('practice_sessions')
        .upsert({ ...row, topic_id: null }, { onConflict: 'id' });
      if (retryError) {
        console.warn(
          `Supabase practice_sessions ${label} failed:`,
          SensitiveDataRedactor.redactString(retryError.message)
        );
      }
      return;
    }

    console.warn(
      `Supabase practice_sessions ${label} failed:`,
      SensitiveDataRedactor.redactString(error.message)
    );
  }

  public async save(session: PracticeSession): Promise<void> {
    this.inMemorySessions.set(session.id, session);
    this.persistToLocalStorage(session.userId);
    this.readCache.invalidateAll();

    if (isSupabaseConfigured() && this.isValidUUID(session.id) && this.isValidUUID(session.userId)) {
      try {
        const row = this.mapToRow(session);
        await this.upsertSessionRow(row, 'sync');
      } catch (err) {
        console.warn('Supabase practice_sessions sync error:', err);
      } finally {
        this.readCache.invalidateAll();
      }
    }
  }

  public async update(session: PracticeSession): Promise<void> {
    this.inMemorySessions.set(session.id, session);
    this.persistToLocalStorage(session.userId);
    this.readCache.invalidateAll();

    if (isSupabaseConfigured() && this.isValidUUID(session.id) && this.isValidUUID(session.userId)) {
      try {
        const row = this.mapToRow(session);
        await this.upsertSessionRow(row, 'update');
      } catch (err) {
        console.warn('Supabase practice_sessions update error:', err);
      } finally {
        this.readCache.invalidateAll();
      }
    }
  }

  public async delete(id: string, userId: string): Promise<void> {
    const existing = this.inMemorySessions.get(id);
    if (
      existing &&
      UserStorageService.normalizeUserId(existing.userId) !== UserStorageService.normalizeUserId(userId)
    ) {
      return;
    }
    this.inMemorySessions.delete(id);
    this.persistToLocalStorage(userId);
    this.readCache.invalidateAll();

    if (isSupabaseConfigured() && this.isValidUUID(id) && this.isValidUUID(userId)) {
      try {
        const { error } = await this.client
          .from('practice_sessions')
          .delete()
          .eq('id', id)
          .eq('user_id', userId);
        if (error) {
          console.warn(
            'Supabase practice_sessions delete failed:',
            SensitiveDataRedactor.redactString(error.message)
          );
        }
      } catch (err) {
        console.warn('Supabase delete error:', err);
      } finally {
        this.readCache.invalidateAll();
      }
    }
  }

  public async getAggregatedStats(userId: string): Promise<AggregatedUserStats> {
    this.ensureLocalLoaded(userId);
    const normalizedUser = UserStorageService.normalizeUserId(userId);
    const cacheKey = `getAggregatedStats:${normalizedUser}`;

    const stats = await this.readCache.getOrLoad(cacheKey, async () => {
      const localById = new Map<string, PracticeSession>();
      for (const s of this.inMemorySessions.values()) {
        if (UserStorageService.normalizeUserId(s.userId) === normalizedUser && s.overallScore !== null) {
          localById.set(s.id, s);
        }
      }

      type ScoreRow = {
        id?: string;
        overall_score: number | null;
        pronunciation_score: number | null;
        fluency_score: number | null;
        lexical_score: number | null;
        grammar_score: number | null;
        duration_seconds: number | null;
      };

      const dbRowsById = new Map<string, ScoreRow>();
      let remoteQueried = false;
      let hadRemoteError = false;

      if (isSupabaseConfigured() && this.isValidUUID(userId)) {
        remoteQueried = true;
        try {
          const { data, error } = await this.client
            .from('practice_sessions')
            .select('id, overall_score, pronunciation_score, fluency_score, lexical_score, grammar_score, duration_seconds')
            .eq('user_id', userId)
            .not('overall_score', 'is', null)
            .returns<ScoreRow[]>();

          if (!error && data) {
            for (const row of data) {
              if (row.id && row.overall_score !== null) {
                dbRowsById.set(row.id, row);
              }
            }
          } else if (error) {
            hadRemoteError = true;
            console.warn(
              'Supabase getAggregatedStats failed:',
              SensitiveDataRedactor.redactString(error.message)
            );
          }
        } catch {
          hadRemoteError = true;
          // Fall back to local calculation
        }
      }

      // Merge DB rows with unsynced local sessions (deduplicated by ID, preferring DB values)
      const combinedEntries: Array<{
        overall: number | null;
        pronunciation: number | null;
        fluency: number | null;
        lexical: number | null;
        grammar: number | null;
        durationSeconds: number;
      }> = [];

      for (const row of dbRowsById.values()) {
        combinedEntries.push({
          overall: row.overall_score,
          pronunciation: row.pronunciation_score,
          fluency: row.fluency_score,
          lexical: row.lexical_score,
          grammar: row.grammar_score,
          durationSeconds: Math.max(0, row.duration_seconds ?? 0),
        });
      }

      for (const [id, session] of localById.entries()) {
        if (!dbRowsById.has(id)) {
          combinedEntries.push({
            overall: session.overallScore ? session.overallScore.getValue() : null,
            pronunciation: session.pronunciationScore ? session.pronunciationScore.getValue() : null,
            fluency: session.fluencyScore ? session.fluencyScore.getValue() : null,
            lexical: session.lexicalScore ? session.lexicalScore.getValue() : null,
            grammar: session.grammarScore ? session.grammarScore.getValue() : null,
            durationSeconds: Math.max(0, session.durationSeconds),
          });
        }
      }

      if (combinedEntries.length === 0) {
        return {
          value: {
            totalSessions: 0,
            totalDurationMinutes: 0,
            averageOverallBand: null,
            averagePronunciation: null,
            averageFluency: null,
            averageLexical: null,
            averageGrammar: null,
          },
          cacheable: remoteQueried && !hadRemoteError,
        };
      }

      let sumOverall = 0;
      let countOverall = 0;
      let sumP = 0;
      let countP = 0;
      let sumF = 0;
      let countF = 0;
      let sumL = 0;
      let countL = 0;
      let sumG = 0;
      let countG = 0;
      let totalSeconds = 0;

      for (const entry of combinedEntries) {
        if (typeof entry.overall === 'number' && Number.isFinite(entry.overall)) {
          sumOverall += entry.overall;
          countOverall++;
        }
        if (typeof entry.pronunciation === 'number' && Number.isFinite(entry.pronunciation)) {
          sumP += entry.pronunciation;
          countP++;
        }
        if (typeof entry.fluency === 'number' && Number.isFinite(entry.fluency)) {
          sumF += entry.fluency;
          countF++;
        }
        if (typeof entry.lexical === 'number' && Number.isFinite(entry.lexical)) {
          sumL += entry.lexical;
          countL++;
        }
        if (typeof entry.grammar === 'number' && Number.isFinite(entry.grammar)) {
          sumG += entry.grammar;
          countG++;
        }
        totalSeconds += entry.durationSeconds;
      }

      return {
        value: {
          totalSessions: combinedEntries.length,
          totalDurationMinutes: Math.round(totalSeconds / 60),
          averageOverallBand: countOverall > 0 ? BandScore.fromRawAverage(sumOverall / countOverall) : null,
          averagePronunciation: countP > 0 ? BandScore.fromRawAverage(sumP / countP) : null,
          averageFluency: countF > 0 ? BandScore.fromRawAverage(sumF / countF) : null,
          averageLexical: countL > 0 ? BandScore.fromRawAverage(sumL / countL) : null,
          averageGrammar: countG > 0 ? BandScore.fromRawAverage(sumG / countG) : null,
        },
        cacheable: remoteQueried && !hadRemoteError,
      };
    });

    return { ...stats };
  }

  private mapToDomain(row: PracticeSessionRow): PracticeSession {
    let metrics: SpeechMetrics | null = null;
    if (
      typeof row.words_per_minute === 'number' &&
      Number.isFinite(row.words_per_minute) &&
      row.words_per_minute >= 0 &&
      typeof row.hesitation_count === 'number' &&
      Number.isFinite(row.hesitation_count) &&
      row.hesitation_count >= 0
    ) {
      const safeCount = Math.floor(row.hesitation_count);
      metrics = SpeechMetrics.create({
        wpm: row.words_per_minute,
        hesitationCount: safeCount,
        silenceDurations: new Array(safeCount).fill(0.8),
        totalDurationSeconds: Math.max(0, row.duration_seconds || 0),
      });
    }

    const status: SessionStatus = row.overall_score !== null ? 'completed' : 'recording';

    return PracticeSession.reconstitute({
      id: row.id,
      userId: row.user_id,
      topicId: row.topic_id,
      mode: row.mode as PracticeMode,
      status,
      durationSeconds: Math.max(0, row.duration_seconds || 0),
      speechMetrics: metrics,
      overallScore: row.overall_score !== null ? BandScore.fromRawAverage(row.overall_score) : null,
      pronunciationScore: row.pronunciation_score !== null ? BandScore.fromRawAverage(row.pronunciation_score) : null,
      fluencyScore: row.fluency_score !== null ? BandScore.fromRawAverage(row.fluency_score) : null,
      lexicalScore: row.lexical_score !== null ? BandScore.fromRawAverage(row.lexical_score) : null,
      grammarScore: row.grammar_score !== null ? BandScore.fromRawAverage(row.grammar_score) : null,
      transcriptDialogue: row.transcript_dialogue || [],
      detailedFeedback: row.detailed_feedback || null,
      aiProviderUsed: row.ai_provider_used,
      createdAt: new Date(row.created_at),
    });
  }

  private mapToRow(session: PracticeSession): PracticeSessionRow {
    // PostgreSQL practice_sessions.topic_id is a nullable UUID FK; store null for non-UUID preset IDs
    const dbTopicId = this.isValidUUID(session.topicId) ? session.topicId : null;
    return {
      id: session.id,
      user_id: session.userId,
      topic_id: dbTopicId,
      mode: session.mode,
      duration_seconds: session.durationSeconds,
      overall_score: session.overallScore ? session.overallScore.getValue() : null,
      pronunciation_score: session.pronunciationScore ? session.pronunciationScore.getValue() : null,
      fluency_score: session.fluencyScore ? session.fluencyScore.getValue() : null,
      lexical_score: session.lexicalScore ? session.lexicalScore.getValue() : null,
      grammar_score: session.grammarScore ? session.grammarScore.getValue() : null,
      words_per_minute: session.speechMetrics ? session.speechMetrics.getWpm() : null,
      hesitation_count: session.speechMetrics ? session.speechMetrics.getHesitationCount() : null,
      transcript_dialogue: [...session.transcriptDialogue],
      detailed_feedback: session.detailedFeedback || {
        summary: '',
        strengths: [],
        weaknesses: [],
        suggestedPhrases: [],
        grammarCorrections: [],
        vocabularyEnhancements: [],
      },
      ai_provider_used: this.mapProviderToColumn(session.aiProviderUsed),
      created_at: session.createdAt.toISOString(),
    };
  }
}
