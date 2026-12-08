import React, { useEffect, useRef } from 'react';
import { MainLayout } from './presentation/components/layout/MainLayout';
import { supabase, isSupabaseConfigured } from './infrastructure/database/supabase/supabaseClient';
import { useTamSpeakStore } from './presentation/store';
import { container } from './di/DIContainer';
import { UserStorageService } from './infrastructure/security/UserStorageService';
import { AuthBoundaryGuard } from './infrastructure/security/AuthBoundaryGuard';
import { setPersonalApiKey } from './infrastructure/ai/AIService';

export const App: React.FC = () => {
  const setUser = useTamSpeakStore((s) => s.setUser);
  const loadUserDataForUser = useTamSpeakStore((s) => s.loadUserDataForUser);
  const setAuthReady = useTamSpeakStore((s) => s.setAuthReady);
  const openAuthModal = useTamSpeakStore((s) => s.openAuthModal);
  const setAuthRequired = useTamSpeakStore((s) => s.setAuthRequired);
  const closeAuthModal = useTamSpeakStore((s) => s.closeAuthModal);
  const setGuestTrialTurns = useTamSpeakStore((s) => s.setGuestTrialTurns);
  const previousUserIdRef = useRef<string | null>(null);

  // Startup: Purge legacy global un-isolated storage keys
  useEffect(() => {
    UserStorageService.runStorageMigrationCleanup();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let authEpoch = 0;

    const registerVisit = () => {
      try {
        const returning = window.localStorage.getItem('tamspeak_visited_before') === 'true';
        window.localStorage.setItem('tamspeak_visited_before', 'true');
        return returning;
      } catch {
        return false;
      }
    };

    const loadUserProfile = async (
      userId: string,
      email: string,
      metadata: Record<string, any>,
      epoch: number
    ) => {
      if (cancelled || epoch !== authEpoch) return;

      // 1. Hydrate user-scoped preferences and custom topics
      loadUserDataForUser(userId);

      // 2. Hydrate user-scoped personal Gemini API key if present in user vault
      const userPersonalKey = UserStorageService.getUserPersonalApiKey(userId);
      if (userPersonalKey && userPersonalKey.trim().length > 0) {
        container.aiGateway.setPersonalKey?.('gemini', userPersonalKey.trim(), userId);
        setPersonalApiKey(userPersonalKey.trim());
      } else {
        container.aiGateway.setPersonalKey?.('gemini', null, userId);
        setPersonalApiKey(null);
      }

      // 3. Hydrate user-scoped voice overrides
      container.speechTTSEngine.loadSavedVoiceOverrides(userId);

      // 4. Hydrate user-scoped practice sessions
      container.sessionRepository.loadFromLocalStorage?.(userId);

      const storedOnboardingCompleted = UserStorageService.getUserOnboardingCompleted(userId);

      try {
        const dbUser = await container.userRepository.findById(userId);
        if (cancelled || epoch !== authEpoch) return;

        if (dbUser) {
          const isCompleted =
            storedOnboardingCompleted ||
            dbUser.currentLevel !== 'unrated' ||
            dbUser.totalPracticeMinutes > 0;

          if (isCompleted && !storedOnboardingCompleted) {
            UserStorageService.setUserOnboardingCompleted(true, userId);
          }

          useTamSpeakStore.getState().setHasCompletedOnboarding(isCompleted);
          setUser({
            id: dbUser.id,
            email: dbUser.email.getValue(),
            displayName: dbUser.displayName,
            avatarUrl: dbUser.avatarUrl,
            targetBand: dbUser.targetBand.getValue(),
            currentLevel: dbUser.currentLevel || 'unrated',
            streakDays: dbUser.streakDays,
            lastPracticeDate: dbUser.lastPracticeDate,
            totalPracticeMinutes: dbUser.totalPracticeMinutes,
            role: dbUser.role === 'admin' ? 'admin' : 'user',
            hasCompletedOnboarding: isCompleted,
          });
          setAuthRequired(false);
          closeAuthModal();
          return;
        }
      } catch (err) {
        console.warn('Could not fetch user profile from Supabase DB, falling back to local cache:', err);
      }

      if (cancelled || epoch !== authEpoch) return;

      // Fallback when DB profile row is unavailable: preserve local onboarding & profile cache
      const cachedProfile = UserStorageService.getUserProfile(userId);
      const fallbackCompleted =
        storedOnboardingCompleted || Boolean(cachedProfile?.hasCompletedOnboarding);
      const cleanDisplayName =
        cachedProfile?.displayName ||
        metadata?.display_name ||
        metadata?.full_name ||
        email.split('@')[0] ||
        'Learner';

      useTamSpeakStore.getState().setHasCompletedOnboarding(fallbackCompleted);
      setUser({
        id: userId,
        email,
        displayName: cleanDisplayName,
        avatarUrl: cachedProfile?.avatarUrl ?? metadata?.avatar_url ?? null,
        targetBand: typeof cachedProfile?.targetBand === 'number' ? cachedProfile.targetBand : 7.5,
        currentLevel: cachedProfile?.currentLevel || 'unrated',
        streakDays: typeof cachedProfile?.streakDays === 'number' ? cachedProfile.streakDays : 0,
        lastPracticeDate: cachedProfile?.lastPracticeDate ?? null,
        totalPracticeMinutes:
          typeof cachedProfile?.totalPracticeMinutes === 'number'
            ? cachedProfile.totalPracticeMinutes
            : 0,
        role: cachedProfile?.role === 'admin' ? 'admin' : 'user',
        hasCompletedOnboarding: fallbackCompleted,
      });
      setAuthRequired(false);
      closeAuthModal();
    };

    try {
      const storedTrialTurns = Number(window.localStorage.getItem('tamspeak_guest_trial_turns') || 0);
      setGuestTrialTurns(Number.isFinite(storedTrialTurns) ? storedTrialTurns : 0);
    } catch {
      setGuestTrialTurns(0);
    }

    if (!isSupabaseConfigured()) {
      setAuthRequired(false);
      setAuthReady(true);
      return () => {
        cancelled = true;
      };
    }

    // Only track & gate returning visitors when Supabase authentication is configured
    const isReturningVisitor = registerVisit();

    const bootstrapEpoch = ++authEpoch;
    supabase.auth
      .getSession()
      .then(async ({ data: { session } }) => {
        if (cancelled || bootstrapEpoch !== authEpoch) return;
        if (session?.user) {
          previousUserIdRef.current = session.user.id;
          await loadUserProfile(
            session.user.id,
            session.user.email || '',
            session.user.user_metadata || {},
            bootstrapEpoch
          );
        } else if (isReturningVisitor) {
          setAuthRequired(true);
          openAuthModal('signin', true);
        } else {
          previousUserIdRef.current = null;
        }
        if (!cancelled && bootstrapEpoch === authEpoch) {
          setAuthReady(true);
        }
      })
      .catch(() => {
        if (cancelled || bootstrapEpoch !== authEpoch) return;
        if (isReturningVisitor) {
          setAuthRequired(true);
          openAuthModal('signin', true);
        }
        setAuthReady(true);
      });

    // Subscribe to subsequent auth state transitions (skip INITIAL_SESSION handled above)
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (cancelled || event === 'INITIAL_SESSION') return;

      if (event === 'SIGNED_OUT' || !session?.user) {
        if (event === 'SIGNED_OUT') {
          authEpoch += 1;
          AuthBoundaryGuard.resetAllStoresOnAuthChange(previousUserIdRef.current);
          setAuthRequired(true);
          openAuthModal('signin', true);
          setAuthReady(true);
          previousUserIdRef.current = null;
        }
        return;
      }

      if (event === 'TOKEN_REFRESHED' && previousUserIdRef.current === session.user.id) {
        return;
      }

      const nextEpoch = ++authEpoch;
      if (previousUserIdRef.current && previousUserIdRef.current !== session.user.id) {
        AuthBoundaryGuard.resetAllStoresOnAuthChange(previousUserIdRef.current);
      }
      previousUserIdRef.current = session.user.id;
      void loadUserProfile(
        session.user.id,
        session.user.email || '',
        session.user.user_metadata || {},
        nextEpoch
      ).finally(() => {
        if (!cancelled && nextEpoch === authEpoch) {
          setAuthReady(true);
        }
      });
    });

    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, [setUser, loadUserDataForUser, setAuthReady, openAuthModal, setAuthRequired, closeAuthModal, setGuestTrialTurns]);

  return <MainLayout />;
};

export default App;
