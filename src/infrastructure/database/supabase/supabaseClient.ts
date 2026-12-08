import { createClient, SupabaseClient } from '@supabase/supabase-js';

const readEnv = (key: 'VITE_SUPABASE_URL' | 'VITE_SUPABASE_ANON_KEY'): string | undefined => {
  if (typeof process !== 'undefined' && process.env?.[key]) {
    return process.env[key];
  }
  if (typeof import.meta !== 'undefined' && import.meta.env?.[key]) {
    return import.meta.env[key];
  }
  return undefined;
};

const SUPABASE_URL = readEnv('VITE_SUPABASE_URL') || 'https://mock-tamspeak.supabase.co';
const SUPABASE_ANON_KEY = readEnv('VITE_SUPABASE_ANON_KEY') || 'mock-anon-key-tamspeak-2026';

export const supabase: SupabaseClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});

export const isSupabaseConfigured = (): boolean => {
  const url = readEnv('VITE_SUPABASE_URL') || SUPABASE_URL;
  const anonKey = readEnv('VITE_SUPABASE_ANON_KEY') || SUPABASE_ANON_KEY;
  return (
    url !== 'https://mock-tamspeak.supabase.co' &&
    !url.includes('mock-tamspeak') &&
    anonKey !== 'mock-anon-key-tamspeak-2026' &&
    anonKey.length > 20
  );
};

