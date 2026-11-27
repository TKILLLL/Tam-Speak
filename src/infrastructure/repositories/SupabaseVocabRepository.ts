import { SupabaseClient } from '@supabase/supabase-js';
import { IVocabRepository } from '../../domain/interfaces/IVocabRepository';
import { VocabularyItem } from '../../domain/entities/VocabularyItem';
import { IPAPhonetic } from '../../domain/value-objects/IPAPhonetic';
import { isSupabaseConfigured } from '../database/supabase/supabaseClient';
import { UserStorageService } from '../security/UserStorageService';
import { SensitiveDataRedactor } from '../security/SensitiveDataRedactor';

interface VocabularyRow {
  id: string;
  user_id: string;
  word: string;
  ipa: string | null;
  definition_en: string;
  definition_vi: string | null;
  example_sentence: string | null;
  collocations: string[];
  synonyms: string[];
  mastery_level: number;
  next_review_date: string;
  last_reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

export class SupabaseVocabRepository implements IVocabRepository {
  private readonly inMemoryVocab = new Map<string, VocabularyItem>();

  constructor(private readonly client: SupabaseClient) {}

  public clearMemoryCache(): void {
    this.inMemoryVocab.clear();
  }

  private isValidUUID(str: string): boolean {
    if (!str || typeof str !== 'string') return false;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      str.trim()
    );
  }

  public async findById(id: string, userId?: string): Promise<VocabularyItem | null> {
    if (this.inMemoryVocab.has(id)) {
      const cached = this.inMemoryVocab.get(id) || null;
      if (
        cached &&
        userId &&
        UserStorageService.normalizeUserId(cached.userId) !== UserStorageService.normalizeUserId(userId)
      ) {
        return null;
      }
      return cached;
    }

    if (!isSupabaseConfigured() || !this.isValidUUID(id)) return null;

    try {
      let query = this.client
        .from('vocabulary_bank')
        .select('*')
        .eq('id', id);

      if (userId && this.isValidUUID(userId)) {
        query = query.eq('user_id', userId);
      }

      const { data, error } = await query.maybeSingle<VocabularyRow>();

      if (error || !data) return null;
      const domain = this.mapToDomain(data);
      this.inMemoryVocab.set(domain.id, domain);
      return domain;
    } catch {
      return null;
    }
  }

  public async findByWord(userId: string, word: string): Promise<VocabularyItem | null> {
    const normalizedUser = UserStorageService.normalizeUserId(userId);
    const normalizedWord = word.trim().toLowerCase();
    for (const item of this.inMemoryVocab.values()) {
      if (
        UserStorageService.normalizeUserId(item.userId) === normalizedUser &&
        item.word.toLowerCase() === normalizedWord
      ) {
        return item;
      }
    }

    if (!isSupabaseConfigured() || !this.isValidUUID(userId)) return null;

    try {
      const { data, error } = await this.client
        .from('vocabulary_bank')
        .select('*')
        .eq('user_id', userId)
        .eq('word', normalizedWord)
        .maybeSingle<VocabularyRow>();

      if (error || !data) return null;
      const domain = this.mapToDomain(data);
      this.inMemoryVocab.set(domain.id, domain);
      return domain;
    } catch {
      return null;
    }
  }

  public async findDueForReview(userId: string, limit = 20): Promise<VocabularyItem[]> {
    const today = new Date().toISOString().split('T')[0]!;
    const normalizedUser = UserStorageService.normalizeUserId(userId);
    const inMemList = Array.from(this.inMemoryVocab.values())
      .filter(
        (v) =>
          UserStorageService.normalizeUserId(v.userId) === normalizedUser &&
          v.nextReviewDate <= today
      )
      .sort((a, b) => a.nextReviewDate.localeCompare(b.nextReviewDate));

    if (!isSupabaseConfigured() || !this.isValidUUID(userId)) {
      return inMemList.slice(0, limit);
    }

    try {
      const { data, error } = await this.client
        .from('vocabulary_bank')
        .select('*')
        .eq('user_id', userId)
        .lte('next_review_date', today)
        .order('next_review_date', { ascending: true })
        .limit(limit)
        .returns<VocabularyRow[]>();

      if (error || !data) {
        if (error) {
          console.warn(
            'Supabase vocabulary_bank due query failed:',
            SensitiveDataRedactor.redactString(error.message)
          );
        }
        return inMemList.slice(0, limit);
      }

      const merged = new Map<string, VocabularyItem>();
      for (const localItem of inMemList) {
        merged.set(localItem.id, localItem);
      }
      for (const row of data) {
        const item = this.mapToDomain(row);
        this.inMemoryVocab.set(item.id, item);
        merged.set(item.id, item);
      }

      return Array.from(merged.values())
        .sort((a, b) => a.nextReviewDate.localeCompare(b.nextReviewDate))
        .slice(0, limit);
    } catch {
      return inMemList.slice(0, limit);
    }
  }

  public async findAllByUserId(userId: string): Promise<VocabularyItem[]> {
    const normalizedUser = UserStorageService.normalizeUserId(userId);
    const inMemList = Array.from(this.inMemoryVocab.values())
      .filter((v) => UserStorageService.normalizeUserId(v.userId) === normalizedUser)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    if (!isSupabaseConfigured() || !this.isValidUUID(userId)) {
      return inMemList;
    }

    try {
      const { data, error } = await this.client
        .from('vocabulary_bank')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .returns<VocabularyRow[]>();

      if (error || !data) {
        if (error) {
          console.warn(
            'Supabase vocabulary_bank list query failed:',
            SensitiveDataRedactor.redactString(error.message)
          );
        }
        return inMemList;
      }

      const merged = new Map<string, VocabularyItem>();
      for (const localItem of inMemList) {
        merged.set(localItem.id, localItem);
      }
      for (const row of data) {
        const item = this.mapToDomain(row);
        this.inMemoryVocab.set(item.id, item);
        merged.set(item.id, item);
      }

      return Array.from(merged.values()).sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
      );
    } catch {
      return inMemList;
    }
  }

  public async save(item: VocabularyItem): Promise<void> {
    this.inMemoryVocab.set(item.id, item);

    if (!isSupabaseConfigured() || !this.isValidUUID(item.id) || !this.isValidUUID(item.userId)) {
      return;
    }

    try {
      const row = this.mapToRow(item);
      const { error } = await this.client
        .from('vocabulary_bank')
        .upsert(row, { onConflict: 'user_id,word' });
      if (error) {
        console.warn(
          'Supabase vocabulary_bank upsert failed:',
          SensitiveDataRedactor.redactString(error.message)
        );
      }
    } catch (err) {
      console.warn('Supabase vocabulary_bank upsert network error:', err);
    }
  }

  public async update(item: VocabularyItem): Promise<void> {
    this.inMemoryVocab.set(item.id, item);

    if (!isSupabaseConfigured() || !this.isValidUUID(item.id) || !this.isValidUUID(item.userId)) {
      return;
    }

    try {
      const row = this.mapToRow(item);
      const { error } = await this.client
        .from('vocabulary_bank')
        .upsert(row, { onConflict: 'id' });

      if (error) {
        console.warn(
          'Supabase vocabulary_bank update failed:',
          SensitiveDataRedactor.redactString(error.message)
        );
      }
    } catch (err) {
      console.warn('Supabase vocabulary_bank update network error:', err);
    }
  }

  public async delete(id: string, userId: string): Promise<void> {
    this.inMemoryVocab.delete(id);

    if (!isSupabaseConfigured() || !this.isValidUUID(id) || !this.isValidUUID(userId)) {
      return;
    }

    try {
      const { error } = await this.client
        .from('vocabulary_bank')
        .delete()
        .eq('id', id)
        .eq('user_id', userId);

      if (error) {
        console.warn(
          'Supabase vocabulary_bank delete failed:',
          SensitiveDataRedactor.redactString(error.message)
        );
      }
    } catch (err) {
      console.warn('Supabase vocabulary_bank delete network error:', err);
    }
  }

  private mapToDomain(row: VocabularyRow): VocabularyItem {
    let ipaVo: IPAPhonetic | null = null;
    if (row.ipa) {
      try {
        ipaVo = IPAPhonetic.create(row.ipa);
      } catch {
        ipaVo = null;
      }
    }

    return VocabularyItem.reconstitute({
      id: row.id,
      userId: row.user_id,
      word: row.word,
      ipa: ipaVo,
      definitionEn: row.definition_en,
      definitionVi: row.definition_vi,
      exampleSentence: row.example_sentence,
      collocations: row.collocations || [],
      synonyms: row.synonyms || [],
      masteryLevel: row.mastery_level,
      nextReviewDate: row.next_review_date,
      lastReviewedAt: row.last_reviewed_at ? new Date(row.last_reviewed_at) : null,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    });
  }

  private mapToRow(item: VocabularyItem): VocabularyRow {
    return {
      id: item.id,
      user_id: item.userId,
      word: item.word,
      ipa: item.ipa ? item.ipa.getRawIPA() : null,
      definition_en: item.definitionEn,
      definition_vi: item.definitionVi,
      example_sentence: item.exampleSentence,
      collocations: [...item.collocations],
      synonyms: [...item.synonyms],
      mastery_level: item.masteryLevel,
      next_review_date: item.nextReviewDate,
      last_reviewed_at: item.lastReviewedAt ? item.lastReviewedAt.toISOString() : null,
      created_at: item.createdAt.toISOString(),
      updated_at: item.updatedAt.toISOString(),
    };
  }
}
