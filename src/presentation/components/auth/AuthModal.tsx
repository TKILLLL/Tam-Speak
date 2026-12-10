import React, { useEffect, useState } from 'react';
import { X, Mail, Lock, Loader2 } from 'lucide-react';
import { useTamSpeakStore } from '../../store';
import { supabase, isSupabaseConfigured } from '../../../infrastructure/database/supabase/supabaseClient';
import { container } from '../../../di/DIContainer';
import { UserStorageService } from '../../../infrastructure/security/UserStorageService';

export const AuthModal: React.FC = () => {
  const authModalOpen = useTamSpeakStore((s) => s.authModalOpen);
  const authRequired = useTamSpeakStore((s) => s.authRequired);
  const authModalIsSignUp = useTamSpeakStore((s) => s.authModalIsSignUp);
  const closeAuthModal = useTamSpeakStore((s) => s.closeAuthModal);
  const setAuthRequired = useTamSpeakStore((s) => s.setAuthRequired);
  const setUser = useTamSpeakStore((s) => s.setUser);
  const [isSignUp, setIsSignUp] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    if (authModalOpen) {
      setIsSignUp(authModalIsSignUp);
      setErrorMsg(null);
      setSuccessMsg(null);
    }
  }, [authModalOpen, authModalIsSignUp]);

  if (!authModalOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isSupabaseConfigured()) {
      setErrorMsg('Supabase chưa được cấu hình. Vui lòng thiết lập VITE_SUPABASE_URL và VITE_SUPABASE_ANON_KEY trong file .env (local) hoặc Environment Variables (Vercel).');
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const normalizedEmail = email.trim();
      if (isSignUp) {
        const { data, error } = await supabase.auth.signUp({
          email: normalizedEmail,
          password,
          options: {
            data: {
              display_name: displayName.trim() || 'Learner',
            },
          },
        });

        if (error) throw error;
        if (data.user) {
          const userEmail = data.user.email || email.trim();
          // Supabase may create the Auth user but withhold a session until the
          // email confirmation link is used. Do not mark that user as signed in.
          if (!data.session) {
            setSuccessMsg(`Tài khoản đã được tạo. Hãy mở email ${userEmail} và xác nhận địa chỉ để đăng nhập.`);
            return;
          }
          const cleanDisplayName = displayName.trim() || userEmail.split('@')[0] || 'Learner';

          setUser({
            id: data.user.id,
            email: userEmail,
            displayName: cleanDisplayName,
            avatarUrl: null,
            targetBand: 7.5,
            currentLevel: 'unrated',
            streakDays: 0,
            lastPracticeDate: null,
            totalPracticeMinutes: 0,
            role: 'user',
            hasCompletedOnboarding: false,
          });
          setAuthRequired(false);
          closeAuthModal();
        }
      } else {
        const { data, error } = await supabase.auth.signInWithPassword({
          email: normalizedEmail,
          password,
        });

        if (error) throw error;
        if (data.user) {
          const userEmail = data.user.email || email;
          const storedCompleted = UserStorageService.getUserOnboardingCompleted(data.user.id);
          try {
            const dbUser = await container.userRepository.findById(data.user.id);
            if (dbUser) {
              const isCompleted =
                storedCompleted ||
                dbUser.currentLevel !== 'unrated' ||
                dbUser.totalPracticeMinutes > 0;
              if (isCompleted && !storedCompleted) {
                UserStorageService.setUserOnboardingCompleted(true, dbUser.id);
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
          } catch (profileErr) {
            console.warn('Could not load profile from DB:', profileErr);
          }

          const cachedProfile = UserStorageService.getUserProfile(data.user.id);
          const fallbackCompleted =
            storedCompleted || Boolean(cachedProfile?.hasCompletedOnboarding);
          const fallbackDisplayName =
            cachedProfile?.displayName ||
            data.user.user_metadata?.display_name ||
            userEmail.split('@')[0] ||
            'Learner';

          useTamSpeakStore.getState().setHasCompletedOnboarding(fallbackCompleted);
          setUser({
            id: data.user.id,
            email: userEmail,
            displayName: fallbackDisplayName,
            avatarUrl: cachedProfile?.avatarUrl ?? data.user.user_metadata?.avatar_url ?? null,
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
        }
      }
    } catch (err) {
      const message = (err as Error).message || 'Không thể hoàn tất đăng ký.';
      setErrorMsg(
        /already registered|user already exists/i.test(message)
          ? 'Email này đã có tài khoản. Hãy đăng nhập hoặc dùng chức năng quên mật khẩu.'
          : message
      );
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleOAuth = async () => {
    if (!isSupabaseConfigured()) {
      setErrorMsg('Supabase chưa được cấu hình. Vui lòng thiết lập VITE_SUPABASE_URL và VITE_SUPABASE_ANON_KEY trong file .env (local) hoặc Environment Variables (Vercel).');
      return;
    }
    setErrorMsg(null);
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: window.location.origin,
        },
      });
      if (error) {
        setErrorMsg(error.message);
      }
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-3.5 sm:p-4 animate-in fade-in overflow-y-auto"
    >
      <div className="relative w-full max-w-sm rounded-3xl border border-slate-200 bg-white p-5 sm:p-6 shadow-2xl max-h-[92vh] overflow-y-auto my-auto">
        {!authRequired && (
          <button
            onClick={closeAuthModal}
            className="absolute right-4 top-4 p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        )}

        {/* Modal Header */}
        <div className="text-center mb-6">
          <div className="mx-auto w-10 h-10 rounded-2xl bg-gradient-to-tr from-teal-600 to-cyan-500 flex items-center justify-center text-white font-extrabold text-lg shadow-sm shadow-teal-500/30 mb-2">
            T
          </div>
          <h2 className="text-lg font-bold text-slate-900">
            {authRequired && isSignUp ? 'Create an account to continue' : isSignUp ? 'Create your Account' : 'Welcome back to TamSpeak'}
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            {authRequired && isSignUp
              ? 'Your free practice is complete. Register to set up your learning path.'
              : isSignUp
              ? 'Start practicing English speaking like a native today'
              : 'Sign in to access your practice sessions and progress'}
          </p>
        </div>

        {errorMsg && (
          <div className="mb-4 p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs">
            {errorMsg}
          </div>
        )}
        {successMsg && (
          <div role="status" className="mb-4 p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs">
            {successMsg}
          </div>
        )}

        {/* Google OAuth Button */}
        <button
          onClick={handleGoogleOAuth}
          className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-all mb-4"
        >
          <svg className="w-4 h-4" viewBox="0 0 24 24">
            <path
              fill="#4285F4"
              d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
            />
            <path
              fill="#34A853"
              d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
            />
            <path
              fill="#FBBC05"
              d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
            />
            <path
              fill="#EA4335"
              d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
            />
          </svg>
          <span>Continue with Google</span>
        </button>

        <div className="flex items-center gap-3 mb-4">
          <div className="flex-1 border-t border-slate-200" />
          <span className="shrink-0 whitespace-nowrap text-[11px] text-slate-400 uppercase tracking-wider">
            or email
          </span>
          <div className="flex-1 border-t border-slate-200" />
        </div>

        {/* Email/Password Form */}
        <form onSubmit={handleSubmit} className="space-y-3">
          {isSignUp && (
            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Display Name
              </label>
              <input
                type="text"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Your name"
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-300 focus:outline-hidden focus:ring-2 focus:ring-teal-500 focus:border-transparent transition-all"
              />
            </div>
          )}

          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">
              Email Address
            </label>
            <div className="relative">
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="learner@tamspeak.com"
                className="w-full pl-9 pr-3 py-2 text-xs rounded-xl border border-slate-300 focus:outline-hidden focus:ring-2 focus:ring-teal-500 focus:border-transparent transition-all"
              />
              <Mail className="w-4 h-4 text-slate-400 absolute left-2.5 top-2.5" />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">
              Password
            </label>
            <div className="relative">
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full pl-9 pr-3 py-2 text-xs rounded-xl border border-slate-300 focus:outline-hidden focus:ring-2 focus:ring-teal-500 focus:border-transparent transition-all"
              />
              <Lock className="w-4 h-4 text-slate-400 absolute left-2.5 top-2.5" />
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full py-2.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold transition-all shadow-sm hover:shadow flex items-center justify-center gap-1.5 mt-2"
          >
            {loading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <span>{isSignUp ? 'Create Free Account' : 'Sign In'}</span>
            )}
          </button>
        </form>

        {/* Toggle Sign Up / Sign In */}
        <div className="mt-4 text-center">
          <button
            type="button"
            onClick={() => {
              setIsSignUp(!isSignUp);
              setErrorMsg(null);
              setSuccessMsg(null);
            }}
            className="text-xs text-teal-700 hover:text-teal-800 font-medium"
          >
            {isSignUp
              ? 'Already have an account? Sign in'
              : "Don't have an account? Sign up"}
          </button>
        </div>
      </div>
    </div>
  );
};
