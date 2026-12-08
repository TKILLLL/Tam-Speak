import { SupabaseClient } from '@supabase/supabase-js';
import { IUserRepository } from '../../domain/interfaces/IUserRepository';
import { User, SkillLevel } from '../../domain/entities/User';
import { EmailAddress } from '../../domain/value-objects/EmailAddress';
import { BandScore } from '../../domain/value-objects/BandScore';
import { isSupabaseConfigured } from '../database/supabase/supabaseClient';
import { SensitiveDataRedactor } from '../security/SensitiveDataRedactor';
import { RepositoryReadCache } from './RepositoryReadCache';

interface ProfileRow {
  id: string;
  email: string;
  display_name: string | null;
  avatar_url: string | null;
  target_band: number | null;
  current_level: string | null;
  streak_days: number | null;
  last_practice_date: string | null;
  total_practice_minutes: number | null;
  role?: string | null;
  has_completed_onboarding?: boolean | null;
  created_at: string;
  updated_at: string;
}

export class SupabaseUserRepository implements IUserRepository {
  private readonly readCache = new RepositoryReadCache(5_000);

  constructor(private readonly client: SupabaseClient) {}

  public clearMemoryCache(): void {
    this.readCache.invalidateAll();
  }

  private isValidUUID(str: string): boolean {
    if (!str || typeof str !== 'string') return false;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      str.trim()
    );
  }

  public async findById(id: string): Promise<User | null> {
    if (!isSupabaseConfigured() || !this.isValidUUID(id)) {
      return null;
    }

    const cacheKey = `findById:${id.trim()}`;
    return await this.readCache.getOrLoad(cacheKey, async () => {
      try {
        const { data, error } = await this.client
          .from('profiles')
          .select('*')
          .eq('id', id)
          .maybeSingle<ProfileRow>();

        if (error) {
          return { value: null, cacheable: false };
        }
        if (!data) {
          return { value: null, cacheable: true };
        }
        return { value: this.mapToDomain(data), cacheable: true };
      } catch (err) {
        console.warn(
          'SupabaseUserRepository.findById failed:',
          SensitiveDataRedactor.redactString((err as Error)?.message || '')
        );
        return { value: null, cacheable: false };
      }
    });
  }

  public async findByEmail(email: EmailAddress): Promise<User | null> {
    if (!isSupabaseConfigured()) {
      return null;
    }

    const normalizedEmail = email.getValue().toLowerCase();
    const cacheKey = `findByEmail:${normalizedEmail}`;
    return await this.readCache.getOrLoad(cacheKey, async () => {
      try {
        const { data, error } = await this.client
          .from('profiles')
          .select('*')
          .eq('email', email.getValue())
          .maybeSingle<ProfileRow>();

        if (error) {
          return { value: null, cacheable: false };
        }
        if (!data) {
          return { value: null, cacheable: true };
        }
        return { value: this.mapToDomain(data), cacheable: true };
      } catch (err) {
        console.warn(
          'SupabaseUserRepository.findByEmail failed:',
          SensitiveDataRedactor.redactString((err as Error)?.message || '')
        );
        return { value: null, cacheable: false };
      }
    });
  }

  public async save(user: User): Promise<void> {
    this.readCache.invalidateAll();

    if (!isSupabaseConfigured() || !this.isValidUUID(user.id)) {
      return;
    }

    try {
      const row = this.mapToRow(user);
      const { error } = await this.client.from('profiles').upsert(row, { onConflict: 'id' });
      if (error) {
        throw new Error(`Failed to save user: ${SensitiveDataRedactor.redactString(error.message)}`);
      }
    } catch (err) {
      throw new Error(
        `Failed to save user: ${SensitiveDataRedactor.redactString((err as Error)?.message || 'Unknown error')}`
      );
    } finally {
      this.readCache.invalidateAll();
    }
  }

  public async update(user: User): Promise<void> {
    this.readCache.invalidateAll();

    if (!isSupabaseConfigured() || !this.isValidUUID(user.id)) {
      return;
    }

    try {
      const row = this.mapToRow(user);
      const { error } = await this.client
        .from('profiles')
        .update(row)
        .eq('id', user.id);

      if (error) {
        throw new Error(`Failed to update user: ${SensitiveDataRedactor.redactString(error.message)}`);
      }
    } catch (err) {
      throw new Error(
        `Failed to update user: ${SensitiveDataRedactor.redactString((err as Error)?.message || 'Unknown error')}`
      );
    } finally {
      this.readCache.invalidateAll();
    }
  }

  private mapToDomain(row: ProfileRow): User {
    return User.reconstitute({
      id: row.id,
      email: EmailAddress.create(row.email),
      displayName: row.display_name || 'Speaking Learner',
      avatarUrl: row.avatar_url,
      targetBand: row.target_band ? BandScore.fromRawAverage(row.target_band) : BandScore.create(7.5),
      currentLevel: (row.current_level as SkillLevel) || 'unrated',
      streakDays: row.streak_days ?? 0,
      lastPracticeDate: row.last_practice_date,
      totalPracticeMinutes: row.total_practice_minutes ?? 0,
      role: row.role === 'admin' ? 'admin' : 'user',
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    });
  }

  private mapToRow(user: User): ProfileRow {
    return {
      id: user.id,
      email: user.email.getValue(),
      display_name: user.displayName,
      avatar_url: user.avatarUrl,
      target_band: user.targetBand.getValue(),
      current_level: user.currentLevel,
      streak_days: user.streakDays,
      last_practice_date: user.lastPracticeDate,
      total_practice_minutes: user.totalPracticeMinutes,
      role: user.role,
      created_at: user.createdAt.toISOString(),
      updated_at: user.updatedAt.toISOString(),
    };
  }
}
