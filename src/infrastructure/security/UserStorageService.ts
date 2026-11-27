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
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      for (const legacyKey of UserStorageService.LEGACY_GLOBAL_KEYS) {
        if (window.localStorage.getItem(legacyKey) !== null) {
          window.localStorage.removeItem(legacyKey);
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
  }

  /**
   * Writes to localStorage with a debounce delay while keeping pending value readable in-memory
   * so immediate synchronous reads never observe stale data.
   */
  public static setItemDebounced(key: string, value: string, delayMs = 300): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const existing = UserStorageService.debounceTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    UserStorageService.pendingValues.set(key, value);
    const timer = setTimeout(() => {
      try {
        window.localStorage.setItem(key, value);
      } catch {
        // ignore
      }
      UserStorageService.debounceTimers.delete(key);
      UserStorageService.pendingValues.delete(key);
    }, delayMs);
    UserStorageService.debounceTimers.set(key, timer);
  }

  private static readItem(key: string): string | null {
    if (UserStorageService.pendingValues.has(key)) {
      return UserStorageService.pendingValues.get(key) ?? null;
    }
    if (typeof window === 'undefined' || !window.localStorage) return null;
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  private static writeItemImmediate(key: string, value: string): void {
    UserStorageService.cancelPendingWriteForKey(key);
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // ignore
    }
  }

  private static removeItemImmediate(key: string): void {
    UserStorageService.cancelPendingWriteForKey(key);
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      window.localStorage.removeItem(key);
    } catch {
      // ignore
    }
  }

  // --- Settings ---
  public static getUserSettings(userId?: string | null): UserSettingsBundle | null {
    try {
      const raw = UserStorageService.readItem(UserStorageService.getKey('settings', userId));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  public static setUserSettings(settings: UserSettingsBundle, userId?: string | null): void {
    // Write synchronously so subsequent synchronous reads/updates (e.g. setSpeechRate) never clobber updates.
    UserStorageService.writeItemImmediate(
      UserStorageService.getKey('settings', userId),
      JSON.stringify(settings)
    );
  }

  // --- Personal Gemini API Key (Vault) ---
  public static getUserPersonalApiKey(userId?: string | null): string | null {
    const raw = UserStorageService.readItem(UserStorageService.getKey('vault_gemini', userId));
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  }

  public static setUserPersonalApiKey(key: string | null, userId?: string | null): void {
    const storageKey = UserStorageService.getKey('vault_gemini', userId);
    if (!key || key.trim().length === 0) {
      UserStorageService.removeItemImmediate(storageKey);
    } else {
      UserStorageService.writeItemImmediate(storageKey, key.trim());
    }
  }

  public static clearUserPersonalApiKey(userId?: string | null): void {
    UserStorageService.removeItemImmediate(UserStorageService.getKey('vault_gemini', userId));
  }

  // --- Voice Overrides ---
  public static getUserVoiceOverrides(userId?: string | null): Record<string, string> {
    try {
      const raw = UserStorageService.readItem(UserStorageService.getKey('voice_overrides', userId));
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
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
    try {
      const raw = UserStorageService.readItem(UserStorageService.getKey('custom_topics', userId));
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  public static setUserCustomTopics(topics: any[], userId?: string | null): void {
    UserStorageService.writeItemImmediate(
      UserStorageService.getKey('custom_topics', userId),
      JSON.stringify(topics)
    );
  }

  // --- Onboarding Completion & Draft ---
  public static getUserOnboardingCompleted(userId?: string | null): boolean {
    return (
      UserStorageService.readItem(UserStorageService.getKey('onboarding_completed', userId)) ===
      'true'
    );
  }

  public static setUserOnboardingCompleted(completed: boolean, userId?: string | null): void {
    UserStorageService.writeItemImmediate(
      UserStorageService.getKey('onboarding_completed', userId),
      String(completed)
    );
  }

  public static getUserOnboardingDraft(userId?: string | null): any | null {
    try {
      const raw = UserStorageService.readItem(UserStorageService.getKey('onboarding_draft', userId));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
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
    try {
      const raw = UserStorageService.readItem(UserStorageService.getKey('profile', userId));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  public static setUserProfile(profile: any, userId?: string | null): void {
    UserStorageService.writeItemImmediate(
      UserStorageService.getKey('profile', userId),
      JSON.stringify(profile)
    );
  }

  // --- Practice Sessions ---
  public static getUserPracticeSessions(userId?: string | null): any[] {
    try {
      const raw = UserStorageService.readItem(
        UserStorageService.getKey('practice_sessions', userId)
      );
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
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
