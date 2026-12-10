import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Mic, Radio, Square, RotateCcw, Eye, EyeOff, Send } from 'lucide-react';
import { useTamSpeakStore } from '../../store';
import { useAudioAnalyzer } from '../../../infrastructure/audio/useAudioAnalyzer';
import { container } from '../../../di/DIContainer';
import { PracticeSession, DialogueTurn } from '../../../domain/entities/PracticeSession';
import { aiService } from '../../../infrastructure/ai/AIService';
import { SpeechNoiseFilter } from '../../../infrastructure/audio/SpeechNoiseFilter';
import { SharedAudioContext } from '../../../infrastructure/audio/SharedAudioContext';
import { resolveTranscriptWithAudioFallback } from './voiceInputHelpers';

export const HoldSpaceToTalk: React.FC = React.memo(() => {
  const setOrbState = useTamSpeakStore((s) => s.setOrbState);
  const isAutoVadEnabled = useTamSpeakStore((s) => s.isAutoVadEnabled);
  const toggleAutoVad = useTamSpeakStore((s) => s.toggleAutoVad);
  const activeTopic = useTamSpeakStore((s) => s.activeTopic);
  const setActiveTopic = useTamSpeakStore((s) => s.setActiveTopic);
  const activeTopicTitle = useTamSpeakStore((s) => s.activeTopicTitle);
  const setActivePart = useTamSpeakStore((s) => s.setActivePart);
  const activeSession = useTamSpeakStore((s) => s.activeSession);
  const setActiveSession = useTamSpeakStore((s) => s.setActiveSession);
  const lastAIMessage = useTamSpeakStore((s) => s.lastAIMessage);
  const setLastAIMessage = useTamSpeakStore((s) => s.setLastAIMessage);
  const currentExaminerPrompt = useTamSpeakStore((s) => s.currentExaminerPrompt);
  const setCurrentExaminerPrompt = useTamSpeakStore((s) => s.setCurrentExaminerPrompt);
  const toggleHideLastMessage = useTamSpeakStore((s) => s.toggleHideLastMessage);
  const isLastMessageHidden = useTamSpeakStore((s) => s.isLastMessageHidden);
  const user = useTamSpeakStore((s) => s.user);
  const setRightPanelTab = useTamSpeakStore((s) => s.setRightPanelTab);
  const addDialogueTurn = useTamSpeakStore((s) => s.addDialogueTurn);
  const updateDialogueTurn = useTamSpeakStore((s) => s.updateDialogueTurn);
  const addPronunciationMistake = useTamSpeakStore((s) => s.addPronunciationMistake);
  const setLiveSpeechTranscript = useTamSpeakStore((s) => s.setLiveSpeechTranscript);
  const setMockTestProgress = useTamSpeakStore((s) => s.setMockTestProgress);
  const incrementGuestTrialTurns = useTamSpeakStore((s) => s.incrementGuestTrialTurns);
  const openAuthModal = useTamSpeakStore((s) => s.openAuthModal);
  const orbState = useTamSpeakStore((s) => s.orbState);

  const [isHolding, setIsHolding] = useState(false);
  const [textInput, setTextInput] = useState('');
  const audioAnalyzer = useAudioAnalyzer();
  const transcriptBufferRef = useRef('');
  const isHoldingRef = useRef(false);
  const isMountedRef = useRef(true);
  const micStartTokenRef = useRef(0);
  const activeAbortControllerRef = useRef<AbortController | null>(null);
  const currentSessionIdRef = useRef<string>(
    typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `session-${Date.now()}`
  );
  const lastReplayTimeRef = useRef<number>(0);
  const vadSilenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleVadSilenceSubmit = useCallback(() => {
    if (vadSilenceTimerRef.current) {
      clearTimeout(vadSilenceTimerRef.current);
      vadSilenceTimerRef.current = null;
    }
    if (!useTamSpeakStore.getState().isAutoVadEnabled || !isHoldingRef.current) {
      return;
    }
    if (SpeechNoiseFilter.hasSubstantialSpeechForVad(transcriptBufferRef.current)) {
      vadSilenceTimerRef.current = setTimeout(() => {
        vadSilenceTimerRef.current = null;
        if (isHoldingRef.current && useTamSpeakStore.getState().orbState === 'listening') {
          void stopVoiceInputRef.current();
        }
      }, 2000);
    }
  }, []);

  const ensureSessionInitialized = useCallback(async (shouldContinue?: () => boolean): Promise<boolean> => {
    const storeState = useTamSpeakStore.getState();
    const currentTopic = storeState.activeTopic;
    const currentSession = storeState.activeSession;
    const currentUser = storeState.user;
    const currentUserId = currentUser?.id || 'guest-user';

    let resolvedTopicId: string | null = currentTopic?.id ?? null;
    if (!currentTopic) {
      const uiTopicId = `preset-auto-${Date.now()}`;
      setActiveTopic({
        id: uiTopicId,
        userId: currentUserId,
        title: 'AI-selected speaking topic',
        description: '',
        contextPrompt: '',
        aiRole: 'IELTS Speaking Examiner',
        userRole: 'Speaking Candidate',
        targetKeywords: [],
        targetLevel: 'b2',
        isPublic: false,
        createdAt: new Date().toISOString(),
      });
      resolvedTopicId = null;
    } else if (currentTopic.id.startsWith('preset-')) {
      resolvedTopicId = null;
    }

    if (!currentSession) {
      const newSessionId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `session-${Date.now()}`;
      const newSession = PracticeSession.create({
        id: newSessionId,
        userId: currentUserId,
        mode: 'daily_conversation',
        topicId: resolvedTopicId,
      });
      newSession.startRecording();
      try {
        await container.sessionRepository.save(newSession);
      } catch (err) {
        console.warn('Session save local fallback:', err);
      }
      if (shouldContinue && !shouldContinue()) {
        return false;
      }

      setActiveSession({
        id: newSessionId,
        userId: currentUserId,
        topicId: resolvedTopicId,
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
      });
    }

    return true;
  }, [setActiveSession, setActiveTopic]);

  const startVoiceInput = useCallback(async () => {
    if (isHoldingRef.current) return;
    if (!user && !activeSession) {
      setRightPanelTab('quick_start');
      return;
    }
    if (!user && useTamSpeakStore.getState().guestTrialTurns >= 4) {
      openAuthModal('signup', true);
      return;
    }
    isHoldingRef.current = true;
    const startToken = ++micStartTokenRef.current;

    await SharedAudioContext.unlock();
    if (!isHoldingRef.current || !isMountedRef.current || startToken !== micStartTokenRef.current) {
      return;
    }

    setIsHolding(true);
    setOrbState('listening');

    // 0. Echo Prevention: Immediately cancel speech synthesis and TTS engine
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // noop
      }
    }
    container.speechTTSEngine.stop();

    // 1-2. Auto-pick starter topic and initialize PracticeSession if needed
    const sessionReady = await ensureSessionInitialized(
      () => isHoldingRef.current && isMountedRef.current && startToken === micStartTokenRef.current
    );
    if (!sessionReady) {
      return;
    }

    try {
      // 3. Start Web Audio Analyzer (RMS + Hesitation Detector)
      const micStream = await audioAnalyzer.startAnalyzing();
      if (!isHoldingRef.current || !isMountedRef.current || startToken !== micStartTokenRef.current) {
        micStream.getTracks().forEach((track) => {
          try { track.stop(); } catch { /* noop */ }
        });
        audioAnalyzer.stopAnalyzing(0);
        return;
      }

      // 4. Start MediaRecorder
      await container.audioRecorderEngine.start(micStream);
      if (!isHoldingRef.current || !isMountedRef.current || startToken !== micStartTokenRef.current) {
        container.audioRecorderEngine.cancel();
        audioAnalyzer.stopAnalyzing(0);
        return;
      }

      // 5. Start Web Speech STT
      transcriptBufferRef.current = '';
      if (activeAbortControllerRef.current) {
        activeAbortControllerRef.current.abort();
        activeAbortControllerRef.current = null;
      }
      currentSessionIdRef.current = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `turn-${Date.now()}`;
      setLiveSpeechTranscript('');
      container.speechSTTEngine.start({
        onUpdate: (finalText, interimText) => {
          if (!isHoldingRef.current || !isMountedRef.current) return;
          const combined = `${finalText} ${interimText}`.trim();
          transcriptBufferRef.current = combined;
          setLiveSpeechTranscript(combined);
          scheduleVadSilenceSubmit();
        },
        onError: (err) => {
          console.warn('Speech recognition warning:', err);
        },
      });
    } catch (err: any) {
      console.error('Failed to access microphone or start STT:', err);
      audioAnalyzer.stopAnalyzing(0);
      setOrbState('idle');
      setIsHolding(false);
      isHoldingRef.current = false;
      if (activeAbortControllerRef.current) {
        activeAbortControllerRef.current.abort();
        activeAbortControllerRef.current = null;
      }
      currentSessionIdRef.current = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `turn-${Date.now()}`;
      setLiveSpeechTranscript('');
      if (err?.name === 'NotAllowedError' || err?.message?.toLowerCase().includes('permission')) {
        alert('Microphone permission was denied. Please allow microphone access in your browser settings to practice speaking.');
      }
    }
  }, [activeSession, audioAnalyzer, ensureSessionInitialized, openAuthModal, scheduleVadSilenceSubmit, setLiveSpeechTranscript, setOrbState, setRightPanelTab, user]);

  const submitTurnToExaminer = useCallback(async (
    spokenTranscript: string,
    meta?: {
      audioBlob?: Blob;
      recordingId?: string;
      audioUrl?: string;
      durationSeconds?: number;
      hesitationsCount?: number;
      hesitationMarkers?: Array<{ startSeconds: number; endSeconds: number; durationSeconds: number }>;
      wpm?: number;
    }
  ) => {
    const storeSnapshot = useTamSpeakStore.getState();
    const topicName = storeSnapshot.activeTopicTitle || storeSnapshot.activeTopic?.title || 'Daily Conversation';
    const promptToEvaluate = storeSnapshot.currentExaminerPrompt || storeSnapshot.lastAIMessage || 'Introduce yourself';
    const currentPart = storeSnapshot.activePart;
    const durationSeconds = meta?.durationSeconds ?? 0;
    const guestTrialTurn = !user ? incrementGuestTrialTurns() : null;

    // 4. Optimistic UI: Append User Dialogue Turn immediately (0ms latency feedback)
    const userTurnId = `turn-user-${Date.now()}`;
    const userTurn: DialogueTurn = {
      id: userTurnId,
      speaker: 'user',
      text: spokenTranscript,
      timestampSeconds: Math.round(durationSeconds),
      audioBlobId: meta?.recordingId,
      audioUrl: meta?.audioUrl,
      actualDurationSeconds: meta?.durationSeconds,
      hesitationsDetected: meta?.hesitationsCount ?? 0,
      hesitationMarkers: meta?.hesitationMarkers ?? [],
      wpm: meta?.wpm ?? 0,
      mistakes: [],
    };
    addDialogueTurn(userTurn);

    // 5. Plan next question dynamically using AI (zero static question bank data)
    let plannedNextQuestion = '';
    let shouldAutoTriggerScoring = false;

    const currentMock = storeSnapshot.mockTestProgress;
    if (currentMock) {
      if (currentMock.currentPart === 1) {
        const nextIdx = currentMock.questionIndex + 1;
        if (nextIdx < 3) {
          setMockTestProgress({ ...currentMock, questionIndex: nextIdx });
        } else {
          setActivePart('part2');
          setMockTestProgress({ ...currentMock, currentPart: 2, questionIndex: 0 });
          plannedNextQuestion = '';
        }
      } else if (currentMock.currentPart === 2) {
        setActivePart('part3');
        setMockTestProgress({ ...currentMock, currentPart: 3, questionIndex: 0 });
        plannedNextQuestion = '';
      } else if (currentMock.currentPart === 3) {
        const nextIdx = currentMock.questionIndex + 1;
        if (nextIdx < 3) {
          setMockTestProgress({ ...currentMock, questionIndex: nextIdx });
        } else {
          plannedNextQuestion = '';
          shouldAutoTriggerScoring = true;
          setMockTestProgress(null);
        }
      }
    }

    // 6. Network Race Condition Guard: Track current turn session ID & abort previous in-flight requests
    const turnSessionId = currentSessionIdRef.current;
    if (activeAbortControllerRef.current) {
      activeAbortControllerRef.current.abort();
    }
    const abortController = new AbortController();
    activeAbortControllerRef.current = abortController;

    // 7. Call real Gemini AI Examiner Turn Evaluation
    try {
      const turnResult = await aiService.generateExaminerTurn({
        topicTitle: topicName,
        currentQuestion: promptToEvaluate,
        userAnswer: spokenTranscript,
        audioBlob: meta?.audioBlob,
        nextPlannedQuestion: plannedNextQuestion || undefined,
        isFullMock: Boolean(currentMock),
        partName: currentPart,
        signal: abortController.signal,
      });

      // Async Race Condition Check: If aborted, switched topic, or unmounted while AI was formulating response, drop result safely
      if (abortController.signal.aborted || turnSessionId !== currentSessionIdRef.current || !isMountedRef.current) {
        return;
      }

      // Save any phonetic mistakes identified by AI into Pronunciation Lab
      const detectedMistakes: Array<{
        word: string;
        reason: string;
        ipa: string;
        suggestedAlternative: string;
      }> = [];

      if (Array.isArray(turnResult.mistakes) && turnResult.mistakes.length > 0) {
        turnResult.mistakes.forEach((m) => {
          if (!m || typeof m.word !== 'string' || !m.word.trim()) return;
          if (!detectedMistakes.some((d) => d.word.toLowerCase() === m.word.toLowerCase())) {
            detectedMistakes.push({
              word: m.word,
              ipa: m.ipa || '',
              reason: m.reason || '',
              suggestedAlternative: m.suggestedAlternative || '',
            });
            addPronunciationMistake({
              word: m.word,
              ipa: m.ipa || '',
              contextSentence: spokenTranscript,
              errorReason: m.reason || '',
              suggestedAlternative: m.suggestedAlternative || '',
              topicTitle: topicName,
            });
          }
        });
      }

      // Update the user turn with mistakes, inferredIntendedSentence, and suggestedUpgrade
      updateDialogueTurn(userTurnId, {
        mistakes: detectedMistakes,
        inferredIntendedSentence: turnResult.inferredIntendedSentence || undefined,
        suggestedUpgrade: turnResult.suggestedUpgrade || undefined,
      });

      // 8. Append AI Dialogue Turn to Session Store
      const replyText = [turnResult.feedbackTransition, turnResult.nextQuestion].filter(Boolean).join(' ').trim();
      if (!replyText) {
        throw new Error('Gemini returned no examiner response.');
      }
      const aiTurn: DialogueTurn = {
        id: `turn-ai-${Date.now()}`,
        speaker: 'ai',
        text: replyText,
        timestampSeconds: Math.round(durationSeconds) + 2,
      };
      addDialogueTurn(aiTurn);

      // 9. Update UI & Controls
      setLastAIMessage(replyText);
      setCurrentExaminerPrompt(turnResult.nextQuestion);
      setOrbState('speaking');

      if (shouldAutoTriggerScoring) {
        setRightPanelTab('scoring');
      } else {
        setRightPanelTab('qna');
      }

      // 10. Speak AI reply via TTS
      container.speechTTSEngine.speak(replyText, {
        onEnd: () => {
          if (isMountedRef.current) setOrbState('idle');
        },
        onError: () => {
          if (isMountedRef.current) setOrbState('idle');
        },
      });
      if (guestTrialTurn !== null && guestTrialTurn >= 4) {
        openAuthModal('signup', true);
      }
    } catch (err) {
      if (abortController.signal.aborted || turnSessionId !== currentSessionIdRef.current || !isMountedRef.current) {
        return;
      }
      console.error('AI examiner turn error:', err);
      setOrbState('idle');
      const errorMsg =
        (err as Error).message ||
        'Lỗi kết nối AI. Vui lòng kiểm tra API Key trong mục Settings.';
      setLastAIMessage(`[Lỗi kết nối AI] ${errorMsg}`);
      if (guestTrialTurn !== null && guestTrialTurn >= 4) {
        openAuthModal('signup', true);
      }
    }
  }, [
    addDialogueTurn,
    addPronunciationMistake,
    incrementGuestTrialTurns,
    openAuthModal,
    setActivePart,
    setCurrentExaminerPrompt,
    setLastAIMessage,
    setMockTestProgress,
    setOrbState,
    setRightPanelTab,
    updateDialogueTurn,
    user,
  ]);

  const stopVoiceInput = useCallback(async () => {
    if (!isHoldingRef.current) return;
    isHoldingRef.current = false;
    micStartTokenRef.current += 1;
    if (vadSilenceTimerRef.current) {
      clearTimeout(vadSilenceTimerRef.current);
      vadSilenceTimerRef.current = null;
    }
    setIsHolding(false);
    setOrbState('thinking');

    // 1. Stop Speech-to-Text
    let spokenTranscript = container.speechSTTEngine.stop() || transcriptBufferRef.current;
    setLiveSpeechTranscript('');

    // 2. Stop Audio Analyzer & calculate WPM
    const wordCount = spokenTranscript.split(/\s+/).filter(Boolean).length;
    // 3. Stop MediaRecorder and commit Blob to Dexie
    const userId = user?.id || 'guest-user';
    const sessionId = activeSession?.id || `session-${Date.now()}`;

    let recResult: { recordingId: string; blob: Blob; mimeType: string; durationSeconds: number } | null = null;
    try {
      recResult = await container.audioRecorderEngine.stop(userId, sessionId);
    } catch {
      // Safe fallback
    }

    const analyzerStats = audioAnalyzer.stopAnalyzing(wordCount);
    if (!isMountedRef.current) return;

    if (!recResult?.blob || recResult.blob.size === 0 || recResult.durationSeconds < 0.5 || analyzerStats.peakLevel < 0.02) {
      setLastAIMessage('Không nghe thấy giọng nói. Hãy giữ nút và nói rõ hơn vào micro.');
      setOrbState('idle');
      return;
    }

    const topicName = activeTopicTitle || activeTopic?.title || 'Daily Conversation';
    const promptToEvaluate = currentExaminerPrompt || lastAIMessage || 'Introduce yourself';
    const topicContext = `${topicName} — ${promptToEvaluate}`;

    spokenTranscript = await resolveTranscriptWithAudioFallback({
      spokenTranscript,
      recResult,
      analyzerStats,
      topicContext,
      transcribeAudio: container.aiGateway.transcribeAudio
        ? (blob, ctx) => container.aiGateway.transcribeAudio!(blob, ctx)
        : undefined,
    });
    if (!isMountedRef.current) return;

    const actualDurationSeconds = recResult.durationSeconds || Math.max(1, analyzerStats.durationSeconds);

    // Accidental Noise & Murmur Filter
    const validation = SpeechNoiseFilter.validateSpeech(spokenTranscript, actualDurationSeconds);
    if (!validation.isValid) {
      console.warn('Ignored accidental noise or unintelligible speech:', validation.reason, spokenTranscript);
      setOrbState('idle');
      return;
    }
    spokenTranscript = validation.cleanedText;
    const finalWordCount = spokenTranscript.split(/\s+/).filter(Boolean).length;
    const resolvedWpm = Math.round(
      analyzerStats.wpm > 0
        ? analyzerStats.wpm
        : actualDurationSeconds > 0
        ? (finalWordCount / actualDurationSeconds) * 60
        : 0
    );
    const audioUrl = URL.createObjectURL(recResult.blob);

    await submitTurnToExaminer(spokenTranscript, {
      audioBlob: recResult.blob,
      recordingId: recResult.recordingId,
      audioUrl,
      durationSeconds: actualDurationSeconds,
      hesitationsCount: analyzerStats.hesitations.length,
      hesitationMarkers: analyzerStats.hesitations,
      wpm: resolvedWpm,
    });
  }, [
    activeSession,
    activeTopic,
    activeTopicTitle,
    audioAnalyzer,
    currentExaminerPrompt,
    lastAIMessage,
    setLastAIMessage,
    setLiveSpeechTranscript,
    setOrbState,
    submitTurnToExaminer,
    user,
  ]);

  const handleTextSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = textInput.trim();
    if (!trimmed || orbState === 'thinking') return;
    if (!user && !activeSession) {
      setRightPanelTab('quick_start');
      return;
    }
    if (!user && useTamSpeakStore.getState().guestTrialTurns >= 4) {
      openAuthModal('signup', true);
      return;
    }

    if (isHoldingRef.current) {
      isHoldingRef.current = false;
      micStartTokenRef.current += 1;
      if (vadSilenceTimerRef.current) {
        clearTimeout(vadSilenceTimerRef.current);
        vadSilenceTimerRef.current = null;
      }
      setIsHolding(false);
      container.speechSTTEngine.stop();
      container.speechSTTEngine.abort();
      container.audioRecorderEngine.cancel();
      audioAnalyzer.stopAnalyzing(0);
      setLiveSpeechTranscript('');
    }

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // noop
      }
    }
    container.speechTTSEngine.stop();

    setTextInput('');
    setOrbState('thinking');

    const sessionReady = await ensureSessionInitialized(() => isMountedRef.current);
    if (!sessionReady || !isMountedRef.current) {
      return;
    }

    await submitTurnToExaminer(trimmed);
  }, [
    activeSession,
    audioAnalyzer,
    ensureSessionInitialized,
    openAuthModal,
    orbState,
    setLiveSpeechTranscript,
    setOrbState,
    setRightPanelTab,
    submitTurnToExaminer,
    textInput,
    user,
  ]);

  const audioAnalyzerRef = useRef(audioAnalyzer);
  audioAnalyzerRef.current = audioAnalyzer;

  const startVoiceInputRef = useRef(startVoiceInput);
  const stopVoiceInputRef = useRef(stopVoiceInput);

  useEffect(() => {
    startVoiceInputRef.current = startVoiceInput;
    stopVoiceInputRef.current = stopVoiceInput;
  });

  // Global Keyboard Shortcuts (Space, R, H) & Window Focus Guards
  useEffect(() => {
    const isTypingInInput = (target: HTMLElement | null): boolean => {
      if (!target) return false;
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
        return true;
      }
      if (target.closest('[role="dialog"]') || target.closest('.modal')) {
        return true;
      }
      return false;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (isTypingInInput(target)) {
        return;
      }

      const storeState = useTamSpeakStore.getState();
      if (
        storeState.topicChangeWarningModalOpen ||
        storeState.revealWarningModalOpen ||
        storeState.authModalOpen
      ) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        if (!e.repeat && !isHoldingRef.current) {
          startVoiceInputRef.current();
        }
      } else if (e.code === 'KeyR' && !e.repeat) {
        e.preventDefault();
        const now = Date.now();
        if (now - lastReplayTimeRef.current < 300) return;
        lastReplayTimeRef.current = now;
        const rBtn = document.querySelector('button[title*="Replay"]') as HTMLButtonElement | null;
        rBtn?.click();
      } else if (e.code === 'KeyH' && !e.repeat) {
        e.preventDefault();
        toggleHideLastMessage();
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (isTypingInInput(target)) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        if (isHoldingRef.current) {
          stopVoiceInputRef.current();
        }
      }
    };

    // Prevent stuck "Recording" state when Alt+Tabbing or clicking out of browser
    const handleBlur = () => {
      if (isHoldingRef.current) {
        stopVoiceInputRef.current();
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden && isHoldingRef.current) {
        stopVoiceInputRef.current();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [toggleHideLastMessage]);

  // Unmount Cleanup: strictly abort any ongoing recognition, recorders, TTS, silence timers and reset hot-mic ONCE on unmount
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      isHoldingRef.current = false;
      micStartTokenRef.current += 1;
      if (vadSilenceTimerRef.current) {
        clearTimeout(vadSilenceTimerRef.current);
        vadSilenceTimerRef.current = null;
      }
      container.speechTTSEngine.stop();
      container.speechSTTEngine.stop();
      container.speechSTTEngine.abort();
      container.audioRecorderEngine.cancel();
      audioAnalyzerRef.current.stopAnalyzing(0);
      if (activeAbortControllerRef.current) {
        activeAbortControllerRef.current.abort();
        activeAbortControllerRef.current = null;
      }
      currentSessionIdRef.current = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `turn-unmount-${Date.now()}`;
      useTamSpeakStore.getState().setOrbState('idle');
      useTamSpeakStore.getState().setLiveSpeechTranscript('');
    };
  }, []);

  useEffect(() => {
    if (!isAutoVadEnabled) {
      if (vadSilenceTimerRef.current) {
        clearTimeout(vadSilenceTimerRef.current);
        vadSilenceTimerRef.current = null;
      }
      return;
    }

    // ECHO LOCK: Strictly forbid mic activation if AI is speaking or thinking
    if (orbState === 'speaking' || orbState === 'thinking') {
      if (isHoldingRef.current) {
        stopVoiceInputRef.current();
      }
    }
  }, [isAutoVadEnabled, orbState]);

  // Replay AI audio prompt
  const handleReplayPrompt = () => {
    const textToSpeak = currentExaminerPrompt || lastAIMessage;
    if (textToSpeak) {
      container.speechTTSEngine.stop();
      setOrbState('speaking');
      container.speechTTSEngine.speak(textToSpeak, {
        onEnd: () => {
          if (isMountedRef.current) setOrbState('idle');
        },
        onError: () => {
          if (isMountedRef.current) setOrbState('idle');
        },
      });
    }
  };

  return (
    <div className="flex flex-col items-center gap-1.5 sm:gap-2 mt-0 select-none w-full max-w-xl mx-auto px-1 sm:px-2">
      {/* Primary Recording Control Row */}
      <div className="flex items-center gap-2 sm:gap-3 w-full justify-center">
        {/* Toggle 1-Click Recording Button (Tap once to talk, tap again to finish) */}
        <button
          type="button"
          onClick={isHolding ? stopVoiceInput : startVoiceInput}
          title={isHolding ? 'Bấm để hoàn thành và gửi câu trả lời' : 'Bấm 1 lần để mở ghi âm, bấm lần nữa để gửi'}
          className={`flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 sm:px-6 py-2.5 sm:py-3 rounded-2xl font-bold text-xs tracking-wide transition-all shadow-md active-press border cursor-pointer ${
            isHolding
              ? 'bg-red-500 hover:bg-red-600 text-white border-red-400 ring-4 ring-red-400/20 shadow-lg animate-pulse'
              : 'bg-teal-600 hover:bg-teal-700 text-white border-teal-500 hover:shadow-lg'
          }`}
        >
          {isHolding ? (
            <>
              <Square className="w-4 h-4 fill-white" />
              <span>Bấm gửi</span>
            </>
          ) : (
            <>
              <Mic className="w-4 h-4" />
              <span>Bấm nói</span>
            </>
          )}
        </button>

        {/* Push-To-Talk Button (Hold Space or Hold Touch) */}
        <button
          type="button"
          onPointerDown={(event) => {
            event.preventDefault();
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              // ignore
            }
            void startVoiceInput();
          }}
          onPointerUp={(event) => {
            event.preventDefault();
            try {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
            } catch {
              // ignore
            }
            void stopVoiceInput();
          }}
          onPointerCancel={() => {
            void stopVoiceInput();
          }}
          onContextMenu={(event) => event.preventDefault()}
          className={`touch-none select-none [-webkit-touch-callout:none] [-webkit-user-select:none] flex-1 sm:flex-none flex items-center justify-center gap-2 px-4 sm:px-8 py-2.5 sm:py-3 rounded-2xl font-bold text-xs tracking-wide transition-all shadow-md active-press border ${
            isHolding
              ? 'bg-gradient-to-r from-teal-500 to-cyan-500 text-white border-teal-400 ring-4 ring-teal-400/20 shadow-lg'
              : 'bg-gradient-to-b from-white to-slate-100 hover:to-slate-200 text-slate-800 border-slate-300 hover:shadow-lg'
          }`}
        >
          {isHolding ? (
            <>
              <span className="relative flex h-2.5 w-2.5">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-white opacity-75" />
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-white" />
              </span>
              <Mic className="w-4 h-4 animate-pulse" />
              <span>Thả để gửi</span>
            </>
          ) : (
            <>
              <Mic className="w-4 h-4 text-teal-600" />
              <span className="sm:hidden">Giữ để nói</span>
              <span className="hidden sm:inline">Giữ [Space] để nói</span>
            </>
          )}
        </button>

        {/* Auto VAD Toggle Pill */}
        <button
          type="button"
          onClick={toggleAutoVad}
          title="Auto Voice Activity Detection (Hands-Free Mode)"
          className={`flex items-center justify-center gap-1.5 px-3 py-2.5 sm:py-3 rounded-2xl border text-xs font-semibold transition-all active-press ${
            isAutoVadEnabled
              ? 'bg-teal-50 border-teal-300 text-teal-800 ring-2 ring-teal-400/20'
              : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-50'
          }`}
        >
          <Radio className={`w-4 h-4 ${isAutoVadEnabled ? 'text-teal-600 animate-pulse' : 'text-slate-400'}`} />
          <span className="hidden sm:inline">VAD</span>
        </button>
      </div>

      {/* Text Chat Input Fallback */}
      <form onSubmit={handleTextSubmit} className="flex items-center gap-1.5 sm:gap-2 w-full">
        <input
          type="text"
          value={textInput}
          onChange={(e) => setTextInput(e.target.value)}
          disabled={orbState === 'thinking'}
          placeholder="Hoặc nhập câu trả lời bằng văn bản..."
          aria-label="Nhập câu trả lời bằng văn bản"
          className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs text-slate-800 placeholder:text-slate-400 focus:outline-hidden focus:ring-2 focus:ring-teal-500/30 focus:border-teal-500 disabled:opacity-60"
        />
        <button
          type="submit"
          disabled={!textInput.trim() || orbState === 'thinking'}
          className="shrink-0 flex items-center gap-1.5 px-3 sm:px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 disabled:bg-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed text-white text-xs font-bold shadow-2xs transition-all active-press"
        >
          <Send className="w-3.5 h-3.5" />
          <span>Gửi</span>
        </button>
      </form>

      {/* Quick Action Helpers & Mobile Replay/Hide Bar */}
      <div className="flex items-center justify-center gap-3 text-[11px] text-slate-500 flex-wrap">
        <button
          type="button"
          onClick={handleReplayPrompt}
          className="flex items-center gap-1 px-2.5 py-1 rounded-xl bg-white hover:bg-slate-100 text-slate-700 font-semibold border border-slate-200 shadow-2xs active-press transition-colors"
          title="Nghe lại câu hỏi từ giám khảo"
        >
          <RotateCcw className="w-3.5 h-3.5 text-teal-600" />
          <span>Nghe lại</span>
          <kbd className="hidden sm:inline font-mono text-[9px] bg-slate-100 border border-slate-300 px-1 py-0.2 rounded text-slate-500">R</kbd>
        </button>

        <button
          type="button"
          onClick={toggleHideLastMessage}
          className="flex items-center gap-1 px-2.5 py-1 rounded-xl bg-white hover:bg-slate-100 text-slate-700 font-semibold border border-slate-200 shadow-2xs active-press transition-colors"
          title="Ẩn / Hiện văn bản câu hỏi"
        >
          {isLastMessageHidden ? <Eye className="w-3.5 h-3.5 text-teal-600" /> : <EyeOff className="w-3.5 h-3.5 text-slate-400" />}
          <span>{isLastMessageHidden ? 'Hiện transcript' : 'Ẩn transcript'}</span>
          <kbd className="hidden sm:inline font-mono text-[9px] bg-slate-100 border border-slate-300 px-1 py-0.2 rounded text-slate-500">H</kbd>
        </button>
      </div>
    </div>
  );
});
