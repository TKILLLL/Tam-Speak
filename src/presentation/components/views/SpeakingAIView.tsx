import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Mic,
  Radio,
  RotateCcw,
  Volume2,
  Sparkles,
  AlertCircle,
  CheckCircle,
  Lightbulb,
  Square,
  RefreshCw,
  Send,
} from 'lucide-react';
import { motion } from 'framer-motion';
import { useTamSpeakStore, EphemeralTurn, OrbState } from '../../store';
import { useAudioAnalyzer } from '../../../infrastructure/audio/useAudioAnalyzer';
import { SpeechNoiseFilter } from '../../../infrastructure/audio/SpeechNoiseFilter';
import { SharedAudioContext } from '../../../infrastructure/audio/SharedAudioContext';
import { LiveSpeechDetectionBar } from '../voice-stage/LiveSpeechDetectionBar';
import { container } from '../../../di/DIContainer';
import { aiService } from '../../../infrastructure/ai/AIService';
import { GeminiStreamingService, SentenceTTSQueue } from '../../../infrastructure/ai/GeminiStreamingService';
import { resolveTranscriptWithAudioFallback } from '../voice-stage/voiceInputHelpers';

const geminiStreamingService = new GeminiStreamingService();

const MiniGlowingOrb: React.FC<{ orbState: OrbState }> = React.memo(({
  orbState,
}) => {
  const coreRef = useRef<HTMLDivElement>(null);
  const haloRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (orbState !== 'listening') return;

    const unsubscribe = SharedAudioContext.subscribeLevel((level) => {
      const scale = 1 + level * 0.35;
      if (coreRef.current) {
        coreRef.current.style.transform = `scale3d(${scale}, ${scale}, 1)`;
      }
      if (haloRef.current) {
        haloRef.current.style.transform = `scale3d(${scale * 1.2}, ${scale * 1.2}, 1)`;
      }
    });

    return () => {
      unsubscribe();
      if (coreRef.current) coreRef.current.style.transform = '';
      if (haloRef.current) haloRef.current.style.transform = '';
    };
  }, [orbState]);

  return (
    <div className="relative flex items-center justify-center w-10 h-10 shrink-0">
      <div
        ref={haloRef}
        style={{ willChange: 'transform' }}
        className="absolute w-8 h-8 rounded-full bg-gradient-to-tr from-teal-500 via-cyan-400 to-sky-300 blur-xs pointer-events-none transition-transform duration-75"
      >
        <motion.div
          animate={
            orbState === 'idle'
              ? { scale: [1, 1.1, 1], opacity: [0.35, 0.55, 0.35] }
              : orbState === 'thinking'
              ? { rotate: 360, opacity: [0.5, 0.8, 0.5] }
              : { scale: [1, 1.18, 1], opacity: [0.65, 0.95, 0.65] }
          }
          transition={
            orbState === 'thinking'
              ? { repeat: Infinity, duration: 2.2, ease: 'linear' }
              : { repeat: Infinity, duration: 3, ease: 'easeInOut' }
          }
          className="w-full h-full rounded-full"
        />
      </div>
      <div
        ref={coreRef}
        style={{ willChange: 'transform' }}
        className="relative w-8 h-8 rounded-full bg-gradient-to-br from-teal-500 via-cyan-500 to-teal-700 shadow-xs border border-white/70 flex items-center justify-center transition-transform duration-75"
      >
        <Sparkles className="w-3.5 h-3.5 text-white" />
      </div>
    </div>
  );
});

export const SpeakingAIView: React.FC = React.memo(() => {
  const orbState = useTamSpeakStore((s) => s.orbState);
  const setOrbState = useTamSpeakStore((s) => s.setOrbState);
  const setLiveSpeechTranscript = useTamSpeakStore((s) => s.setLiveSpeechTranscript);
  const isAutoVadEnabled = useTamSpeakStore((s) => s.isAutoVadEnabled);
  const setIsAutoVadEnabled = useTamSpeakStore((s) => s.setIsAutoVadEnabled);
  const toggleAutoVad = useTamSpeakStore((s) => s.toggleAutoVad);
  const userId = useTamSpeakStore((s) => s.user?.id);
  const userDisplayName = useTamSpeakStore((s) => s.user?.displayName);
  const ephemeralMessages = useTamSpeakStore((s) => s.ephemeralMessages);
  const addEphemeralMessage = useTamSpeakStore((s) => s.addEphemeralMessage);
  const updateEphemeralMessage = useTamSpeakStore((s) => s.updateEphemeralMessage);
  const removeEphemeralMessage = useTamSpeakStore((s) => s.removeEphemeralMessage);
  const clearEphemeralMessages = useTamSpeakStore((s) => s.clearEphemeralMessages);
  const addPronunciationMistake = useTamSpeakStore((s) => s.addPronunciationMistake);
  const setCurrentView = useTamSpeakStore((s) => s.setCurrentView);
  const activeAIProvider = useTamSpeakStore((s) => s.activeAIProvider);

  const [isHolding, setIsHolding] = useState(false);
  const [textInput, setTextInput] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryingMessageId, setRetryingMessageId] = useState<string | null>(null);
  const audioAnalyzer = useAudioAnalyzer();
  const transcriptBufferRef = useRef('');
  const isHoldingRef = useRef(false);
  const chatBottomRef = useRef<HTMLDivElement>(null);
  const isMountedRef = useRef(false);
  const lastApiCallTimestampRef = useRef<number>(0);
  const activeAbortControllerRef = useRef<AbortController | null>(null);
  const retryAbortControllerRef = useRef<AbortController | null>(null);
  const micStartTokenRef = useRef<number>(0);
  const sessionIdRef = useRef<string>(
    typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `ai-session-${Date.now()}`
  );

  const audioAnalyzerRef = useRef(audioAnalyzer);
  audioAnalyzerRef.current = audioAnalyzer;

  const startVoiceInputRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const stopVoiceInputRef = useRef<() => Promise<void>>(() => Promise.resolve());

  // Auto-scroll chat stream to the latest message
  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [ephemeralMessages, orbState]);

  // Initial Greeting & Lifecycle Ephemeral Memory Cleanup (Run ONCE on mount and unmount)
  useEffect(() => {
    isMountedRef.current = true;

    // 1. 100% Dynamic Contextual AI Greeting via Gemini when entering view
    if (useTamSpeakStore.getState().ephemeralMessages.length === 0) {
      setOrbState('thinking');
      aiService
        .generateAlexGreeting(userDisplayName)
        .then((greeting) => {
          if (!isMountedRef.current) return;
          const initGreetingTurn: EphemeralTurn = {
            id: `ephem-ai-init-${Date.now()}`,
            speaker: 'ai',
            text: greeting,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          };
          addEphemeralMessage(initGreetingTurn);

          setOrbState('speaking');
          container.speechTTSEngine.speak(greeting, {
            onEnd: () => {
              if (isMountedRef.current) setOrbState('idle');
            },
            onError: () => {
              if (isMountedRef.current) setOrbState('idle');
            },
          });
        })
        .catch(() => {
          if (isMountedRef.current) setOrbState('idle');
        });
    }

    // 2. Unmount Cleanup: Stop TTS & STT, abort recordings & streams, export mistakes, wipe ephemeral memory
    return () => {
      isMountedRef.current = false;
      isHoldingRef.current = false;
      micStartTokenRef.current += 1;

      if (vadSilenceTimerRef.current) {
        clearTimeout(vadSilenceTimerRef.current);
        vadSilenceTimerRef.current = null;
      }

      if (activeAbortControllerRef.current) {
        activeAbortControllerRef.current.abort();
        activeAbortControllerRef.current = null;
      }
      if (retryAbortControllerRef.current) {
        retryAbortControllerRef.current.abort();
        retryAbortControllerRef.current = null;
      }
      sessionIdRef.current =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `ai-session-unmount-${Date.now()}`;

      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // noop
        }
      }
      container.speechTTSEngine.stop();
      container.speechSTTEngine.stop();
      container.speechSTTEngine.abort();
      container.audioRecorderEngine.cancel();
      audioAnalyzerRef.current.stopAnalyzing(0);
      setIsAutoVadEnabled(false);

      // Automatically push detected mistakes to Pronunciation & IPA Lab before clearing
      const currentMessages = useTamSpeakStore.getState().ephemeralMessages;
      currentMessages.forEach((turn) => {
        turn.mispronouncedWords?.forEach((m) => {
          addPronunciationMistake({
            word: m.word,
            ipa: m.ipa,
            contextSentence: turn.inferredIntendedMeaning || turn.text,
            errorReason: m.reason,
            suggestedAlternative: 'Practiced with Alex (Native Companion)',
            topicTitle: 'Speaking AI (Casual Chat)',
          });
        });
      });

      // Clear volatile in-memory messages & reset orb
      clearEphemeralMessages();
      setOrbState('idle');
      setLiveSpeechTranscript('');
    };
  }, []);

  // Auto VAD Hands-Free Flow with Echo Lock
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

  // Start Voice Input
  const startVoiceInput = useCallback(async () => {
    if (isHoldingRef.current) return;
    isHoldingRef.current = true;
    const startToken = ++micStartTokenRef.current;

    await SharedAudioContext.unlock();
    if (!isHoldingRef.current || !isMountedRef.current || startToken !== micStartTokenRef.current) {
      return;
    }

    setIsHolding(true);
    setOrbState('listening');

    // Echo Prevention: Cancel running TTS immediately to avoid microphone picking up speaker echo
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // noop
      }
    }
    container.speechTTSEngine.stop();

    try {
      const micStream = await audioAnalyzer.startAnalyzing();
      if (!isHoldingRef.current || !isMountedRef.current || startToken !== micStartTokenRef.current) {
        micStream.getTracks().forEach((track) => {
          try { track.stop(); } catch { /* noop */ }
        });
        audioAnalyzer.stopAnalyzing(0);
        return;
      }

      await container.audioRecorderEngine.start(micStream);
      if (!isHoldingRef.current || !isMountedRef.current || startToken !== micStartTokenRef.current) {
        container.audioRecorderEngine.cancel();
        audioAnalyzer.stopAnalyzing(0);
        return;
      }

      transcriptBufferRef.current = '';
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
      setLiveSpeechTranscript('');
    }
  }, [audioAnalyzer, scheduleVadSilenceSubmit, setLiveSpeechTranscript, setOrbState]);

  const sendUserUtteranceToAlex = useCallback(async (spokenTranscript: string) => {
    // 4. Optimistic UI: Display user utterance immediately (0ms latency feedback)
    const optimisticTurnId = `ephem-user-${Date.now()}`;
    const optimisticUserTurn: EphemeralTurn = {
      id: optimisticTurnId,
      speaker: 'user',
      text: spokenTranscript,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      rawSttInput: spokenTranscript,
    };
    addEphemeralMessage(optimisticUserTurn);

    // 5. Network Race Condition Guard: Track current turn session ID
    const turnSessionId = sessionIdRef.current;
    if (activeAbortControllerRef.current) {
      activeAbortControllerRef.current.abort();
    }
    const abortController = new AbortController();
    activeAbortControllerRef.current = abortController;

    // 6. Stale Closure Fix: Always read the latest full session history directly from store
    const latestMessages = useTamSpeakStore.getState().ephemeralMessages;
    const historyMessages = [...latestMessages];
    const latestMessage = historyMessages[historyMessages.length - 1];
    if (latestMessage?.speaker === 'user' && latestMessage.text === spokenTranscript) {
      historyMessages.pop();
    }
    const fullSessionHistory = historyMessages.map((m) => ({
      speaker: m.speaker,
      text: m.text,
    }));

    // One Gemini SSE request per turn; sentence chunks are displayed and spoken as they arrive.
    const aiTurn: EphemeralTurn = {
      id: `ephem-ai-${Date.now()}`,
      speaker: 'ai',
      text: '',
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };

    try {
      lastApiCallTimestampRef.current = Date.now();

      updateEphemeralMessage(optimisticTurnId, {
        text: spokenTranscript,
        rawSttInput: spokenTranscript,
        inferredIntendedMeaning: spokenTranscript,
        wasSttMisrecognized: false,
      });

      addEphemeralMessage(aiTurn);
      setOrbState('speaking');
      let streamedReply = '';
      let streamComplete = false;
      const ttsQueue = new SentenceTTSQueue((sentence, done) => {
        if (turnSessionId !== sessionIdRef.current || !isMountedRef.current || abortController.signal.aborted) {
          done();
          return;
        }
        container.speechTTSEngine.speak(sentence, {
          onEnd: done,
          onError: done,
        });
      }, () => {
        if (streamComplete && isMountedRef.current && turnSessionId === sessionIdRef.current) {
          setOrbState('idle');
        }
      });
      const reply = await geminiStreamingService.streamReply({
        apiKey: aiService.getActiveApiKey(),
        model: activeAIProvider || aiService.getCurrentModel(),
        history: [
          ...fullSessionHistory.slice(-6).map((turn) => ({ role: turn.speaker === 'ai' ? 'model' as const : 'user' as const, text: turn.text })),
          { role: 'user', text: spokenTranscript },
        ],
        signal: abortController.signal,
        onSentence: (sentence) => {
          if (turnSessionId !== sessionIdRef.current || !isMountedRef.current || abortController.signal.aborted) return;
          streamedReply = `${streamedReply}${streamedReply ? ' ' : ''}${sentence}`;
          updateEphemeralMessage(aiTurn.id, { text: streamedReply });
          ttsQueue.enqueue(sentence);
        },
      });
      if (turnSessionId !== sessionIdRef.current || !isMountedRef.current || abortController.signal.aborted) return;
      if (!streamedReply && reply) updateEphemeralMessage(aiTurn.id, { text: reply });
      streamComplete = true;
      if (!reply) throw new Error('Gemini returned an empty reply.');
      if (!container.speechTTSEngine.isCurrentlySpeaking()) setOrbState('idle');
    } catch (err) {
      if (turnSessionId !== sessionIdRef.current || !isMountedRef.current || abortController.signal.aborted || (err as Error)?.name === 'AbortError') {
        removeEphemeralMessage(aiTurn.id);
        return;
      }
      console.error('Speaking AI conversation error:', err);
      removeEphemeralMessage(aiTurn.id);
      container.speechTTSEngine.stop();
      setOrbState('idle');
      const errorMsg =
        (err as Error).message ||
        'Chưa cấu hình API Key hoặc kết nối AI thất bại. Vui lòng kiểm tra API Key Google Gemini trong mục "AI & Voice Settings".';
      setErrorMessage(errorMsg);
    }
  }, [
    activeAIProvider,
    addEphemeralMessage,
    removeEphemeralMessage,
    setOrbState,
    updateEphemeralMessage,
  ]);

  // Stop Voice Input & Send to AI Best Friend with Full History & Contextual Phonetic Auto-Correction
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

    // 2. Stop Audio Analyzer & MediaRecorder
    const wordCount = spokenTranscript.split(/\s+/).filter(Boolean).length;
    const currentUserId = userId || 'guest-user';
    let recResult: { recordingId: string; blob: Blob; mimeType: string; durationSeconds: number } | null = null;
    try {
      recResult = await container.audioRecorderEngine.stop(currentUserId, 'ephemeral-speaking-ai');
    } catch {
      // safe fallback
    }

    const analyzerStats = audioAnalyzer.stopAnalyzing(wordCount);
    if (!isMountedRef.current) return;

    if (!recResult?.blob || recResult.blob.size === 0 || recResult.durationSeconds < 0.5 || analyzerStats.peakLevel < 0.02) {
      setErrorMessage('Không nghe thấy giọng nói. Hãy giữ nút và nói rõ hơn vào micro.');
      setOrbState('idle');
      return;
    }

    const latestAiText = useTamSpeakStore
      .getState()
      .ephemeralMessages.filter((m) => m.speaker === 'ai')
      .slice(-1)[0]?.text;
    const topicContext = latestAiText
      ? `Speaking AI conversation with Alex. Latest prompt: ${latestAiText}`
      : 'Casual English conversation with Alex';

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

    const actualDurationSeconds = recResult.durationSeconds || 1;
    const speechValidation = SpeechNoiseFilter.validateSpeech(spokenTranscript, actualDurationSeconds);
    if (!speechValidation.isValid) {
      console.warn('Discarded accidental voice / noise input:', speechValidation.reason, spokenTranscript);
      setOrbState('idle');
      return;
    }
    spokenTranscript = speechValidation.cleanedText;

    await sendUserUtteranceToAlex(spokenTranscript);
  }, [
    audioAnalyzer,
    sendUserUtteranceToAlex,
    setLiveSpeechTranscript,
    setOrbState,
    userId,
  ]);

  const handleTextSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = textInput.trim();
    if (!trimmed || orbState === 'thinking') return;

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
    setErrorMessage(null);
    setOrbState('thinking');
    await sendUserUtteranceToAlex(trimmed);
  }, [
    audioAnalyzer,
    orbState,
    sendUserUtteranceToAlex,
    setLiveSpeechTranscript,
    setOrbState,
    textInput,
  ]);

  useEffect(() => {
    startVoiceInputRef.current = startVoiceInput;
    stopVoiceInputRef.current = stopVoiceInput;
  });

  // Global Keyboard listener for Space bar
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
      if (isTypingInInput(target)) return;

      const storeState = useTamSpeakStore.getState();
      if (
        storeState.authModalOpen ||
        storeState.topicChangeWarningModalOpen ||
        storeState.revealWarningModalOpen
      ) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        if (!e.repeat && !isHoldingRef.current) {
          startVoiceInputRef.current();
        }
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (isTypingInInput(target)) return;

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

  // Replay AI Audio
  const handleReplayAIMessage = (text: string) => {
    container.speechTTSEngine.stop();
    setOrbState('speaking');
    container.speechTTSEngine.speak(text, {
      onEnd: () => {
        if (isMountedRef.current) setOrbState('idle');
      },
      onError: () => {
        if (isMountedRef.current) setOrbState('idle');
      },
    });
  };

  const handleRetryUserMessage = useCallback(async (message: EphemeralTurn) => {
    if (retryingMessageId || !message.text.trim()) return;
    const currentMessages = useTamSpeakStore.getState().ephemeralMessages;
    const messageIndex = currentMessages.findIndex((item) => item.id === message.id);
    if (messageIndex < 0) return;

    if (retryAbortControllerRef.current) {
      retryAbortControllerRef.current.abort();
    }
    const abortController = new AbortController();
    retryAbortControllerRef.current = abortController;
    const turnSessionId = sessionIdRef.current;

    setRetryingMessageId(message.id);
    setErrorMessage(null);
    setOrbState('thinking');
    const history = currentMessages.slice(0, messageIndex).map((turn) => ({
      role: turn.speaker === 'ai' ? 'model' as const : 'user' as const,
      text: turn.text,
    }));
    const aiTurn: EphemeralTurn = {
      id: `ephem-ai-retry-${Date.now()}`,
      speaker: 'ai',
      text: '',
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };
    addEphemeralMessage(aiTurn);
    let streamedReply = '';

    try {
      const reply = await geminiStreamingService.streamReply({
        apiKey: aiService.getActiveApiKey(),
        model: activeAIProvider || aiService.getCurrentModel(),
        history: [...history.slice(-6), { role: 'user', text: message.text }],
        signal: abortController.signal,
        onSentence: (sentence) => {
          if (turnSessionId !== sessionIdRef.current || !isMountedRef.current || abortController.signal.aborted) return;
          streamedReply = `${streamedReply}${streamedReply ? ' ' : ''}${sentence}`;
          updateEphemeralMessage(aiTurn.id, { text: streamedReply });
        },
      });
      if (turnSessionId !== sessionIdRef.current || !isMountedRef.current || abortController.signal.aborted) {
        removeEphemeralMessage(aiTurn.id);
        return;
      }
      if (!streamedReply && reply) updateEphemeralMessage(aiTurn.id, { text: reply });
      if (!reply) throw new Error('Gemini returned an empty reply.');
      handleReplayAIMessage(reply);
    } catch (err) {
      removeEphemeralMessage(aiTurn.id);
      if (turnSessionId === sessionIdRef.current && isMountedRef.current && !abortController.signal.aborted && (err as Error)?.name !== 'AbortError') {
        setErrorMessage((err as Error).message || 'Không thể tải lại phản hồi AI.');
        setOrbState('idle');
      }
    } finally {
      if (retryAbortControllerRef.current === abortController) {
        retryAbortControllerRef.current = null;
      }
      if (isMountedRef.current) {
        setRetryingMessageId(null);
      }
    }
  }, [activeAIProvider, addEphemeralMessage, removeEphemeralMessage, retryingMessageId, setOrbState, updateEphemeralMessage]);

  // Reset / Clear Chat Stream
  const handleClearChat = () => {
    if (activeAbortControllerRef.current) {
      activeAbortControllerRef.current.abort();
      activeAbortControllerRef.current = null;
    }
    if (retryAbortControllerRef.current) {
      retryAbortControllerRef.current.abort();
      retryAbortControllerRef.current = null;
    }
    sessionIdRef.current = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `ai-session-${Date.now()}`;

    container.speechTTSEngine.stop();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }

    // Export any unmastered mistakes to Pronunciation Lab before wiping
    const currentMessages = useTamSpeakStore.getState().ephemeralMessages;
    currentMessages.forEach((turn) => {
      turn.mispronouncedWords?.forEach((m) => {
        addPronunciationMistake({
          word: m.word,
          ipa: m.ipa,
          contextSentence: turn.inferredIntendedMeaning || turn.text,
          errorReason: m.reason,
          suggestedAlternative: 'Practiced with Alex (Native Companion)',
          topicTitle: 'Speaking AI (Casual Chat)',
        });
      });
    });

    clearEphemeralMessages();
    setErrorMessage(null);

    // Start fresh with a friendly greeting
    const newGreetingTurn: EphemeralTurn = {
      id: `ephem-ai-init-${Date.now()}`,
      speaker: 'ai',
      text: "Fresh start! What is on your mind today?",
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };
    addEphemeralMessage(newGreetingTurn);

    setOrbState('speaking');
    container.speechTTSEngine.speak("Fresh start! What is on your mind today?", {
      onEnd: () => {
        if (isMountedRef.current) setOrbState('idle');
      },
      onError: () => {
        if (isMountedRef.current) setOrbState('idle');
      },
    });
  };

  return (
    <div className="flex flex-col h-full overflow-hidden bg-slate-50 select-none relative">
      {/* Top Header: Companion Status */}
      <header className="px-3 sm:px-6 py-2.5 sm:py-3 border-b border-slate-200 bg-white/95 backdrop-blur-xs flex items-center justify-between shrink-0 shadow-2xs z-10">
        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
          <div className="relative shrink-0">
            <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-gradient-to-tr from-teal-600 to-cyan-500 text-white flex items-center justify-center font-bold text-xs shadow-xs">
              <Sparkles className="w-4 h-4 text-white" />
            </div>
            <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 bg-emerald-500 rounded-full ring-2 ring-white" />
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-1.5 sm:gap-2">
              <h2 className="text-sm font-bold text-slate-900">Alex</h2>
              <span className="text-[10px] font-semibold text-teal-800 bg-teal-50 border border-teal-200 px-2 py-0.5 rounded-full shrink-0">
                Native Companion
              </span>
            </div>
            <p className="text-[11px] text-slate-500 truncate max-w-[220px] sm:max-w-none">
              Natural conversation • Real-time phonetic auto-correction • Ephemeral memory
            </p>
          </div>
        </div>

        <button
          onClick={handleClearChat}
          title="Clear Chat and Start Fresh"
          className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold shadow-2xs transition-all active:scale-95 shrink-0"
        >
          <RotateCcw className="w-3.5 h-3.5 text-slate-500" />
          <span className="hidden sm:inline">Clear Chat</span>
          <span className="sm:hidden">Reset</span>
        </button>
      </header>

      {/* Part 1: Upper Chat Area (Scrollable Message Thread) */}
      <section className="flex-1 overflow-y-auto px-3 sm:px-6 py-3 sm:py-4 space-y-3.5">
        <div className="max-w-3xl w-full mx-auto space-y-3.5">
          {errorMessage && (
            <div className="p-3.5 bg-red-50 border border-red-200 rounded-xl text-red-700 text-xs flex flex-wrap items-center justify-between shadow-2xs gap-2.5">
              <div className="flex items-start gap-2.5 min-w-0 flex-1">
                <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                <span className="font-medium break-words">{errorMessage}</span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => setCurrentView('settings')}
                  className="bg-red-600 hover:bg-red-700 text-white font-semibold px-2.5 py-1 rounded-lg transition-colors text-[11px]"
                >
                  Mở Cài Đặt
                </button>
                <button
                  onClick={() => setErrorMessage(null)}
                  className="text-red-500 hover:text-red-700 font-semibold px-2 py-1 rounded-md hover:bg-red-100 transition-colors"
                >
                  Đóng
                </button>
              </div>
            </div>
          )}

          {ephemeralMessages.map((msg) => (
            <div
              key={msg.id}
              className={`flex flex-col ${msg.speaker === 'user' ? 'items-end' : 'items-start'} animate-in fade-in slide-in-from-bottom-2`}
            >
              {/* Message Header (Speaker & Timestamp) */}
              <div className="flex items-center gap-2 mb-1 px-1">
                <span className="text-[11px] font-bold text-slate-600">
                  {msg.speaker === 'user' ? 'You' : 'Alex'}
                </span>
                <span className="text-[10px] text-slate-400">{msg.timestamp}</span>
              </div>

              {/* Message Bubble */}
              <div
                className={`max-w-[88%] sm:max-w-xl p-3 sm:p-3.5 rounded-2xl shadow-2xs text-xs leading-relaxed ${
                  msg.speaker === 'user'
                    ? 'relative bg-teal-600 text-white rounded-tr-xs pr-10'
                    : 'bg-white border border-slate-200/90 text-slate-800 rounded-tl-xs'
                }`}
              >
                {msg.speaker === 'user' && (
                  <button
                    onClick={() => void handleRetryUserMessage(msg)}
                    disabled={retryingMessageId !== null}
                    className="absolute top-2 right-2 p-1 rounded-md text-teal-100 hover:text-white hover:bg-teal-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    title="Tải lại phản hồi AI"
                    aria-label="Tải lại phản hồi AI cho câu nói này"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${retryingMessageId === msg.id ? 'animate-spin' : ''}`} />
                  </button>
                )}
                {/* Contextual Phonetic Auto-Correction Box (Requirement 4) */}
                {msg.speaker === 'user' && msg.wasSttMisrecognized && (
                  <div className="mb-2 p-2 rounded-xl bg-teal-700/70 border border-teal-500/80 text-[11px] space-y-1">
                    <div className="flex items-center gap-1 font-bold text-teal-100">
                      <CheckCircle className="w-3 h-3 text-teal-200" />
                      <span>Context Auto-Corrected</span>
                    </div>
                    <div className="text-teal-100 text-[10px] space-y-0.5">
                      <div>
                        <span className="opacity-75">STT heard: </span>
                        <span className="line-through italic opacity-85">"{msg.rawSttInput}"</span>
                      </div>
                      <div>
                        <span className="opacity-75">Understood as: </span>
                        <span className="font-semibold text-white">"{msg.inferredIntendedMeaning}"</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* Primary Message Text */}
                <p className="font-normal text-[13px]">{msg.text}</p>

                {/* AI Audio Replay Button */}
                {msg.speaker === 'ai' && (
                  <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between">
                    <button
                      onClick={() => handleReplayAIMessage(msg.text)}
                      className="flex items-center gap-1 text-[11px] font-semibold text-teal-700 hover:text-teal-900 transition-colors"
                      title="Replay Audio"
                    >
                      <Volume2 className="w-3.5 h-3.5" />
                      <span>Listen</span>
                    </button>
                    <span className="text-[10px] text-slate-400">Spoken Reply</span>
                  </div>
                )}
              </div>

              {/* User Native Tip & Mispronounced Word Cards */}
              {msg.speaker === 'user' && (
                <div className="max-w-[88%] sm:max-w-xl w-full space-y-1.5 mt-1.5">
                  {/* Mispronounced Words (Auto-saved to Pronunciation Lab) */}
                  {msg.mispronouncedWords && msg.mispronouncedWords.length > 0 && (
                    <div className="p-2 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-[11px] flex items-start gap-2">
                      <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                      <div className="space-y-0.5 flex-1 min-w-0">
                        <span className="font-bold text-[10px] uppercase tracking-wider text-amber-800 block">
                          Phonetic Friction (Saved to Pronunciation Lab)
                        </span>
                        {msg.mispronouncedWords.map((item, idx) => (
                          <div key={idx} className="flex items-baseline gap-1.5 flex-wrap">
                            <span className="font-bold text-slate-900">{item.word}</span>
                            <span className="font-mono text-teal-700 text-[10px]">{item.ipa}</span>
                            <span className="text-slate-600 text-[10px]">- {item.reason}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Casual Native Tip */}
                  {msg.casualNativeTip && (
                    <div className="p-2 rounded-xl bg-sky-50 border border-sky-200 text-sky-900 text-[11px] flex items-start gap-2">
                      <Lightbulb className="w-3.5 h-3.5 text-sky-600 shrink-0 mt-0.5" />
                      <div>
                        <span className="font-bold text-[10px] uppercase tracking-wider text-sky-800 block">
                          Casual Native Tip
                        </span>
                        <p className="text-sky-950 mt-0.5">{msg.casualNativeTip}</p>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}

          {/* Thinking indicator bubble */}
          {orbState === 'thinking' && (
            <div className="flex items-center gap-2 p-3 rounded-2xl bg-white border border-slate-200 text-slate-500 text-xs w-fit animate-pulse">
              <span className="w-2 h-2 rounded-full bg-teal-500 animate-ping" />
              <span>Alex is formulating a response...</span>
            </div>
          )}

          <div ref={chatBottomRef} />
        </div>
      </section>

      {/* Part 2: Fixed Audio Station (Pinned permanently at bottom) */}
      <footer className="shrink-0 border-t border-slate-200 bg-white/95 backdrop-blur-md px-3 sm:px-6 py-2.5 sm:py-3.5 z-10 shadow-lg pb-safe">
        <div className="max-w-3xl w-full mx-auto space-y-2">
          {/* Live Speech Detection Text (Decoupled atomic 60fps renderer) */}
          <LiveSpeechDetectionBar />

          {/* Control Bar: Mini Glowing Orb + Hold [Space] Button + Auto VAD & Clear */}
          <div className="flex items-center justify-between gap-2 sm:gap-3">
            {/* Left: Mini Glowing AI Orb & State */}
            <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
              <MiniGlowingOrb orbState={orbState} />
              <div className="hidden md:flex flex-col">
                <span className="text-xs font-bold text-slate-800">Alex</span>
                <span className="text-[10px] text-slate-500">
                  {orbState === 'listening'
                    ? 'Listening...'
                    : orbState === 'thinking'
                    ? 'Thinking...'
                    : orbState === 'speaking'
                    ? 'Speaking...'
                    : 'Ready to talk'}
                </span>
              </div>
            </div>

            {/* Center Controls: 1-Click Toggle + Hold Space to Talk */}
            <div className="flex-1 max-w-md flex items-center justify-center gap-1.5 sm:gap-2">
              {/* Toggle 1-Click Recording Button (Ấn 1 lần để bật ghi âm, ấn 1 lần nữa để tắt/gửi) */}
              <button
                type="button"
                onClick={isHolding ? stopVoiceInput : startVoiceInput}
                title={isHolding ? 'Bấm để gửi câu trả lời' : 'Bấm 1 lần để mở ghi âm, bấm lần nữa để gửi'}
                className={`flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2.5 sm:py-3 rounded-2xl font-bold text-xs tracking-wide transition-all shadow-xs active-press border cursor-pointer shrink-0 ${
                  isHolding
                    ? 'bg-red-500 hover:bg-red-600 text-white border-red-400 ring-2 ring-red-400/20 shadow-md animate-pulse'
                    : 'bg-teal-600 hover:bg-teal-700 text-white border-teal-500 hover:shadow-md'
                }`}
              >
                {isHolding ? (
                  <>
                    <Square className="w-3.5 h-3.5 fill-white" />
                    <span>Bấm gửi</span>
                  </>
                ) : (
                  <>
                    <Mic className="w-3.5 h-3.5" />
                    <span>Bấm nói</span>
                  </>
                )}
              </button>

              {/* Push-to-Talk (Hold [Space]) */}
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
                className={`touch-none select-none [-webkit-touch-callout:none] [-webkit-user-select:none] flex-1 flex items-center justify-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-2.5 sm:py-3 rounded-2xl font-bold text-xs tracking-wide transition-all shadow-xs active-press border cursor-pointer ${
                  isHolding
                    ? 'bg-gradient-to-r from-teal-500 to-cyan-500 text-white border-teal-400 ring-4 ring-teal-400/20 shadow-md'
                    : 'bg-white hover:bg-slate-50 text-slate-800 border-slate-300 hover:shadow-md'
                }`}
              >
                {isHolding ? (
                  <>
                    <span className="relative flex h-2 w-2 sm:h-2.5 sm:w-2.5 shrink-0">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-white opacity-75" />
                      <span className="relative inline-flex rounded-full h-full w-full bg-white" />
                    </span>
                    <Mic className="w-3.5 h-3.5 sm:w-4 sm:h-4 animate-pulse shrink-0" />
                    <span className="truncate">Thả để gửi</span>
                  </>
                ) : (
                  <>
                    <Mic className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-teal-600 shrink-0" />
                    <span className="sm:hidden truncate">Giữ nói</span>
                    <span className="hidden sm:inline truncate">Giữ [Space]</span>
                  </>
                )}
              </button>
            </div>

            {/* Right: Auto VAD & Clear Chat Actions */}
            <div className="flex items-center gap-1 sm:gap-2 shrink-0">
              <button
                type="button"
                onClick={toggleAutoVad}
                title="Toggle Hands-Free Voice Activity Detection"
                className={`flex items-center gap-1 px-2 sm:px-2.5 py-2 rounded-xl border text-[11px] sm:text-xs font-semibold transition-all active-press ${
                  isAutoVadEnabled
                    ? 'bg-teal-50 border-teal-400 text-teal-800 ring-2 ring-teal-400/20'
                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <Radio className={`w-3.5 h-3.5 shrink-0 ${isAutoVadEnabled ? 'text-teal-600 animate-pulse' : 'text-slate-400'}`} />
                <span className="hidden lg:inline">VAD:</span>
                <span>{isAutoVadEnabled ? 'ON' : 'OFF'}</span>
              </button>

              <button
                type="button"
                onClick={handleClearChat}
                title="Reset conversation"
                className="flex items-center gap-1 px-2 sm:px-2.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 text-[11px] sm:text-xs font-semibold transition-colors active-press"
              >
                <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden md:inline">Reset</span>
              </button>
            </div>
          </div>

          {/* Text Chat Input Fallback */}
          <form onSubmit={handleTextSubmit} className="flex items-center gap-1.5 sm:gap-2 w-full">
            <input
              type="text"
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              disabled={orbState === 'thinking'}
              placeholder="Hoặc nhập tin nhắn cho Alex khi micro gặp sự cố..."
              aria-label="Nhập tin nhắn cho Alex"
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
        </div>
      </footer>
    </div>
  );
});
