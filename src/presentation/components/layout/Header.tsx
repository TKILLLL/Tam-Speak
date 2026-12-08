import React, { useState, useRef, useEffect } from 'react';
import {
  Flame,
  User as UserIcon,
  Settings,
  LogOut,
  ChevronDown,
  Award,
  Menu,
} from 'lucide-react';
import { useTamSpeakStore } from '../../store';
import { supabase, isSupabaseConfigured } from '../../../infrastructure/database/supabase/supabaseClient';
import { AuthBoundaryGuard } from '../../../infrastructure/security/AuthBoundaryGuard';

export const Header: React.FC = React.memo(() => {
  const user = useTamSpeakStore((s) => s.user);
  const setAuthModalOpen = useTamSpeakStore((s) => s.setAuthModalOpen);
  const setCurrentView = useTamSpeakStore((s) => s.setCurrentView);
  const activeAIProvider = useTamSpeakStore((s) => s.activeAIProvider);
  const activeAIVoice = useTamSpeakStore((s) => s.activeAIVoice);
  const isFallbackActive = useTamSpeakStore((s) => s.isFallbackActive);
  const toggleSidebar = useTamSpeakStore((s) => s.toggleSidebar);

  const [dropdownOpen, setDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    };
    if (dropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [dropdownOpen]);

  const handleSignOut = async () => {
    const previousUserId = user?.id;
    setDropdownOpen(false);
    if (isSupabaseConfigured()) {
      try {
        await supabase.auth.signOut();
      } catch (err) {
        console.error('Sign out error:', err);
      }
    }
    // Only run manual reset if onAuthStateChange('SIGNED_OUT') has not already cleared user
    if (useTamSpeakStore.getState().user !== null) {
      AuthBoundaryGuard.resetAllStoresOnAuthChange(previousUserId);
    }
  };

  return (
    <header className="h-14 sm:h-16 shrink-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur-sm px-3 sm:px-6 flex items-center justify-between select-none">
      {/* Left: TamSpeak Branding & Mobile Drawer Toggle */}
      <div className="flex items-center gap-2 sm:gap-2.5">
        <button
          type="button"
          onClick={toggleSidebar}
          className="lg:hidden rounded-xl p-2 text-slate-600 hover:bg-slate-100 active-press transition-colors"
          aria-label="Open navigation"
        >
          <Menu className="h-5 w-5" />
        </button>
        <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-xl bg-gradient-to-tr from-teal-600 to-cyan-500 flex items-center justify-center text-white font-black text-base sm:text-lg shadow-sm shadow-teal-500/20">
          T
        </div>
        <div className="flex items-baseline gap-1.5 sm:gap-2">
          <span className="text-base sm:text-xl font-extrabold tracking-tight text-slate-900">
            TamSpeak
          </span>
          <span className="text-slate-300 font-light hidden md:inline">/</span>
          <span className="text-xs font-semibold text-teal-600 tracking-wide uppercase hidden md:inline">
            Speak Like a Native
          </span>
        </div>
      </div>

      {/* Center: Dynamic AI Status Badge (Desktop & Mobile optimized) */}
      <div className="flex items-center">
        <div
          title={`Active Model: ${activeAIProvider} | Voice: ${activeAIVoice}`}
          className={`flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3.5 py-1 sm:py-1.5 rounded-full text-[11px] sm:text-xs font-medium border shadow-xs transition-all ${
            isFallbackActive
              ? 'bg-amber-50 border-amber-200 text-amber-800'
              : 'bg-teal-50/80 border-teal-200/80 text-teal-800'
          }`}
        >
          <span className="relative flex h-2 w-2">
            <span
              className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${
                isFallbackActive ? 'bg-amber-400' : 'bg-teal-400'
              }`}
            />
            <span
              className={`relative inline-flex rounded-full h-2 w-2 ${
                isFallbackActive ? 'bg-amber-500' : 'bg-teal-600'
              }`}
            />
          </span>
          <span className="font-semibold truncate max-w-[110px] sm:max-w-none">
            {activeAIProvider.replace('gemini-', '')}
          </span>
          <span className="text-slate-400 hidden sm:inline">•</span>
          <span className="text-slate-600 font-normal hidden sm:inline truncate max-w-[120px]">
            Voice: {activeAIVoice}
          </span>
          {isFallbackActive && (
            <span className="text-[9px] sm:text-[10px] bg-amber-200/60 text-amber-900 px-1 sm:px-1.5 py-0.2 rounded font-bold">
              FALLBACK
            </span>
          )}
        </div>
      </div>

      {/* Right: User Profile & Streak / Auth */}
      <div className="flex items-center gap-1.5 sm:gap-3">
        {user ? (
          <div className="flex items-center gap-1.5 sm:gap-2.5 relative" ref={dropdownRef}>
            {/* Streak Badge */}
            <div
              title={`${user.streakDays} Day Practice Streak!`}
              className="flex items-center gap-1 px-2 sm:px-2.5 py-1 rounded-full bg-orange-50 border border-orange-200 text-orange-700 text-[11px] sm:text-xs font-bold"
            >
              <Flame className="w-3.5 h-3.5 fill-orange-500 text-orange-500" />
              <span>{user.streakDays}d<span className="hidden sm:inline"> Streak</span></span>
            </div>

            {/* User Avatar Button (Toggles Dropdown) */}
            <button
              type="button"
              onClick={() => setDropdownOpen(!dropdownOpen)}
              className="flex items-center gap-1.5 sm:gap-2 p-1 pl-1.5 sm:pl-2 pr-1.5 sm:pr-2.5 rounded-full hover:bg-slate-100 transition-colors border border-slate-200 cursor-pointer active-press"
            >
              <div className="w-6 h-6 sm:w-7 sm:h-7 rounded-full bg-teal-700 text-white flex items-center justify-center font-bold text-xs">
                {user.displayName ? user.displayName.charAt(0).toUpperCase() : 'U'}
              </div>
              <span className="text-xs font-semibold text-slate-800 max-w-[90px] truncate hidden md:inline">
                {user.displayName}
              </span>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
            </button>

            {/* Profile Dropdown Menu */}
            {dropdownOpen && (
              <div className="absolute right-0 top-11 sm:top-12 w-64 bg-white rounded-2xl shadow-xl border border-slate-200 p-2 z-50 animate-in fade-in slide-in-from-top-2">
                {/* User Info Header */}
                <div className="p-3 border-b border-slate-100">
                  <div className="font-bold text-slate-900 text-sm truncate">
                    {user.displayName}
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono truncate">
                    {user.email}
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <span className="text-[10px] bg-teal-50 text-teal-700 font-bold px-2 py-0.5 rounded-full border border-teal-200 flex items-center gap-1">
                      <Award className="w-3 h-3" />
                      Target Band {user.targetBand}
                    </span>
                    <span className="text-[10px] bg-slate-100 text-slate-700 font-bold px-2 py-0.5 rounded-full uppercase">
                      Level {user.currentLevel}
                    </span>
                  </div>
                </div>

                {/* Actions */}
                <div className="py-1">
                  <button
                    onClick={() => {
                      setCurrentView('profile');
                      setDropdownOpen(false);
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <UserIcon className="w-4 h-4 text-slate-400" />
                    <span>Profile & Targets</span>
                  </button>
                  <button
                    onClick={() => {
                      setCurrentView('settings');
                      setDropdownOpen(false);
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <Settings className="w-4 h-4 text-slate-400" />
                    <span>AI & Voice Settings</span>
                  </button>
                  <button
                    onClick={() => {
                      setCurrentView('progress');
                      setDropdownOpen(false);
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <Award className="w-4 h-4 text-slate-400" />
                    <span>Progress & Roadmap</span>
                  </button>
                </div>

                <div className="border-t border-slate-100 pt-1">
                  <button
                    onClick={handleSignOut}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-semibold text-red-600 hover:bg-red-50 transition-colors cursor-pointer"
                  >
                    <LogOut className="w-4 h-4 text-red-500" />
                    <span>Log Out</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <button
            onClick={() => setAuthModalOpen(true)}
            className="flex items-center gap-1.5 px-3 sm:px-4 py-1.5 sm:py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-all shadow-xs hover:shadow cursor-pointer active-press"
          >
            <UserIcon className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Sign up / Log in</span>
            <span className="sm:hidden">Sign In</span>
          </button>
        )}
      </div>
    </header>
  );
});
