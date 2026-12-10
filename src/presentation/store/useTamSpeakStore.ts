import { create } from 'zustand';
import { DialogueTurn } from '../../domain/entities/PracticeSession';
import { PracticeSessionDTO, CustomTopicDTO, UserProfileDTO } from '../../application/dtos';
import { GeneratedVocabHints } from '../../infrastructure/ai/AIService';
import { UserStorageService } from '../../infrastructure/security/UserStorageService';
import { isSupabaseConfigured } from '../../infrastructure/database/supabase/supabaseClient';
import { GEMINI_CHAT_MODEL_PRIORITY } from '../../infrastructure/ai/GeminiModels';

const DEFAULT_GEMINI_MODEL = GEMINI_CHAT_MODEL_PRIORITY[0];

let penaltyToastTimer: ReturnType<typeof setTimeout> | null = null;

function revokeTurnAudioUrls(turns: DialogueTurn[]): void {
  if (typeof window === 'undefined' || typeof window.URL?.revokeObjectURL !== 'function') {
    return;
  }
  for (const turn of turns) {
    if (turn.audioUrl) {
      try {
        window.URL.revokeObjectURL(turn.audioUrl);
      } catch {
        // ignore
      }
    }
  }
}

export interface MockTestProgress {
  topicTitle: string;
  currentPart: 1 | 2 | 3;
  questionIndex: number;
  part1Questions: string[];
  part2CueCard: { title: string; cueBulletPoints: string[] } | null;
  part3Questions: string[];
}

export type NavigationView =
  | 'speaking_ai'
  | 'conversation'
  | 'pronunciation'
  | 'progress'
  | 'profile'
  | 'raw_data'
  | 'settings'
  | 'ielts'
  | 'scratchpad'
  | 'vocab_bank';

export type RightPanelTab = 'quick_start' | 'qna' | 'scoring' | 'vocab_hints';

export type OrbState = 'idle' | 'listening' | 'thinking' | 'speaking';

export type ActivePartType = 'part1' | 'part2' | 'part3' | 'full_test' | 'roleplay' | 'free_talk';

export interface EphemeralMistake {
  word: string;
  ipa: string;
  reason: string;
}

export interface EphemeralTurn {
  id: string;
  speaker: 'user' | 'ai';
  text: string;
  timestamp: string;
  rawSttInput?: string;
  inferredIntendedMeaning?: string;
  wasSttMisrecognized?: boolean;
  casualNativeTip?: string;
  mispronouncedWords?: EphemeralMistake[];
}

export interface CustomRoleplayTopic {
  id: string;
  title: string;
  description: string;
  aiRole: string;
  userRole: string;
  duration?: string;
  tags?: string[];
  targetKeywords?: string[];
  createdAt: string;
}

export interface PendingTargetConfig {
  part: ActivePartType;
  topicTitle: string;
  mode: string;
  initialGreeting: string;
}

export interface MistakeItem {
  id: string;
  word: string;
  ipa: string;
  contextSentence: string;
  errorReason: string;
  suggestedAlternative: string;
  topicTitle: string;
  mistakeCount: number;
  isMastered: boolean;
  createdAt: string;
}

export interface TamSpeakState {
  // User & Auth
  user: UserProfileDTO | null;
  authModalOpen: boolean;
  authReady: boolean;
  authRequired: boolean;
  authModalIsSignUp: boolean;
  setAuthModalOpen: (open: boolean) => void;
  openAuthModal: (mode?: 'signin' | 'signup', required?: boolean) => void;
  closeAuthModal: () => void;
  setAuthReady: (ready: boolean) => void;
  setAuthRequired: (required: boolean) => void;
  guestTrialTurns: number;
  setGuestTrialTurns: (count: number) => void;
  incrementGuestTrialTurns: () => number;
  setUser: (user: UserProfileDTO | null) => void;
  resetAll: () => void;
  loadUserDataForUser: (userId: string) => void;

  // Navigation & Layout
  currentView: NavigationView;
  setCurrentView: (view: NavigationView) => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebar: () => void;

  // Right Panel
  rightPanelTab: RightPanelTab;
  setRightPanelTab: (tab: RightPanelTab) => void;
  rightPanelExpanded: boolean;
  setRightPanelExpanded: (expanded: boolean) => void;
  rightPanelCollapsed: boolean;
  setRightPanelCollapsed: (collapsed: boolean) => void;
  rightPanelOpenMobile: boolean;
  setRightPanelOpenMobile: (open: boolean) => void;

  // Voice Stage & AI Orb
  orbState: OrbState;
  setOrbState: (state: OrbState) => void;
  audioLevel: number;
  setAudioLevel: (level: number) => void;
  liveSpeechTranscript: string;
  setLiveSpeechTranscript: (transcript: string) => void;
  activeAIProvider: string;
  setActiveAIProvider: (provider: string) => void;
  activeAIVoice: string;
  setActiveAIVoice: (voice: string) => void;
  isFallbackActive: boolean;
  setIsFallbackActive: (active: boolean) => void;

  // Interactive Transcript & Audio Controls
  lastAIMessage: string;
  setLastAIMessage: (message: string) => void;
  currentExaminerPrompt: string;
  setCurrentExaminerPrompt: (prompt: string) => void;
  isLastMessageHidden: boolean;
  toggleHideLastMessage: () => void;
  setIsLastMessageHidden: (hidden: boolean) => void;
  isAutoVadEnabled: boolean;
  setIsAutoVadEnabled: (enabled: boolean) => void;
  toggleAutoVad: () => void;

  // Active Practice & Dialogue (Single Source of Truth)
  activePart: ActivePartType;
  setActivePart: (part: ActivePartType) => void;
  activeTopicTitle: string;
  setActiveTopicTitle: (title: string) => void;
  activeSession: PracticeSessionDTO | null;
  setActiveSession: (session: PracticeSessionDTO | null) => void;
  activeTopic: CustomTopicDTO | null;
  setActiveTopic: (topic: CustomTopicDTO | null) => void;
  dialogueTurns: DialogueTurn[];
  messages: DialogueTurn[];
  addDialogueTurn: (turn: DialogueTurn) => void;
  updateDialogueTurn: (turnId: string, updates: Partial<DialogueTurn>) => void;
  clearDialogueTurns: () => void;

  // Topic Switch & Synchronization
  pendingTargetConfig: PendingTargetConfig | null;
  setPendingTargetConfig: (config: PendingTargetConfig | null) => void;
  requestTopicSwitch: (config: PendingTargetConfig) => void;
  confirmTopicSwitch: () => void;

  // Interactive Reveal & Penalty System
  hasShownRevealWarningInSession: boolean;
  setHasShownRevealWarningInSession: (shown: boolean) => void;
  revealedTurnIds: string[];
  revealTurn: (turnId: string) => void;
  revealWarningModalOpen: boolean;
  pendingRevealTurnId: string | null;
  openRevealWarningModal: (turnId: string) => void;
  closeRevealWarningModal: () => void;
  penaltyToastMessage: string | null;
  showPenaltyToast: (message: string) => void;

  // Topic Switch Warning
  topicChangeWarningModalOpen: boolean;
  pendingTopicSwitch: (() => void) | null;
  openTopicChangeWarningModal: (onConfirm: () => void) => void;
  closeTopicChangeWarningModal: () => void;

  // Pronunciation Lab Flashcards
  pronunciationMistakes: MistakeItem[];
  addPronunciationMistake: (mistake: Omit<MistakeItem, 'id' | 'mistakeCount' | 'isMastered' | 'createdAt'>) => void;
  markMistakeMastered: (word: string) => void;

  // Speaking AI: Ephemeral In-Memory Chat (RAM-only, volatile)
  ephemeralMessages: EphemeralTurn[];
  addEphemeralMessage: (turn: EphemeralTurn) => void;
  updateEphemeralMessage: (id: string, patch: Partial<EphemeralTurn>) => void;
  removeEphemeralMessage: (id: string) => void;
  clearEphemeralMessages: () => void;

  // Practice Configuration
  practiceMode: 'mock_test' | 'coaching' | 'free_roleplay';
  setPracticeMode: (mode: 'mock_test' | 'coaching' | 'free_roleplay') => void;
  targetLevel: 'a2' | 'b1' | 'b2' | 'c1' | 'c2';
  setTargetLevel: (level: 'a2' | 'b1' | 'b2' | 'c1' | 'c2') => void;
  feedbackLanguage: 'en_vn' | 'en_en';
  setFeedbackLanguage: (lang: 'en_vn' | 'en_en') => void;

  // Custom Roleplay Topics
  customRoleplayTopics: CustomRoleplayTopic[];
  addCustomRoleplayTopic: (topic: CustomRoleplayTopic) => void;
  removeCustomRoleplayTopic: (id: string) => void;

  // Onboarding
  hasCompletedOnboarding: boolean;
  setHasCompletedOnboarding: (completed: boolean) => void;

  // Dynamic AI Vocab Hints
  aiVocabHints: GeneratedVocabHints | null;
  setAiVocabHints: (hints: GeneratedVocabHints | null) => void;
  isLoadingVocabHints: boolean;
  setIsLoadingVocabHints: (loading: boolean) => void;

  // Full Mock Test Progress Tracker
  mockTestProgress: MockTestProgress | null;
  setMockTestProgress: (progress: MockTestProgress | null) => void;
}

export const useTamSpeakStore = create<TamSpeakState>((set, get) => ({
  // User & Auth
  user: null,
  authModalOpen: false,
  authReady: false,
  authRequired: false,
  authModalIsSignUp: false,
  setAuthModalOpen: (open) => set((state) => ({
    authModalOpen: state.authRequired ? true : open,
  })),
  openAuthModal: (mode = 'signin', required = false) =>
    set({ authModalOpen: true, authModalIsSignUp: mode === 'signup', authRequired: required }),
  closeAuthModal: () => set((state) => state.authRequired ? { authModalOpen: true } : { authModalOpen: false }),
  setAuthReady: (authReady) => set({ authReady }),
  setAuthRequired: (authRequired) => set({ authRequired }),
  guestTrialTurns: 0,
  setGuestTrialTurns: (guestTrialTurns) => set({ guestTrialTurns }),
  incrementGuestTrialTurns: () => {
    const nextCount = get().guestTrialTurns + 1;
    try {
      window.localStorage.setItem('tamspeak_guest_trial_turns', String(nextCount));
    } catch {
      // Keep the in-memory limit active when browser storage is unavailable.
    }
    set({ guestTrialTurns: nextCount });
    return nextCount;
  },
  setUser: (user) => set({ user }),

  resetAll: () => {
    revokeTurnAudioUrls(get().dialogueTurns);
    if (penaltyToastTimer) {
      clearTimeout(penaltyToastTimer);
      penaltyToastTimer = null;
    }
    const requireAuth = isSupabaseConfigured();
    set({
      user: null,
      authReady: true,
      authRequired: requireAuth,
      authModalOpen: requireAuth,
      authModalIsSignUp: false,
      activePart: 'part1',
      activeTopicTitle: 'Part 1: Introduction & Interview',
      activeSession: null,
      activeTopic: null,
      dialogueTurns: [],
      messages: [],
      ephemeralMessages: [],
      aiVocabHints: null,
      isLoadingVocabHints: false,
      mockTestProgress: null,
      pronunciationMistakes: [],
      customRoleplayTopics: [],
      hasCompletedOnboarding: false,
      hasShownRevealWarningInSession: false,
      revealWarningModalOpen: false,
      pendingRevealTurnId: null,
      topicChangeWarningModalOpen: false,
      pendingTargetConfig: null,
      pendingTopicSwitch: null,
      isLastMessageHidden: false,
      isAutoVadEnabled: false,
      isFallbackActive: false,
      orbState: 'idle',
      audioLevel: 0,
      liveSpeechTranscript: '',
      lastAIMessage: '',
      currentExaminerPrompt: '',
      revealedTurnIds: [],
      penaltyToastMessage: null,
      activeAIProvider: DEFAULT_GEMINI_MODEL,
      activeAIVoice: 'Aoede (US)',
      feedbackLanguage: 'en_vn',
      practiceMode: 'mock_test',
      targetLevel: 'b2',
    });
  },

  loadUserDataForUser: (userId: string) => {
    const topics = UserStorageService.getUserCustomTopics(userId);
    const completed = UserStorageService.getUserOnboardingCompleted(userId);
    const settings = UserStorageService.getUserSettings(userId);
    let savedTrialCount = 0;
    try {
      const parsed = Number(window.localStorage.getItem('tamspeak_guest_trial_turns') || 0);
      savedTrialCount = Number.isFinite(parsed) ? parsed : 0;
    } catch {
      savedTrialCount = 0;
    }
    set({
      guestTrialTurns: savedTrialCount,
      customRoleplayTopics: topics,
      hasCompletedOnboarding: completed,
      activeAIVoice: settings?.activeVoice || 'Aoede (US)',
      activeAIProvider: settings?.activeAIProvider || DEFAULT_GEMINI_MODEL,
      feedbackLanguage: settings?.feedbackLanguage || 'en_vn',
      practiceMode: (settings?.practiceMode as TamSpeakState['practiceMode']) || 'mock_test',
      targetLevel: (settings?.targetLevel as TamSpeakState['targetLevel']) || 'b2',
    });
  },

  // Navigation & Layout (Default: 'conversation')
  currentView: 'conversation',
  setCurrentView: (view) => set({ currentView: view, isAutoVadEnabled: false, liveSpeechTranscript: '' }),
  sidebarCollapsed: false,
  setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
  toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),

  // Right Panel
  rightPanelTab: 'quick_start',
  setRightPanelTab: (tab) => set({ rightPanelTab: tab }),
  rightPanelExpanded: false,
  setRightPanelExpanded: (expanded) => set({ rightPanelExpanded: expanded }),
  rightPanelCollapsed: false,
  setRightPanelCollapsed: (collapsed) => set({ rightPanelCollapsed: collapsed }),
  rightPanelOpenMobile: false,
  setRightPanelOpenMobile: (open) => set({ rightPanelOpenMobile: open }),

  // Voice Stage & AI Orb
  orbState: 'idle',
  setOrbState: (state) => set({ orbState: state }),
  audioLevel: 0,
  setAudioLevel: (audioLevel) => set({ audioLevel }),
  liveSpeechTranscript: '',
  setLiveSpeechTranscript: (liveSpeechTranscript) => set({ liveSpeechTranscript }),
  activeAIProvider: DEFAULT_GEMINI_MODEL,
  setActiveAIProvider: (activeAIProvider) => set({ activeAIProvider }),
  activeAIVoice: 'Aoede (US)',
  setActiveAIVoice: (activeAIVoice) => set({ activeAIVoice }),
  isFallbackActive: false,
  setIsFallbackActive: (isFallbackActive) => set({ isFallbackActive }),

  // Interactive Transcript
  lastAIMessage: '',
  setLastAIMessage: (message) => set({ lastAIMessage: message }),
  currentExaminerPrompt: '',
  setCurrentExaminerPrompt: (prompt) => set({ currentExaminerPrompt: prompt, lastAIMessage: prompt }),
  isLastMessageHidden: false,
  toggleHideLastMessage: () => set((state) => ({ isLastMessageHidden: !state.isLastMessageHidden })),
  setIsLastMessageHidden: (hidden) => set({ isLastMessageHidden: hidden }),
  isAutoVadEnabled: false,
  setIsAutoVadEnabled: (isAutoVadEnabled) => set({ isAutoVadEnabled }),
  toggleAutoVad: () => set((state) => ({ isAutoVadEnabled: !state.isAutoVadEnabled })),

  // Active Practice & Dialogue (Single Source of Truth)
  activePart: 'part1',
  setActivePart: (activePart) => set({ activePart }),
  activeTopicTitle: 'Part 1: Introduction & Interview',
  setActiveTopicTitle: (activeTopicTitle) => set({ activeTopicTitle }),
  activeSession: null,
  setActiveSession: (session) => set({ activeSession: session }),
  activeTopic: null,
  setActiveTopic: (topic) => set({ activeTopic: topic }),
  dialogueTurns: [],
  messages: [],
  addDialogueTurn: (turn) =>
    set((state) => ({
      dialogueTurns: [...state.dialogueTurns, turn],
      messages: [...state.messages, turn],
    })),
  updateDialogueTurn: (turnId, updates) =>
    set((state) => ({
      dialogueTurns: state.dialogueTurns.map((turn) =>
        turn.id === turnId ? { ...turn, ...updates } : turn
      ),
      messages: state.messages.map((turn) =>
        turn.id === turnId ? { ...turn, ...updates } : turn
      ),
    })),
  clearDialogueTurns: () => {
    // Revoke old audio URLs to prevent memory leak
    revokeTurnAudioUrls(get().dialogueTurns);
    set({ dialogueTurns: [], messages: [] });
  },

  // Topic Switch & Synchronization
  pendingTargetConfig: null,
  setPendingTargetConfig: (pendingTargetConfig) => set({ pendingTargetConfig }),
  requestTopicSwitch: (config: PendingTargetConfig) => {
    if (get().dialogueTurns.length > 0) {
      set({ pendingTargetConfig: config, pendingTopicSwitch: null, topicChangeWarningModalOpen: true });
    } else {
      set({ pendingTargetConfig: config, pendingTopicSwitch: null });
      get().confirmTopicSwitch();
    }
  },
  confirmTopicSwitch: () => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // noop
      }
    }

    const config = get().pendingTargetConfig;
    if (!config) {
      set({ topicChangeWarningModalOpen: false, pendingTopicSwitch: null });
      return;
    }

    const previousTopicTitle = get().activeTopicTitle || 'IELTS Speaking';
    const existingTurns = get().dialogueTurns;

    // Revoke old audio URLs to prevent memory leak
    revokeTurnAudioUrls(existingTurns);

    // Preserve errors into Pronunciation Lab
    existingTurns.forEach((turn) => {
      turn.mistakes?.forEach((m) => {
        get().addPronunciationMistake({
          word: m.word,
          ipa: m.ipa,
          contextSentence: turn.text,
          errorReason: m.reason || 'Phonetic friction',
          suggestedAlternative: m.suggestedAlternative || '',
          topicTitle: previousTopicTitle,
        });
      });
    });

    const initialGreeting = config.initialGreeting.trim();
    const initialTurns: DialogueTurn[] = initialGreeting
      ? [{ id: `turn-ai-init-${Date.now()}`, speaker: 'ai', text: initialGreeting, timestampSeconds: 0 }]
      : [];

    set({
      activePart: config.part,
      activeTopicTitle: config.topicTitle,
      practiceMode: (config.mode as TamSpeakState['practiceMode']) || get().practiceMode,
      currentExaminerPrompt: initialGreeting,
      lastAIMessage: initialGreeting,
      dialogueTurns: initialTurns,
      messages: initialTurns,
      activeSession: null,
      topicChangeWarningModalOpen: false,
      pendingTargetConfig: null,
      pendingTopicSwitch: null,
      orbState: initialGreeting ? 'speaking' : 'idle',
    });

    if (initialGreeting && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        const utterance = new SpeechSynthesisUtterance(initialGreeting);
        utterance.lang = 'en-US';
        utterance.rate = 0.95;
        utterance.onend = () => {
          if (get().orbState === 'speaking') {
            set({ orbState: 'idle' });
          }
        };
        utterance.onerror = () => {
          set({ orbState: 'idle' });
        };
        window.speechSynthesis.speak(utterance);
      } catch {
        set({ orbState: 'idle' });
      }
    } else if (initialGreeting) {
      set({ orbState: 'idle' });
    }
  },

  // Interactive Reveal & Penalty System
  hasShownRevealWarningInSession: false,
  setHasShownRevealWarningInSession: (shown) => set({ hasShownRevealWarningInSession: shown }),
  revealedTurnIds: [],
  revealTurn: (turnId: string) =>
    set((state) => {
      if (state.revealedTurnIds.includes(turnId)) {
        return state;
      }
      return {
        revealedTurnIds: [...state.revealedTurnIds, turnId],
        activeSession:
          state.activeSession && state.activeSession.overallScore !== null
            ? {
                ...state.activeSession,
                overallScore: Math.max(1.0, state.activeSession.overallScore - 0.5),
                fluencyScore:
                  state.activeSession.fluencyScore !== null
                    ? Math.max(1.0, state.activeSession.fluencyScore - 0.5)
                    : null,
              }
            : state.activeSession,
      };
    }),
  revealWarningModalOpen: false,
  pendingRevealTurnId: null,
  openRevealWarningModal: (turnId: string) =>
    set({ revealWarningModalOpen: true, pendingRevealTurnId: turnId }),
  closeRevealWarningModal: () =>
    set({ revealWarningModalOpen: false, pendingRevealTurnId: null }),
  penaltyToastMessage: null,
  showPenaltyToast: (message: string) => {
    if (penaltyToastTimer) {
      clearTimeout(penaltyToastTimer);
      penaltyToastTimer = null;
    }
    set({ penaltyToastMessage: message });
    penaltyToastTimer = setTimeout(() => {
      penaltyToastTimer = null;
      if (get().penaltyToastMessage === message) {
        set({ penaltyToastMessage: null });
      }
    }, 3500);
  },

  // Topic Switch Warning
  topicChangeWarningModalOpen: false,
  pendingTopicSwitch: null,
  openTopicChangeWarningModal: (onConfirm: () => void) =>
    set({ topicChangeWarningModalOpen: true, pendingTopicSwitch: onConfirm }),
  closeTopicChangeWarningModal: () =>
    set({ topicChangeWarningModalOpen: false, pendingTopicSwitch: null }),

  // Pronunciation Lab Flashcards
  pronunciationMistakes: [],
  addPronunciationMistake: (mistake) =>
    set((state) => {
      const normalizedWord = mistake.word.trim().toLowerCase();
      const existingIndex = state.pronunciationMistakes.findIndex(
        (m) => m.word.toLowerCase() === normalizedWord
      );

      if (existingIndex >= 0) {
        const updated = [...state.pronunciationMistakes];
        const prev = updated[existingIndex]!;
        updated[existingIndex] = {
          ...prev,
          mistakeCount: prev.mistakeCount + 1,
          isMastered: false,
          errorReason: mistake.errorReason || prev.errorReason,
          contextSentence: mistake.contextSentence || prev.contextSentence,
        };
        return { pronunciationMistakes: updated };
      }

      const newMistake: MistakeItem = {
        ...mistake,
        id: `mistake-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        mistakeCount: 1,
        isMastered: false,
        createdAt: new Date().toISOString(),
      };
      return { pronunciationMistakes: [newMistake, ...state.pronunciationMistakes] };
    }),

  markMistakeMastered: (word: string) =>
    set((state) => ({
      pronunciationMistakes: state.pronunciationMistakes.map((m) =>
        m.word.toLowerCase() === word.trim().toLowerCase() ? { ...m, isMastered: true } : m
      ),
    })),

  // Speaking AI: Ephemeral In-Memory Chat (RAM-only, volatile)
  ephemeralMessages: [],
  addEphemeralMessage: (turn) =>
    set((state) => {
      const last = state.ephemeralMessages[state.ephemeralMessages.length - 1];
      if (
        last &&
        (last.id === turn.id ||
          (last.speaker === turn.speaker && last.text.trim() === turn.text.trim()))
      ) {
        return state;
      }
      return { ephemeralMessages: [...state.ephemeralMessages, turn] };
    }),
  updateEphemeralMessage: (id, patch) =>
    set((state) => ({
      ephemeralMessages: state.ephemeralMessages.map((turn) => turn.id === id ? { ...turn, ...patch } : turn),
    })),
  removeEphemeralMessage: (id) =>
    set((state) => ({
      ephemeralMessages: state.ephemeralMessages.filter((turn) => turn.id !== id),
    })),
  clearEphemeralMessages: () => set({ ephemeralMessages: [] }),

  // Practice Configuration
  practiceMode: 'mock_test',
  setPracticeMode: (practiceMode) => set({ practiceMode }),
  targetLevel: 'b2',
  setTargetLevel: (targetLevel) => set({ targetLevel }),
  feedbackLanguage: 'en_vn',
  setFeedbackLanguage: (feedbackLanguage) => set({ feedbackLanguage }),

  // Custom Roleplay Topics (Namespaced per User)
  customRoleplayTopics: [],
  addCustomRoleplayTopic: (topic) =>
    set((state) => {
      const updated = [topic, ...state.customRoleplayTopics.filter((t) => t.id !== topic.id)];
      UserStorageService.setUserCustomTopics(updated, state.user?.id);
      return { customRoleplayTopics: updated };
    }),
  removeCustomRoleplayTopic: (id) =>
    set((state) => {
      const updated = state.customRoleplayTopics.filter((t) => t.id !== id);
      UserStorageService.setUserCustomTopics(updated, state.user?.id);
      return { customRoleplayTopics: updated };
    }),

  // Onboarding (Namespaced per User)
  hasCompletedOnboarding: false,
  setHasCompletedOnboarding: (completed: boolean) => {
    const currentUserId = get().user?.id;
    UserStorageService.setUserOnboardingCompleted(completed, currentUserId);
    set((state) => ({
      hasCompletedOnboarding: completed,
      user: state.user ? { ...state.user, hasCompletedOnboarding: completed } : null,
    }));
  },

  // Dynamic AI Vocab Hints
  aiVocabHints: null,
  setAiVocabHints: (aiVocabHints) => set({ aiVocabHints }),
  isLoadingVocabHints: false,
  setIsLoadingVocabHints: (isLoadingVocabHints) => set({ isLoadingVocabHints }),

  // Full Mock Test Progress Tracker
  mockTestProgress: null,
  setMockTestProgress: (mockTestProgress) => set({ mockTestProgress }),
}));
