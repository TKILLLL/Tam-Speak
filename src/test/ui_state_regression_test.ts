import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';

// Lightweight browser global shim so store/UI helpers can be exercised under tsx/Node
const memoryStorage = new Map<string, string>();
const revokedUrls: string[] = [];

(globalThis as any).window = {
  localStorage: {
    getItem: (key: string) => memoryStorage.get(key) ?? null,
    setItem: (key: string, val: string) => {
      memoryStorage.set(key, val);
    },
    removeItem: (key: string) => {
      memoryStorage.delete(key);
    },
    clear: () => {
      memoryStorage.clear();
    },
    key: (idx: number) => Array.from(memoryStorage.keys())[idx] ?? null,
    get length() {
      return memoryStorage.size;
    },
  },
  URL: {
    revokeObjectURL: (url: string) => {
      revokedUrls.push(url);
    },
  },
};

const { useTamSpeakStore } = await import('../presentation/store/useTamSpeakStore');
const { UserStorageService } = await import('../infrastructure/security/UserStorageService');
const { computeWeeklyPracticeMinutes } = await import('../presentation/components/views/ProgressDashboardView');
const { convertBandToCEFR, formatCEFRBadgeLabel } = await import('../presentation/components/right-panel/ScoringTab');
const {
  GEMINI_DIRECT_MODELS_URL,
  GEMINI_PROXY_MODELS_URL,
  pingGeminiModelsEndpoint,
  formatGeminiTestErrorMessage,
} = await import('../presentation/components/views/SettingsView');
const {
  shouldFallbackToAudioTranscription,
  resolveTranscriptWithAudioFallback,
} = await import('../presentation/components/voice-stage/voiceInputHelpers');
const {
  lookupWordWithCache,
  clearWordLookupCache,
} = await import('../presentation/components/common/WordLookupTooltip');

console.log('--- Running TamSpeak UI & State Regression Tests ---');

// 1. resetAll() revokes ObjectURLs, clears modal/UI state, and does not lock out when Supabase is unconfigured
{
  revokedUrls.length = 0;
  useTamSpeakStore.setState({
    activePart: 'part3',
    activeTopicTitle: 'Climate Change',
    isAutoVadEnabled: true,
    isLastMessageHidden: true,
    isFallbackActive: true,
    isLoadingVocabHints: true,
    hasShownRevealWarningInSession: true,
    revealWarningModalOpen: true,
    pendingRevealTurnId: 'turn-ai-1',
    topicChangeWarningModalOpen: true,
    pendingTopicSwitch: () => {},
    dialogueTurns: [
      {
        id: 'turn-user-1',
        speaker: 'user',
        text: 'Hello world',
        timestampSeconds: 2,
        audioUrl: 'blob:http://localhost:3000/test-audio-1',
      },
    ],
  });

  useTamSpeakStore.getState().resetAll();
  const state = useTamSpeakStore.getState();

  assert.equal(revokedUrls.length, 1, 'resetAll must revoke dialogueTurn audioUrl');
  assert.equal(revokedUrls[0], 'blob:http://localhost:3000/test-audio-1');
  assert.equal(state.dialogueTurns.length, 0);
  assert.equal(state.activePart, 'part1');
  assert.equal(state.activeTopicTitle, 'Part 1: Introduction & Interview');
  assert.equal(state.isAutoVadEnabled, false);
  assert.equal(state.isLastMessageHidden, false);
  assert.equal(state.isFallbackActive, false);
  assert.equal(state.isLoadingVocabHints, false);
  assert.equal(state.hasShownRevealWarningInSession, false);
  assert.equal(state.revealWarningModalOpen, false);
  assert.equal(state.pendingRevealTurnId, null);
  assert.equal(state.topicChangeWarningModalOpen, false);
  assert.equal(state.pendingTopicSwitch, null);
  assert.equal(state.authRequired, false, 'Unconfigured Supabase must not require auth on resetAll');
  assert.equal(state.authModalOpen, false, 'Unconfigured Supabase must not force open auth modal on resetAll');
}

// 2. revealTurn() prevents duplicate score penalties and does not fabricate scores when overallScore is null
{
  useTamSpeakStore.getState().resetAll();
  useTamSpeakStore.setState({
    activeSession: {
      id: 'sess-null',
      userId: 'guest-user',
      topicId: null,
      mode: 'daily_conversation',
      status: 'recording',
      durationSeconds: 0,
      overallScore: null,
      pronunciationScore: null,
      fluencyScore: null,
      lexicalScore: null,
      grammarScore: null,
      wordsPerMinute: 0,
      hesitationCount: 0,
      transcriptDialogue: [],
      detailedFeedback: null,
      aiProviderUsed: null,
      createdAt: new Date().toISOString(),
    },
  });

  useTamSpeakStore.getState().revealTurn('ai-1');
  assert.equal(useTamSpeakStore.getState().activeSession?.overallScore, null, 'Null overallScore must remain null');

  useTamSpeakStore.setState({
    revealedTurnIds: [],
    activeSession: {
      ...useTamSpeakStore.getState().activeSession!,
      overallScore: 7.0,
      fluencyScore: 6.5,
    },
  });

  useTamSpeakStore.getState().revealTurn('ai-2');
  useTamSpeakStore.getState().revealTurn('ai-2'); // duplicate call
  assert.deepEqual(useTamSpeakStore.getState().revealedTurnIds, ['ai-2']);
  assert.equal(useTamSpeakStore.getState().activeSession?.overallScore, 6.5, 'Duplicate reveal must deduct once');
  assert.equal(useTamSpeakStore.getState().activeSession?.fluencyScore, 6.0);
}

// 3. loadUserDataForUser() resets missing settings to defaults and tolerates storage errors
{
  useTamSpeakStore.getState().resetAll();
  useTamSpeakStore.setState({
    activeAIVoice: 'Charon (UK)',
    activeAIProvider: 'gemini-2.0-flash',
    feedbackLanguage: 'en_en',
    practiceMode: 'coaching',
    targetLevel: 'c1',
  });

  UserStorageService.setUserOnboardingCompleted(true, 'user-b');
  useTamSpeakStore.getState().loadUserDataForUser('user-b');

  const state = useTamSpeakStore.getState();
  assert.equal(state.hasCompletedOnboarding, true);
  assert.equal(state.activeAIVoice, 'Aoede (US)', 'Missing user voice should reset to default');
  assert.equal(state.activeAIProvider, 'gemini-3.5-flash-lite', 'Missing user provider should reset to default');
  assert.equal(state.feedbackLanguage, 'en_vn');
  assert.equal(state.practiceMode, 'mock_test');
  assert.equal(state.targetLevel, 'b2');

  const origGetItem = (globalThis as any).window.localStorage.getItem;
  (globalThis as any).window.localStorage.getItem = () => {
    throw new Error('SecurityError');
  };
  useTamSpeakStore.getState().loadUserDataForUser('user-c');
  assert.equal(useTamSpeakStore.getState().guestTrialTurns, 0, 'Throwing localStorage must not crash');
  (globalThis as any).window.localStorage.getItem = origGetItem;
}

// 4. confirmTopicSwitch() with empty greeting does not get stuck in speaking state and preserves previous topicTitle
{
  revokedUrls.length = 0;
  useTamSpeakStore.getState().resetAll();
  useTamSpeakStore.setState({
    activeTopicTitle: 'Previous Topic',
    dialogueTurns: [
      {
        id: 't-1',
        speaker: 'user',
        text: 'I went to the market',
        timestampSeconds: 3,
        audioUrl: 'blob:http://localhost:3000/old-turn',
        mistakes: [
          { word: 'market', ipa: '/ˈmɑːrkɪt/', reason: 'Dropped /t/', suggestedAlternative: 'market' },
        ],
      },
    ],
  });

  useTamSpeakStore.getState().requestTopicSwitch({
    part: 'part2',
    topicTitle: 'New Topic',
    mode: 'mock_test',
    initialGreeting: '',
  });
  useTamSpeakStore.getState().confirmTopicSwitch();

  const state = useTamSpeakStore.getState();
  assert.equal(state.orbState, 'idle', 'Empty initialGreeting must leave orbState idle');
  assert.equal(state.activeTopicTitle, 'New Topic');
  assert.equal(state.pronunciationMistakes.length, 1);
  assert.equal(state.pronunciationMistakes[0]?.topicTitle, 'Previous Topic');
  assert.equal(revokedUrls[0], 'blob:http://localhost:3000/old-turn');
}

// 5. Weekly practice minutes bucketing avoids Monday-to-Monday double-counting
{
  const now = new Date(2026, 10, 23, 14, 0, 0); // Mon Nov 23, 2026 14:00 local
  const lastMonday = new Date(2026, 10, 16, 16, 0, 0); // Mon Nov 16, 2026 16:00 (within 7*24h, previous week!)
  const todayMonday = new Date(2026, 10, 23, 10, 0, 0); // Mon Nov 23, 2026 10:00 (today)
  const yesterdaySunday = new Date(2026, 10, 22, 18, 0, 0); // Sun Nov 22, 2026 18:00

  const buckets = computeWeeklyPracticeMinutes(
    [
      { createdAt: lastMonday, durationSeconds: 600 },
      { createdAt: todayMonday, durationSeconds: 180 },
      { createdAt: yesterdaySunday, durationSeconds: 120 },
    ],
    now
  );

  assert.equal(buckets.length, 7);
  assert.equal(buckets[6]?.day, 'Mon');
  assert.equal(buckets[6]?.minutes, 3, 'Today Monday must only include today (3 mins), not last Monday');
  assert.equal(buckets[5]?.day, 'Sun');
  assert.equal(buckets[5]?.minutes, 2);
}

// 6. ScoringTab CEFR label alignment with convertBandToCEFR
{
  assert.equal(convertBandToCEFR(3.5), 'a2');
  assert.equal(formatCEFRBadgeLabel(3.5), 'A2 Elementary');
  assert.equal(convertBandToCEFR(5.0), 'b1');
  assert.equal(formatCEFRBadgeLabel(5.0), 'B1 Intermediate');
  assert.equal(convertBandToCEFR(5.5), 'b2');
  assert.equal(formatCEFRBadgeLabel(5.5), 'B2 Upper-Intermediate');
  assert.equal(convertBandToCEFR(8.0), 'c1');
  assert.equal(formatCEFRBadgeLabel(8.0), 'C1 Advanced');
  assert.equal(convertBandToCEFR(8.5), 'c2');
  assert.equal(formatCEFRBadgeLabel(8.5), 'C2 Mastery');
}

// 7. SettingsView Gemini API key ping uses direct-first endpoint, TypeError-only proxy fallback, and clear geo-block message
{
  const controller = new AbortController();

  // 7a. Direct fetch succeeds -> calls Google directly and never calls /api/gemini/models
  const directCalls: Array<{ url: string; init?: RequestInit }> = [];
  const okResp = new Response(JSON.stringify({ models: [] }), { status: 200 });
  const directFetch: typeof fetch = async (input, init) => {
    directCalls.push({ url: String(input), init });
    return okResp;
  };
  const res1 = await pingGeminiModelsEndpoint('AIzaTestKey123', controller.signal, directFetch);
  assert.equal(res1.status, 200);
  assert.equal(directCalls.length, 1);
  assert.equal(directCalls[0]?.url, GEMINI_DIRECT_MODELS_URL);
  assert.equal((directCalls[0]?.init?.headers as Record<string, string>)['X-goog-api-key'], 'AIzaTestKey123');
  assert.equal(directCalls[0]?.init?.signal, controller.signal);

  // 7b. Direct fetch returns HTTP 400 -> does NOT fall back to /api/gemini/models
  const http400Calls: string[] = [];
  const http400Fetch: typeof fetch = async (input) => {
    http400Calls.push(String(input));
    return new Response(
      JSON.stringify({ error: { message: 'User location is not supported for the API use.' } }),
      { status: 400 }
    );
  };
  const res400 = await pingGeminiModelsEndpoint('AIzaTestKey123', controller.signal, http400Fetch);
  assert.equal(res400.status, 400);
  assert.deepEqual(http400Calls, [GEMINI_DIRECT_MODELS_URL]);

  // 7c. Direct fetch throws network TypeError -> falls back to /api/gemini/models with same headers and signal
  const fallbackCalls: Array<{ url: string; init?: RequestInit }> = [];
  const fallbackFetch: typeof fetch = async (input, init) => {
    fallbackCalls.push({ url: String(input), init });
    if (String(input) === GEMINI_DIRECT_MODELS_URL) {
      throw new TypeError('Failed to fetch');
    }
    return new Response(JSON.stringify({ models: [] }), { status: 200 });
  };
  const resFallback = await pingGeminiModelsEndpoint('AIzaTestKey123', controller.signal, fallbackFetch);
  assert.equal(resFallback.status, 200);
  assert.equal(fallbackCalls.length, 2);
  assert.equal(fallbackCalls[0]?.url, GEMINI_DIRECT_MODELS_URL);
  assert.equal(fallbackCalls[1]?.url, GEMINI_PROXY_MODELS_URL);
  assert.equal((fallbackCalls[1]?.init?.headers as Record<string, string>)['X-goog-api-key'], 'AIzaTestKey123');
  assert.equal(fallbackCalls[1]?.init?.signal, controller.signal);

  // 7d. Direct fetch throws AbortError or non-TypeError -> rethrows without falling back to /api/gemini/models
  const abortCalls: string[] = [];
  const abortFetch: typeof fetch = async (input) => {
    abortCalls.push(String(input));
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  };
  await assert.rejects(
    () => pingGeminiModelsEndpoint('AIzaTestKey123', controller.signal, abortFetch),
    (err: any) => err?.name === 'AbortError'
  );
  assert.deepEqual(abortCalls, [GEMINI_DIRECT_MODELS_URL]);

  const nonTypeErrCalls: string[] = [];
  const nonTypeErrFetch: typeof fetch = async (input) => {
    nonTypeErrCalls.push(String(input));
    throw new Error('Unexpected non-TypeError failure');
  };
  await assert.rejects(
    () => pingGeminiModelsEndpoint('AIzaTestKey123', controller.signal, nonTypeErrFetch),
    (err: any) => err?.message === 'Unexpected non-TypeError failure'
  );
  assert.deepEqual(nonTypeErrCalls, [GEMINI_DIRECT_MODELS_URL]);

  // 7e. HTTP 400 location-unsupported formatting explains region/VPN and clarifies key is not invalid
  const geoMsg = formatGeminiTestErrorMessage(400, 'User location is not supported for the API use.');
  assert.match(geoMsg, /VPN|Khu vực mạng/i);
  assert.match(geoMsg, /KHÔNG phải do API Key sai/i);
  assert.equal(geoMsg.includes('Lỗi (400):'), false);

  // 7f. Other HTTP errors preserve Lỗi (status) formatting and redact sensitive keys
  const invalidKeyMsg = formatGeminiTestErrorMessage(401, 'Invalid key AIzaSySecretKeyValue123456789012345');
  assert.match(invalidKeyMsg, /^Lỗi \(401\): /);
  assert.equal(invalidKeyMsg.includes('AIzaSySecretKeyValue123456789012345'), false);
}

// 8. Audio transcription fallback triggers ONLY on empty STT with audible recording (Safari/iOS/Firefox fix)
{
  const audibleBlob = new Blob(['fake-opus-audio'], { type: 'audio/webm' });
  const emptyBlob = new Blob([], { type: 'audio/webm' });

  assert.equal(
    shouldFallbackToAudioTranscription('', { blob: audibleBlob, durationSeconds: 0.6 }, { peakLevel: 0.035 }),
    true
  );
  assert.equal(
    shouldFallbackToAudioTranscription('hello world', { blob: audibleBlob, durationSeconds: 1.2 }, { peakLevel: 0.1 }),
    false,
    'Non-empty browser STT must skip Gemini audio fallback'
  );
  assert.equal(
    shouldFallbackToAudioTranscription('', { blob: audibleBlob, durationSeconds: 0.59 }, { peakLevel: 0.1 }),
    false,
    'Recordings shorter than 0.6s must skip audio fallback'
  );
  assert.equal(
    shouldFallbackToAudioTranscription('', { blob: audibleBlob, durationSeconds: 1.5 }, { peakLevel: 0.034 }),
    false,
    'Quiet recordings below 0.035 peakLevel must skip audio fallback'
  );
  assert.equal(
    shouldFallbackToAudioTranscription('', { blob: emptyBlob, durationSeconds: 1.5 }, { peakLevel: 0.2 }),
    false,
    'Empty blobs must skip audio fallback'
  );

  const calls: Array<{ size: number; context?: string }> = [];
  const resolved = await resolveTranscriptWithAudioFallback({
    spokenTranscript: '',
    recResult: { blob: audibleBlob, durationSeconds: 1.1 },
    analyzerStats: { peakLevel: 0.08 },
    topicContext: 'Part 1: Hometown',
    transcribeAudio: async (blob, ctx) => {
      calls.push({ size: blob.size, context: ctx });
      return '  I live in Ho Chi Minh City.  ';
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.context, 'Part 1: Hometown');
  assert.equal(resolved, 'I live in Ho Chi Minh City.');

  // Rejection from transcribeAudio is handled gracefully without throwing
  const fallbackOnError = await resolveTranscriptWithAudioFallback({
    spokenTranscript: '',
    recResult: { blob: audibleBlob, durationSeconds: 1.1 },
    analyzerStats: { peakLevel: 0.08 },
    topicContext: 'Part 1: Hometown',
    transcribeAudio: async () => {
      throw new Error('Network unavailable');
    },
  });
  assert.equal(fallbackOnError, '');
}

// 9. WordLookupTooltip lookupWordWithCache caches repeated lookups and ignores empty input
{
  clearWordLookupCache();
  let lookupCalls = 0;
  let translateCalls = 0;
  const fakeGateway = {
    lookupWord: async (word: string) => {
      lookupCalls += 1;
      return {
        word,
        ipa: null,
        meanings: [{ partOfSpeech: 'noun', definition: 'test def', synonyms: [], antonyms: [] }],
      };
    },
    translateText: async (text: string) => {
      translateCalls += 1;
      return `vi:${text}`;
    },
  };

  const emptyResult = await lookupWordWithCache('!!!', fakeGateway);
  assert.equal(emptyResult.entry, null);
  assert.equal(emptyResult.translatedText, '');
  assert.equal(lookupCalls, 0);

  const first = await lookupWordWithCache('Resilience', fakeGateway);
  const second = await lookupWordWithCache('resilience!', fakeGateway);
  assert.equal(first.translatedText, 'vi:Resilience');
  assert.equal(second.translatedText, 'vi:Resilience');
  assert.equal(lookupCalls, 1, 'Cached word must not refetch dictionary API');
  assert.equal(translateCalls, 1, 'Cached word must not refetch translation API');
}

console.log('ALL UI & STATE REGRESSION TESTS PASSED!');
