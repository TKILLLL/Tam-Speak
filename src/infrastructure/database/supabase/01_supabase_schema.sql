-- ==============================================================================
-- TAMSPEAK COMPLETE ALL-IN-ONE DATABASE SCHEMA & ZERO-TRUST RLS SETUP
-- Target: Supabase PostgreSQL 17 Database (Synced with live migrations)
-- Purpose: Creates/upgrades all tables, types, triggers, indexes, grants, and RLS policies
-- Safe & Idempotent: Can be run on fresh databases or existing installations.
-- ==============================================================================

-- 0. Enable UUID generation extension in extensions schema
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;

-- ==============================================================================
-- 1. ENUM TYPES (Idempotent creation)
-- ==============================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'practice_mode') THEN
    CREATE TYPE public.practice_mode AS ENUM (
      'ielts_part1',
      'ielts_part2',
      'ielts_part3',
      'ielts_full_mock',
      'daily_conversation',
      'custom_roleplay',
      'pronunciation_lab',
      'placement_test'
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'skill_level') THEN
    CREATE TYPE public.skill_level AS ENUM ('a2', 'b1', 'b2', 'c1', 'c2', 'unrated');
  ELSE
    BEGIN
      ALTER TYPE public.skill_level ADD VALUE IF NOT EXISTS 'unrated';
    EXCEPTION
      WHEN duplicate_object THEN NULL;
    END;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ai_provider') THEN
    CREATE TYPE public.ai_provider AS ENUM (
      'gemini_pro',
      'gemini_flash',
      'gemini_flash_lite',
      'groq',
      'openrouter'
    );
  END IF;
END $$;

-- ==============================================================================
-- 2. TRIGGER FUNCTIONS (Hardened empty search_path)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at = pg_catalog.now();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.protect_profile_role()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF TG_OP = 'INSERT' AND NEW.role IS DISTINCT FROM 'user' THEN
      RAISE EXCEPTION 'Cannot assign elevated role';
    ELSIF TG_OP = 'UPDATE' AND NEW.role IS DISTINCT FROM OLD.role THEN
      RAISE EXCEPTION 'Cannot modify role';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ==============================================================================
-- 3. CREATE / UPGRADE TABLES
-- ==============================================================================

-- 3.1 Profiles Table (Mirrors auth.users)
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT UNIQUE NOT NULL,
  display_name TEXT,
  avatar_url TEXT,
  target_band NUMERIC(2,1) DEFAULT 7.5 CHECK (target_band >= 0.0 AND target_band <= 9.0),
  current_level public.skill_level DEFAULT 'unrated',
  streak_days INTEGER DEFAULT 0 CHECK (streak_days >= 0),
  last_practice_date DATE,
  total_practice_minutes INTEGER DEFAULT 0 CHECK (total_practice_minutes >= 0),
  role TEXT DEFAULT 'user' NOT NULL CHECK (role IN ('user', 'admin')),
  has_completed_onboarding BOOLEAN DEFAULT FALSE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'user' NOT NULL CHECK (role IN ('user', 'admin')),
  ADD COLUMN IF NOT EXISTS has_completed_onboarding BOOLEAN DEFAULT FALSE NOT NULL;

ALTER TABLE public.profiles
  ALTER COLUMN current_level SET DEFAULT 'unrated'::public.skill_level;

-- 3.2 User Encrypted API Keys (Zero-Trust Cryptographic Vault Storage)
CREATE TABLE IF NOT EXISTS public.user_encrypted_keys (
  id UUID PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  provider public.ai_provider NOT NULL,
  key_alias TEXT NOT NULL,
  encrypted_ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  salt TEXT NOT NULL,
  is_active BOOLEAN DEFAULT TRUE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  CONSTRAINT uq_user_provider_alias UNIQUE (user_id, provider, key_alias)
);

-- 3.3 Custom & Curated Speaking Topics
CREATE TABLE IF NOT EXISTS public.custom_topics (
  id UUID PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  context_prompt TEXT NOT NULL,
  ai_role TEXT NOT NULL,
  user_role TEXT NOT NULL,
  target_keywords TEXT[] DEFAULT '{}' NOT NULL,
  target_level public.skill_level DEFAULT 'b2' NOT NULL,
  is_public BOOLEAN DEFAULT FALSE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

-- 3.4 Practice Sessions
CREATE TABLE IF NOT EXISTS public.practice_sessions (
  id UUID PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  topic_id UUID REFERENCES public.custom_topics(id) ON DELETE SET NULL,
  mode public.practice_mode NOT NULL,
  duration_seconds INTEGER NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  overall_score NUMERIC(3,1) CHECK (overall_score >= 0.0 AND overall_score <= 9.0),
  pronunciation_score NUMERIC(3,1) CHECK (pronunciation_score >= 0.0 AND pronunciation_score <= 9.0),
  fluency_score NUMERIC(3,1) CHECK (fluency_score >= 0.0 AND fluency_score <= 9.0),
  lexical_score NUMERIC(3,1) CHECK (lexical_score >= 0.0 AND lexical_score <= 9.0),
  grammar_score NUMERIC(3,1) CHECK (grammar_score >= 0.0 AND grammar_score <= 9.0),
  words_per_minute NUMERIC(5,1) DEFAULT 0.0 CHECK (words_per_minute >= 0.0),
  hesitation_count INTEGER DEFAULT 0 CHECK (hesitation_count >= 0),
  transcript_dialogue JSONB DEFAULT '[]'::jsonb NOT NULL,
  detailed_feedback JSONB DEFAULT '{}'::jsonb NOT NULL,
  ai_provider_used TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

-- Upgrade existing installations where ai_provider_used used the legacy enum type
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'practice_sessions'
      AND column_name = 'ai_provider_used'
      AND udt_name = 'ai_provider'
  ) THEN
    ALTER TABLE public.practice_sessions
      ALTER COLUMN ai_provider_used TYPE TEXT USING ai_provider_used::text;
  END IF;
END $$;

-- 3.5 Phoneme & Word Pronunciation Error Logs
CREATE TABLE IF NOT EXISTS public.pronunciation_logs (
  id UUID PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  session_id UUID NOT NULL REFERENCES public.practice_sessions(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  word TEXT NOT NULL,
  expected_ipa TEXT NOT NULL,
  spoken_ipa TEXT NOT NULL,
  accuracy_score NUMERIC(4,3) NOT NULL CHECK (accuracy_score >= 0.0 AND accuracy_score <= 1.0),
  error_type TEXT NOT NULL,
  audio_timestamp_start NUMERIC,
  audio_timestamp_end NUMERIC,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

-- 3.6 Vocabulary Bank & Spaced Repetition (SM-2)
CREATE TABLE IF NOT EXISTS public.vocabulary_bank (
  id UUID PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  word TEXT NOT NULL,
  ipa TEXT,
  definition_en TEXT NOT NULL,
  definition_vi TEXT,
  example_sentence TEXT,
  collocations TEXT[] DEFAULT '{}' NOT NULL,
  synonyms TEXT[] DEFAULT '{}' NOT NULL,
  mastery_level INTEGER DEFAULT 1 NOT NULL CHECK (mastery_level >= 1 AND mastery_level <= 5),
  next_review_date DATE DEFAULT CURRENT_DATE NOT NULL,
  last_reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  CONSTRAINT uq_user_vocab_word UNIQUE (user_id, word)
);

-- ==============================================================================
-- 4. INDEXES FOR FOREIGN KEYS & COMMON QUERY PATHS (Aligned with live DB)
-- ==============================================================================
CREATE INDEX IF NOT EXISTS idx_custom_topics_user
  ON public.custom_topics (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_custom_topics_public_level
  ON public.custom_topics (target_level, created_at DESC)
  WHERE is_public = TRUE;

CREATE INDEX IF NOT EXISTS idx_sessions_user_created
  ON public.practice_sessions (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_practice_sessions_topic_id
  ON public.practice_sessions (topic_id);

CREATE INDEX IF NOT EXISTS idx_pronunciation_session
  ON public.pronunciation_logs (session_id, created_at);

CREATE INDEX IF NOT EXISTS idx_pronunciation_user_word
  ON public.pronunciation_logs (user_id, word);

CREATE INDEX IF NOT EXISTS idx_vocab_user_review
  ON public.vocabulary_bank (user_id, next_review_date);

-- ==============================================================================
-- 5. ATTACH TRIGGERS (Non-destructive CREATE OR REPLACE TRIGGER)
-- ==============================================================================
CREATE OR REPLACE TRIGGER trigger_update_profiles_timestamp
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE OR REPLACE TRIGGER trigger_protect_profiles_role
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_profile_role();

CREATE OR REPLACE TRIGGER trigger_update_encrypted_keys_timestamp
  BEFORE UPDATE ON public.user_encrypted_keys
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE OR REPLACE TRIGGER trigger_update_custom_topics_timestamp
  BEFORE UPDATE ON public.custom_topics
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE OR REPLACE TRIGGER trigger_update_vocabulary_bank_timestamp
  BEFORE UPDATE ON public.vocabulary_bank
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ==============================================================================
-- 6. ENABLE ROW LEVEL SECURITY (RLS) & LEAST-PRIVILEGE GRANTS
-- ==============================================================================
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_encrypted_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.custom_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.practice_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pronunciation_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vocabulary_bank ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE public.user_encrypted_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE public.custom_topics FORCE ROW LEVEL SECURITY;
ALTER TABLE public.practice_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.pronunciation_logs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.vocabulary_bank FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public.profiles,
  public.user_encrypted_keys,
  public.custom_topics,
  public.practice_sessions,
  public.pronunciation_logs,
  public.vocabulary_bank
FROM anon;

REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.profiles,
  public.user_encrypted_keys,
  public.custom_topics,
  public.practice_sessions,
  public.pronunciation_logs,
  public.vocabulary_bank
FROM authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.profiles,
  public.user_encrypted_keys,
  public.custom_topics,
  public.practice_sessions,
  public.pronunciation_logs,
  public.vocabulary_bank
TO authenticated;

-- ==============================================================================
-- 7. CREATE OPTIMIZED ANTI-IDOR ROW LEVEL SECURITY POLICIES ((select auth.uid()))
-- ==============================================================================
DROP POLICY IF EXISTS "profiles_select_own" ON public.profiles;
DROP POLICY IF EXISTS "profiles_insert_own" ON public.profiles;
DROP POLICY IF EXISTS "profiles_update_own" ON public.profiles;
DROP POLICY IF EXISTS "profiles_delete_own" ON public.profiles;
CREATE POLICY "profiles_select_own" ON public.profiles FOR SELECT TO authenticated USING ((select auth.uid()) = id);
CREATE POLICY "profiles_insert_own" ON public.profiles FOR INSERT TO authenticated WITH CHECK ((select auth.uid()) = id AND role = 'user');
CREATE POLICY "profiles_update_own" ON public.profiles FOR UPDATE TO authenticated USING ((select auth.uid()) = id) WITH CHECK ((select auth.uid()) = id);
CREATE POLICY "profiles_delete_own" ON public.profiles FOR DELETE TO authenticated USING ((select auth.uid()) = id);

DROP POLICY IF EXISTS "practice_sessions_select_own" ON public.practice_sessions;
DROP POLICY IF EXISTS "practice_sessions_insert_own" ON public.practice_sessions;
DROP POLICY IF EXISTS "practice_sessions_update_own" ON public.practice_sessions;
DROP POLICY IF EXISTS "practice_sessions_delete_own" ON public.practice_sessions;
CREATE POLICY "practice_sessions_select_own" ON public.practice_sessions FOR SELECT TO authenticated USING ((select auth.uid()) = user_id);
CREATE POLICY "practice_sessions_insert_own" ON public.practice_sessions FOR INSERT TO authenticated WITH CHECK ((select auth.uid()) = user_id);
CREATE POLICY "practice_sessions_update_own" ON public.practice_sessions FOR UPDATE TO authenticated USING ((select auth.uid()) = user_id) WITH CHECK ((select auth.uid()) = user_id);
CREATE POLICY "practice_sessions_delete_own" ON public.practice_sessions FOR DELETE TO authenticated USING ((select auth.uid()) = user_id);

DROP POLICY IF EXISTS "custom_topics_select_own_or_public" ON public.custom_topics;
DROP POLICY IF EXISTS "custom_topics_insert_own" ON public.custom_topics;
DROP POLICY IF EXISTS "custom_topics_update_own" ON public.custom_topics;
DROP POLICY IF EXISTS "custom_topics_delete_own" ON public.custom_topics;
CREATE POLICY "custom_topics_select_own_or_public" ON public.custom_topics FOR SELECT TO authenticated USING ((select auth.uid()) = user_id OR is_public = TRUE);
CREATE POLICY "custom_topics_insert_own" ON public.custom_topics FOR INSERT TO authenticated WITH CHECK ((select auth.uid()) = user_id);
CREATE POLICY "custom_topics_update_own" ON public.custom_topics FOR UPDATE TO authenticated USING ((select auth.uid()) = user_id) WITH CHECK ((select auth.uid()) = user_id);
CREATE POLICY "custom_topics_delete_own" ON public.custom_topics FOR DELETE TO authenticated USING ((select auth.uid()) = user_id);

DROP POLICY IF EXISTS "vocabulary_bank_select_own" ON public.vocabulary_bank;
DROP POLICY IF EXISTS "vocabulary_bank_insert_own" ON public.vocabulary_bank;
DROP POLICY IF EXISTS "vocabulary_bank_update_own" ON public.vocabulary_bank;
DROP POLICY IF EXISTS "vocabulary_bank_delete_own" ON public.vocabulary_bank;
CREATE POLICY "vocabulary_bank_select_own" ON public.vocabulary_bank FOR SELECT TO authenticated USING ((select auth.uid()) = user_id);
CREATE POLICY "vocabulary_bank_insert_own" ON public.vocabulary_bank FOR INSERT TO authenticated WITH CHECK ((select auth.uid()) = user_id);
CREATE POLICY "vocabulary_bank_update_own" ON public.vocabulary_bank FOR UPDATE TO authenticated USING ((select auth.uid()) = user_id) WITH CHECK ((select auth.uid()) = user_id);
CREATE POLICY "vocabulary_bank_delete_own" ON public.vocabulary_bank FOR DELETE TO authenticated USING ((select auth.uid()) = user_id);

DROP POLICY IF EXISTS "pronunciation_logs_select_own" ON public.pronunciation_logs;
DROP POLICY IF EXISTS "pronunciation_logs_insert_own" ON public.pronunciation_logs;
DROP POLICY IF EXISTS "pronunciation_logs_update_own" ON public.pronunciation_logs;
DROP POLICY IF EXISTS "pronunciation_logs_delete_own" ON public.pronunciation_logs;
CREATE POLICY "pronunciation_logs_select_own" ON public.pronunciation_logs FOR SELECT TO authenticated USING ((select auth.uid()) = user_id);
CREATE POLICY "pronunciation_logs_insert_own" ON public.pronunciation_logs FOR INSERT TO authenticated WITH CHECK ((select auth.uid()) = user_id);
CREATE POLICY "pronunciation_logs_update_own" ON public.pronunciation_logs FOR UPDATE TO authenticated USING ((select auth.uid()) = user_id) WITH CHECK ((select auth.uid()) = user_id);
CREATE POLICY "pronunciation_logs_delete_own" ON public.pronunciation_logs FOR DELETE TO authenticated USING ((select auth.uid()) = user_id);

DROP POLICY IF EXISTS "user_encrypted_keys_select_own" ON public.user_encrypted_keys;
DROP POLICY IF EXISTS "user_encrypted_keys_insert_own" ON public.user_encrypted_keys;
DROP POLICY IF EXISTS "user_encrypted_keys_update_own" ON public.user_encrypted_keys;
DROP POLICY IF EXISTS "user_encrypted_keys_delete_own" ON public.user_encrypted_keys;
CREATE POLICY "user_encrypted_keys_select_own" ON public.user_encrypted_keys FOR SELECT TO authenticated USING ((select auth.uid()) = user_id);
CREATE POLICY "user_encrypted_keys_insert_own" ON public.user_encrypted_keys FOR INSERT TO authenticated WITH CHECK ((select auth.uid()) = user_id);
CREATE POLICY "user_encrypted_keys_update_own" ON public.user_encrypted_keys FOR UPDATE TO authenticated USING ((select auth.uid()) = user_id) WITH CHECK ((select auth.uid()) = user_id);
CREATE POLICY "user_encrypted_keys_delete_own" ON public.user_encrypted_keys FOR DELETE TO authenticated USING ((select auth.uid()) = user_id);

-- ==============================================================================
-- 8. CLEAN NEW USER INITIALIZATION TRIGGER (AUTH.USERS -> PUBLIC.PROFILES)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  clean_name TEXT;
BEGIN
  clean_name := COALESCE(
    NEW.raw_user_meta_data->>'display_name',
    NEW.raw_user_meta_data->>'full_name',
    pg_catalog.split_part(NEW.email, '@', 1),
    'Learner'
  );

  INSERT INTO public.profiles (
    id,
    email,
    display_name,
    avatar_url,
    target_band,
    current_level,
    streak_days,
    total_practice_minutes,
    role,
    has_completed_onboarding,
    created_at,
    updated_at
  )
  VALUES (
    NEW.id,
    NEW.email,
    clean_name,
    NEW.raw_user_meta_data->>'avatar_url',
    7.5,
    'unrated'::public.skill_level,
    0,
    0,
    'user',
    FALSE,
    pg_catalog.now(),
    pg_catalog.now()
  )
  ON CONFLICT (id) DO UPDATE SET
    email = EXCLUDED.email,
    display_name = COALESCE(public.profiles.display_name, EXCLUDED.display_name),
    avatar_url = COALESCE(public.profiles.avatar_url, EXCLUDED.avatar_url),
    updated_at = pg_catalog.now();

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.update_updated_at_column() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_updated_at_column() TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.protect_profile_role() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.protect_profile_role() TO authenticated, service_role;

CREATE OR REPLACE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

SELECT 'TamSpeak All-in-One Database Schema & Anti-IDOR RLS initialized successfully.' AS status;
