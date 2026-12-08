import { SupabaseClient } from '@supabase/supabase-js';
import { ITopicRepository } from '../../domain/interfaces/ITopicRepository';
import { CustomTopic } from '../../domain/entities/CustomTopic';
import { SkillLevel } from '../../domain/entities/User';
import { isSupabaseConfigured } from '../database/supabase/supabaseClient';
import { UserStorageService } from '../security/UserStorageService';
import { SensitiveDataRedactor } from '../security/SensitiveDataRedactor';
import { RepositoryReadCache } from './RepositoryReadCache';

interface CustomTopicRow {
  id: string;
  user_id: string;
  title: string;
  description: string;
  context_prompt: string;
  ai_role: string;
  user_role: string;
  target_keywords: string[];
  target_level: string;
  is_public: boolean;
  created_at: string;
  updated_at: string;
}

export class SupabaseTopicRepository implements ITopicRepository {
  private readonly inMemoryTopics = new Map<string, CustomTopic>();
  private readonly readCache = new RepositoryReadCache(5_000);

  constructor(private readonly client: SupabaseClient) {}

  public clearMemoryCache(): void {
    this.inMemoryTopics.clear();
    this.readCache.invalidateAll();
  }

  private isValidUUID(str: string): boolean {
    if (!str || typeof str !== 'string') return false;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    return uuidRegex.test(str.trim());
  }

  public async findById(id: string, userId?: string): Promise<CustomTopic | null> {
    if (this.inMemoryTopics.has(id)) {
      const cached = this.inMemoryTopics.get(id)!;
      if (
        userId &&
        !cached.isPublic &&
        UserStorageService.normalizeUserId(cached.userId) !== UserStorageService.normalizeUserId(userId)
      ) {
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
        const { data, error } = await this.client
          .from('custom_topics')
          .select('*')
          .eq('id', id)
          .maybeSingle<CustomTopicRow>();

        if (error) {
          return { value: null, cacheable: false };
        }
        if (!data) {
          return { value: null, cacheable: true };
        }
        const topic = this.mapToDomain(data);
        if (
          userId &&
          !topic.isPublic &&
          UserStorageService.normalizeUserId(topic.userId) !== UserStorageService.normalizeUserId(userId)
        ) {
          return { value: null, cacheable: true };
        }
        if (isCurrent()) {
          this.inMemoryTopics.set(topic.id, topic);
        }
        return { value: topic, cacheable: true };
      } catch {
        return { value: null, cacheable: false };
      }
    });
  }

  public async findByUserId(userId: string): Promise<CustomTopic[]> {
    const normalizedUser = UserStorageService.normalizeUserId(userId);
    const cacheKey = `findByUserId:${normalizedUser}`;

    const topics = await this.readCache.getOrLoad(cacheKey, async (isCurrent) => {
      const memoryMatches = Array.from(this.inMemoryTopics.values())
        .filter((t) => UserStorageService.normalizeUserId(t.userId) === normalizedUser)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

      if (!isSupabaseConfigured() || !this.isValidUUID(userId)) {
        return { value: memoryMatches, cacheable: false };
      }

      try {
        const { data, error } = await this.client
          .from('custom_topics')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false })
          .returns<CustomTopicRow[]>();

        if (error || !data) {
          if (error) {
            console.warn(
              'Supabase custom_topics query failed:',
              SensitiveDataRedactor.redactString(error.message)
            );
          }
          return { value: memoryMatches, cacheable: false };
        }

        const merged = new Map<string, CustomTopic>();
        for (const localTopic of memoryMatches) {
          merged.set(localTopic.id, localTopic);
        }
        for (const row of data) {
          const dbTopic = this.mapToDomain(row);
          if (isCurrent()) {
            this.inMemoryTopics.set(dbTopic.id, dbTopic);
          }
          merged.set(dbTopic.id, dbTopic);
        }

        const result = Array.from(merged.values()).sort(
          (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
        );
        return { value: result, cacheable: true };
      } catch {
        return { value: memoryMatches, cacheable: false };
      }
    });

    return [...topics];
  }

  public async findPublicTopics(level?: SkillLevel): Promise<CustomTopic[]> {
    if (!isSupabaseConfigured()) {
      return Array.from(this.inMemoryTopics.values()).filter(
        (t) => t.isPublic && (!level || t.targetLevel === level)
      );
    }

    const cacheKey = `findPublicTopics:${level ?? 'all'}`;
    const topics = await this.readCache.getOrLoad(cacheKey, async () => {
      try {
        let query = this.client
          .from('custom_topics')
          .select('*')
          .eq('is_public', true)
          .order('created_at', { ascending: false });

        if (level) {
          query = query.eq('target_level', level);
        }

        const { data, error } = await query.returns<CustomTopicRow[]>();
        if (error || !data) {
          return { value: [] as CustomTopic[], cacheable: false };
        }
        return { value: data.map((row) => this.mapToDomain(row)), cacheable: true };
      } catch {
        return { value: [] as CustomTopic[], cacheable: false };
      }
    });

    return [...topics];
  }

  public async save(topic: CustomTopic): Promise<void> {
    this.inMemoryTopics.set(topic.id, topic);
    this.readCache.invalidateAll();

    if (isSupabaseConfigured() && this.isValidUUID(topic.id) && this.isValidUUID(topic.userId)) {
      try {
        const row = this.mapToRow(topic);
        const { error } = await this.client
          .from('custom_topics')
          .upsert(row, { onConflict: 'id' });
        if (error) {
          console.warn(
            'Supabase custom_topics sync failed:',
            SensitiveDataRedactor.redactString(error.message)
          );
        }
      } catch (err) {
        console.warn('Supabase custom_topics sync error:', err);
      } finally {
        this.readCache.invalidateAll();
      }
    }
  }

  public async update(topic: CustomTopic): Promise<void> {
    this.inMemoryTopics.set(topic.id, topic);
    this.readCache.invalidateAll();

    if (isSupabaseConfigured() && this.isValidUUID(topic.id) && this.isValidUUID(topic.userId)) {
      try {
        const row = this.mapToRow(topic);
        const { error } = await this.client
          .from('custom_topics')
          .upsert(row, { onConflict: 'id' });
        if (error) {
          console.warn(
            'Supabase custom_topics update failed:',
            SensitiveDataRedactor.redactString(error.message)
          );
        }
      } catch (err) {
        console.warn('Supabase custom_topics update error:', err);
      } finally {
        this.readCache.invalidateAll();
      }
    }
  }

  public async delete(id: string, userId: string): Promise<void> {
    const existing = this.inMemoryTopics.get(id);
    if (
      existing &&
      UserStorageService.normalizeUserId(existing.userId) !== UserStorageService.normalizeUserId(userId)
    ) {
      return;
    }
    this.inMemoryTopics.delete(id);
    this.readCache.invalidateAll();

    if (isSupabaseConfigured() && this.isValidUUID(id) && this.isValidUUID(userId)) {
      try {
        const { error } = await this.client
          .from('custom_topics')
          .delete()
          .eq('id', id)
          .eq('user_id', userId);
        if (error) {
          console.warn(
            'Supabase custom_topics delete failed:',
            SensitiveDataRedactor.redactString(error.message)
          );
        }
      } catch (err) {
        console.warn('Supabase custom_topics delete error:', err);
      } finally {
        this.readCache.invalidateAll();
      }
    }
  }

  private mapToDomain(row: CustomTopicRow): CustomTopic {
    return CustomTopic.reconstitute({
      id: row.id,
      userId: row.user_id,
      title: row.title,
      description: row.description,
      contextPrompt: row.context_prompt,
      aiRole: row.ai_role,
      userRole: row.user_role,
      targetKeywords: row.target_keywords || [],
      targetLevel: (row.target_level as SkillLevel) || 'b2',
      isPublic: row.is_public,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    });
  }

  private mapToRow(topic: CustomTopic): CustomTopicRow {
    return {
      id: topic.id,
      user_id: topic.userId,
      title: topic.title,
      description: topic.description,
      context_prompt: topic.contextPrompt,
      ai_role: topic.aiRole,
      user_role: topic.userRole,
      target_keywords: [...topic.targetKeywords],
      target_level: topic.targetLevel,
      is_public: topic.isPublic,
      created_at: topic.createdAt.toISOString(),
      updated_at: topic.updatedAt.toISOString(),
    };
  }
}
