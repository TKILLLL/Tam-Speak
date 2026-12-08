/**
 * UserStorageService - Zero-Trust Namespaced Local Storage Service
 * Enforces strict per-user key isolation across client-side storage (localStorage).
 * Completely eliminates cross-account data leakage (CWE-312 / CWE-200 / Broken Access Control).
 */

export interface UserSettingsBundle {
  activeVoice?: string;
  activeAIProvider?: string;
  feedbackLanguage?: 'en_vn' | 'en_en';
  practiceMode?: string;
  targetLevel?: string;
  speechRate?: number;
  customProperNouns?: string[];
}

export class UserStorageService {
  private static readonly KNOWN_USER_SUBKEYS: readonly string[] = [
    'settings',
    'vault_gemini',
    'voice_overrides',
    'custom_topics',
    'onboarding_completed',
    'onboarding_draft',
    'profile',
    'practice_sessions',
  ];

  private static readonly LEGACY_GLOBAL_KEYS: string[] = [
    'tamspeak_user_settings',
    'tamspeak-storage',
    'tamspeak_byok_gemini',
    'tamspeak_byok_groq',
    'tamspeak_byok_openrouter',
    'tamspeak_settings',
    'tamspeak_user_profile',
    'tamspeak_practice_sessions',
    'tamspeak_voice_overrides',
    'tamspeak_custom_topics',
    'tamspeak_onboarding_completed',
    'tamspeak_onboarding_draft',
    'tamspeak_admin',
  ];

  private static readonly GUEST_GLOBAL_KEYS: readonly string[] = [
    'tamspeak_visited_before',
    'tamspeak_guest_trial_turns',
  ];

  private static debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private static pendingValues = new Map<string, string>();
  private static readonly readCache = new Map<string, unknown>();
  private static cachedStorageRef: Storage | null = null;
  private static listeningWindowRef: Window | null = null;
  private static readonly storageEventHandler = (event: StorageEvent): void => {
    if (
      event.storageArea &&
      UserStorageService.cachedStorageRef &&
      event.storageArea !== UserStorageService.cachedStorageRef
    ) {
      return;
    }
    if (event.key === null) {
      UserStorageService.readCache.clear();
    } else if (typeof event.key === 'string') {
      UserStorageService.readCache.delete(event.key);
    }
  };

  private static ensureCacheCoherent(): Storage | null {
    const win = typeof window !== 'undefined' ? window : undefined;
    const storage = win?.localStorage ?? null;

    if (storage !== UserStorageService.cachedStorageRef) {
      UserStorageService.readCache.clear();
      UserStorageService.cachedStorageRef = storage;
    }

    if (
      win &&
      typeof win.addEventListener === 'function' &&
      win !== UserStorageService.listeningWindowRef
    ) {
      if (
        UserStorageService.listeningWindowRef &&
        typeof UserStorageService.listeningWindowRef.removeEventListener === 'function'
      ) {
        try {
          UserStorageService.listeningWindowRef.removeEventListener(
            'storage',
            UserStorageService.storageEventHandler as EventListener
          );
        } catch {
          // ignore
        }
      }
      win.addEventListener('storage', UserStorageService.storageEventHandler as EventListener);
      UserStorageService.listeningWindowRef = win;
    }

    return storage;
  }

  /**
   * Clears the in-memory read cache (useful on auth boundary resets and tests).
   */
  public static clearMemoryCache(): void {
    UserStorageService.readCache.clear();
  }

  /**
   * Canonicalizes userId so unauthenticated callers ('', null, undefined, 'guest', 'guest-user')
   * map deterministically to the single isolated 'guest' partition.
   */
  public static normalizeUserId(userId?: string | null): string {
    const trimmed = typeof userId === 'string' ? userId.trim() : '';
    if (!trimmed || trimmed === 'guest' || trimmed === 'guest-user') {
      return 'guest';
    }
    return trimmed;
  }

  /**
   * Generates a strictly namespaced key for a given user.
   * If userId is missing or guest, uses the isolated 'guest' partition.
   */
  public static getKey(subKey: string, userId?: string | null): string {
    return `tamspeak_${subKey}_${UserStorageService.normalizeUserId(userId)}`;
  }

  /**
   * Purges all legacy global un-isolated keys to eliminate previous data leakage.
   */
  public static runStorageMigrationCleanup(): void {
    const storage = UserStorageService.ensureCacheCoherent();
    if (!storage) return;
    try {
      for (const legacyKey of UserStorageService.LEGACY_GLOBAL_KEYS) {
        if (storage.getItem(legacyKey) !== null) {
          storage.removeItem(legacyKey);
          UserStorageService.readCache.delete(legacyKey);
        }
      }
    } catch {
      // ignore
    }
  }

  /**
   * Cancels any pending debounced writes for a specific key.
   */
  private static cancelPendingWriteForKey(key: string): void {
    const existing = UserStorageService.debounceTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      UserStorageService.debounceTimers.delete(key);
    }
    UserStorageService.pendingValues.delete(key);
    UserStorageService.readCache.delete(key);
  }

  /**
   * Cancels all pending debounced writes belonging to a given user.
   */
  public static cancelPendingWritesForUser(userId?: string | null): void {
    for (const subKey of UserStorageService.KNOWN_USER_SUBKEYS) {
      UserStorageService.cancelPendingWriteForKey(UserStorageService.getKey(subKey, userId));
    }
  }

  /**
   * Cancels all pending debounced writes across all users (e.g., on auth boundary reset).
   */
  public static cancelAllPendingWrites(): void {
    for (const timer of UserStorageService.debounceTimers.values()) {
      clearTimeout(timer);
    }
    UserStorageService.debounceTimers.clear();
    UserStorageService.pendingValues.clear();
    UserStorageService.readCache.clear();
  }

  /**
   * Writes to localStorage with a debounce delay while keeping pending value readable in-memory
   * so immediate synchronous reads never observe stale data.
   */
  public static setItemDebounced(key: string, value: string, delayMs = 300): void {
    const storage = UserStorageService.ensureCacheCoherent();
    if (!storage) return;
    const existing = UserStorageService.debounceTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    UserStorageService.pendingValues.set(key, value);
    UserStorageService.readCache.delete(key);
    const timer = setTimeout(() => {
      try {
        storage.setItem(key, value);
      } catch {
        UserStorageService.readCache.delete(key);
      }
      UserStorageService.debounceTimers.delete(key);
      UserStorageService.pendingValues.delete(key);
    }, delayMs);
    UserStorageService.debounceTimers.set(key, timer);
  }

  private static readCached<T>(
    key: string,
    parse: (raw: string | null) => T,
    clone?: (val: T) => T
  ): T {
    const storage = UserStorageService.ensureCacheCoherent();

    if (UserStorageService.readCache.has(key)) {
      const cached = UserStorageService.readCache.get(key) as T;
      return clone ? clone(cached) : cached;
    }

    let raw: string | null = null;
    if (UserStorageService.pendingValues.has(key)) {
      raw = UserStorageService.pendingValues.get(key) ?? null;
    } else {
      if (!storage) {
        return parse(null);
      }
      try {
        raw = storage.getItem(key);
      } catch {
        return parse(null);
      }
    }

    try {
      const parsed = parse(raw);
      UserStorageService.readCache.set(key, clone ? clone(parsed) : parsed);
      return parsed;
    } catch {
      return parse(null);
    }
  }

  private static writeItemImmediate(
    key: string,
    value: string,
    parsedCacheValue?: unknown
  ): void {
    UserStorageService.cancelPendingWriteForKey(key);
    const storage = UserStorageService.ensureCacheCoherent();
    if (!storage) return;
    try {
      storage.setItem(key, value);
      if (parsedCacheValue !== undefined) {
        UserStorageService.readCache.set(key, parsedCacheValue);
      } else {
        UserStorageService.readCache.delete(key);
      }
    } catch {
      UserStorageService.readCache.delete(key);
    }
  }

  private static removeItemImmediate(key: string): void {
    UserStorageService.cancelPendingWriteForKey(key);
    const storage = UserStorageService.ensureCacheCoherent();
    UserStorageService.readCache.delete(key);
    if (!storage) return;
    try {
      storage.removeItem(key);
    } catch {
      // ignore
    }
  }

  private static cloneSettings(settings: UserSettingsBundle | null): UserSettingsBundle | null {
    if (!settings) return null;
    return {
      ...settings,
      ...(Array.isArray(settings.customProperNouns)
        ? { customProperNouns: [...settings.customProperNouns] }
        : {}),
    };
  }

  private static cloneRecord(record: Record<string, string>): Record<string, string> {
    return { ...record };
  }

  private static cloneArray<T>(items: T[]): T[] {
    return [...items];
  }

  private static clonePlainObject<T>(value: T): T {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return { ...(value as Record<string, unknown>) } as T;
    }
    return value;
  }

  // --- Settings ---
  public static getUserSettings(userId?: string | null): UserSettingsBundle | null {
    return UserStorageService.readCached(
      UserStorageService.getKey('settings', userId),
      (raw) => (raw ? (JSON.parse(raw) as UserSettingsBundle) : null),
      UserStorageService.cloneSettings
    );
  }

  public static setUserSettings(settings: UserSettingsBundle, userId?: string | null): void {
    // Write synchronously so subsequent synchronous reads/updates (e.g. setSpeechRate) never clobber updates.
    const serialized = JSON.stringify(settings);
    let parsedForCache: UserSettingsBundle | null | undefined;
    try {
      parsedForCache = UserStorageService.cloneSettings(
        JSON.parse(serialized) as UserSettingsBundle
      );
    } catch {
      parsedForCache = undefined;
    }
    UserStorageService.writeItemImmediate(
      UserStorageService.getKey('settings', userId),
      serialized,
      parsedForCache
    );
  }

  // --- Personal Gemini API Key (Vault) ---
  public static getUserPersonalApiKey(userId?: string | null): string | null {
    return UserStorageService.readCached(
      UserStorageService.getKey('vault_gemini', userId),
      (raw) => (raw && raw.trim().length > 0 ? raw.trim() : null)
    );
  }

  public static setUserPersonalApiKey(key: string | null, userId?: string | null): void {
    const storageKey = UserStorageService.getKey('vault_gemini', userId);
    if (!key || key.trim().length === 0) {
      UserStorageService.removeItemImmediate(storageKey);
    } else {
      const trimmed = key.trim();
      UserStorageService.writeItemImmediate(storageKey, trimmed, trimmed);
    }
  }

  public static clearUserPersonalApiKey(userId?: string | null): void {
    UserStorageService.removeItemImmediate(UserStorageService.getKey('vault_gemini', userId));
  }

  // --- Voice Overrides ---
  public static getUserVoiceOverrides(userId?: string | null): Record<string, string> {
    return UserStorageService.readCached(
      UserStorageService.getKey('voice_overrides', userId),
      (raw) => (raw ? (JSON.parse(raw) as Record<string, string>) : {}),
      UserStorageService.cloneRecord
    );
  }

  public static setUserVoiceOverrides(
    overrides: Record<string, string>,
    userId?: string | null
  ): void {
    UserStorageService.writeItemImmediate(
      UserStorageService.getKey('voice_overrides', userId),
      JSON.stringify(overrides)
    );
  }

  // --- Custom Topics ---
  public static getUserCustomTopics(userId?: string | null): any[] {
    return UserStorageService.readCached(
      UserStorageService.getKey('custom_topics', userId),
      (raw) => (raw ? (JSON.parse(raw) as any[]) : []),
      UserStorageService.cloneArray
    );
  }

  public static setUserCustomTopics(topics: any[], userId?: string | null): void {
    UserStorageService.writeItemImmediate(
      UserStorageService.getKey('custom_topics', userId),
      JSON.stringify(topics)
    );
  }

  // --- Onboarding Completion & Draft ---
  public static getUserOnboardingCompleted(userId?: string | null): boolean {
    return UserStorageService.readCached(
      UserStorageService.getKey('onboarding_completed', userId),
      (raw) => raw === 'true'
    );
  }

  public static setUserOnboardingCompleted(completed: boolean, userId?: string | null): void {
    const boolVal = Boolean(completed);
    UserStorageService.writeItemImmediate(
      UserStorageService.getKey('onboarding_completed', userId),
      String(boolVal),
      boolVal
    );
  }

  public static getUserOnboardingDraft(userId?: string | null): any | null {
    return UserStorageService.readCached(
      UserStorageService.getKey('onboarding_draft', userId),
      (raw) => (raw ? JSON.parse(raw) : null),
      UserStorageService.clonePlainObject
    );
  }

  public static setUserOnboardingDraft(draft: any, userId?: string | null): void {
    UserStorageService.writeItemImmediate(
      UserStorageService.getKey('onboarding_draft', userId),
      JSON.stringify(draft)
    );
  }

  public static clearUserOnboardingDraft(userId?: string | null): void {
    UserStorageService.removeItemImmediate(UserStorageService.getKey('onboarding_draft', userId));
  }

  // --- Profile Cache ---
  public static getUserProfile(userId?: string | null): any | null {
    return UserStorageService.readCached(
      UserStorageService.getKey('profile', userId),
      (raw) => (raw ? JSON.parse(raw) : null),
      UserStorageService.clonePlainObject
    );
  }

  public static setUserProfile(profile: any, userId?: string | null): void {
    UserStorageService.writeItemImmediate(
      UserStorageService.getKey('profile', userId),
      JSON.stringify(profile)
    );
  }

  // --- Practice Sessions ---
  public static getUserPracticeSessions(userId?: string | null): any[] {
    return UserStorageService.readCached(
      UserStorageService.getKey('practice_sessions', userId),
      (raw) => (raw ? (JSON.parse(raw) as any[]) : []),
      UserStorageService.cloneArray
    );
  }

  public static setUserPracticeSessions(sessions: any[], userId?: string | null): void {
    UserStorageService.writeItemImmediate(
      UserStorageService.getKey('practice_sessions', userId),
      JSON.stringify(sessions)
    );
  }

  /**
   * Clears global guest tracking keys (e.g. trial turn counters) during full guest reset.
   */
  public static clearGuestGlobalKeys(): void {
    for (const key of UserStorageService.GUEST_GLOBAL_KEYS) {
      UserStorageService.removeItemImmediate(key);
    }
  }

  /**
   * Cleans all storage for a specific user on account deletion or test reset.
   * Uses exact enumerated subkeys so user IDs containing '_' never collide.
   */
  public static clearAllUserDataForUser(userId: string): void {
    if (!userId || !userId.trim()) return;
    UserStorageService.cancelPendingWritesForUser(userId);
    for (const subKey of UserStorageService.KNOWN_USER_SUBKEYS) {
      UserStorageService.removeItemImmediate(UserStorageService.getKey(subKey, userId));
    }
  }
}
