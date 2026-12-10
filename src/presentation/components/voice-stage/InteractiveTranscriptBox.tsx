import React, { useState, useRef, useEffect } from 'react';
import { Play, Pause, Eye, EyeOff, Volume2 } from 'lucide-react';
import { useTamSpeakStore } from '../../store';
import { container } from '../../../di/DIContainer';
import { WordLookupTooltip } from '../common/WordLookupTooltip';
import { SpeechRateControl } from '../common/SpeechRateControl';

const LiveListeningTranscript: React.FC = React.memo(() => {
  const liveSpeechTranscript = useTamSpeakStore((s) => s.liveSpeechTranscript);
  return (
    <div className="py-1 flex flex-col items-center gap-1.5">
      <span className="text-[11px] font-semibold text-teal-600 uppercase tracking-wider flex items-center gap-1.5">
        <span className="w-2 h-2 rounded-full bg-teal-500 animate-ping" />
        Listening to you...
      </span>
      <p className="text-slate-800 text-sm font-medium italic">
        {liveSpeechTranscript ? `"${liveSpeechTranscript}"` : 'Listening for your voice...'}
      </p>
    </div>
  );
});

export const InteractiveTranscriptBox: React.FC = React.memo(() => {
  const lastAIMessage = useTamSpeakStore((s) => s.lastAIMessage);
  const currentExaminerPrompt = useTamSpeakStore((s) => s.currentExaminerPrompt);
  const orbState = useTamSpeakStore((s) => s.orbState);
  const isLastMessageHidden = useTamSpeakStore((s) => s.isLastMessageHidden);
  const toggleHideLastMessage = useTamSpeakStore((s) => s.toggleHideLastMessage);
  const setOrbState = useTamSpeakStore((s) => s.setOrbState);

  const textToDisplay = lastAIMessage || currentExaminerPrompt;

  const [isPlayingReplay, setIsPlayingReplay] = useState(false);
  const [selectedWord, setSelectedWord] = useState<string | null>(null);
  const [tooltipPos, setTooltipPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const textContainerRef = useRef<HTMLDivElement>(null);
  const isPlayingReplayRef = useRef(false);
  isPlayingReplayRef.current = isPlayingReplay;

  // Keep replay toggle in sync if TTS is stopped externally or orbState leaves 'speaking'
  useEffect(() => {
    if (orbState !== 'speaking' && isPlayingReplay) {
      setIsPlayingReplay(false);
    }
  }, [orbState, isPlayingReplay]);

  useEffect(() => {
    return () => {
      if (isPlayingReplayRef.current) {
        container.speechTTSEngine.stop();
      }
    };
  }, []);

  const handleReplay = () => {
    if (isPlayingReplay) {
      container.speechTTSEngine.stop();
      setIsPlayingReplay(false);
      setOrbState('idle');
    } else {
      if (!textToDisplay || !textToDisplay.trim()) return;
      setIsPlayingReplay(true);
      setOrbState('speaking');
      container.speechTTSEngine.speak(textToDisplay, {
        onEnd: () => {
          setIsPlayingReplay(false);
          setOrbState('idle');
        },
        onError: () => {
          setIsPlayingReplay(false);
          setOrbState('idle');
        },
      });
    }
  };

  // Text Selection detection for 0-token word lookup tooltip
  const handleMouseUp = () => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      return;
    }

    const text = selection.toString().trim();
    // Only show tooltip for single words or short phrases <= 3 words
    if (text.length > 0 && text.split(/\s+/).length <= 3) {
      try {
        const range = selection.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        setSelectedWord(text);
        setTooltipPos({
          top: rect.top,
          left: rect.left + rect.width / 2,
        });
      } catch {
        // Guard against detached ranges
      }
    }
  };

  return (
    <div className="w-full max-w-lg mt-2 sm:mt-4 relative select-none">
      {/* Word Lookup Tooltip (Zero-Token Dictionary & IPA) */}
      {selectedWord && (
        <WordLookupTooltip
          selectedText={selectedWord}
          position={tooltipPos}
          onClose={() => setSelectedWord(null)}
        />
      )}

      {/* Transcript Card Container */}
      <div className="rounded-2xl border border-slate-200/90 bg-white/90 backdrop-blur-xs p-2.5 sm:p-4 shadow-sm transition-all hover:shadow-md">
        {/* Controls Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 pb-2 mb-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-teal-500" />
              AI Examiner
            </span>
            <span className="text-[10px] text-slate-400 font-medium hidden sm:inline">
              (Highlight words to inspect IPA)
            </span>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
            <SpeechRateControl />
            {/* Replay Button (R) */}
            <button
              onClick={handleReplay}
              title="Replay AI Speech (Shortcut: R)"
              className="flex items-center gap-1 sm:gap-1.5 px-2.5 sm:px-3 py-1 sm:py-1.5 rounded-full bg-slate-900 hover:bg-slate-800 text-white text-[11px] sm:text-xs font-semibold shadow-xs transition-all active-press"
            >
              {isPlayingReplay ? (
                <>
                  <Pause className="w-3 h-3 fill-white" />
                  <span>Pause</span>
                </>
              ) : (
                <>
                  <Play className="w-3 h-3 fill-white" />
                  <span>Replay<span className="hidden sm:inline"> [R]</span></span>
                </>
              )}
            </button>

            {/* Hide/Show Last Message Pill (H) */}
            <button
              onClick={toggleHideLastMessage}
              title="Toggle Transcript for Listening Reflex (Shortcut: H)"
              className="flex items-center gap-1 sm:gap-1.5 px-2.5 sm:px-3 py-1 sm:py-1.5 rounded-full border border-slate-200 hover:bg-slate-100 text-slate-600 text-[11px] sm:text-xs font-medium transition-colors active-press"
            >
              {isLastMessageHidden ? (
                <>
                  <Eye className="w-3.5 h-3.5 text-teal-600" />
                  <span>Show<span className="hidden sm:inline"> [H]</span></span>
                </>
              ) : (
                <>
                  <EyeOff className="w-3.5 h-3.5 text-slate-400" />
                  <span>Hide<span className="hidden sm:inline"> [H]</span></span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Message Content with Selection Support */}
        <div
          ref={textContainerRef}
          onMouseUp={handleMouseUp}
          className="min-h-[2.5rem] sm:min-h-[4rem] flex items-center justify-center text-center p-1 sm:p-2"
        >
          {orbState === 'listening' ? (
            <LiveListeningTranscript />
          ) : isLastMessageHidden ? (
            <div className="py-2 text-slate-400 italic text-sm flex items-center gap-2 select-none">
              <Volume2 className="w-4 h-4 text-teal-600 animate-pulse" />
              <span>Transcript hidden to train listening reflex. Press [H] to reveal.</span>
            </div>
          ) : (
            <p className="text-slate-800 text-sm leading-relaxed font-normal selection:bg-teal-100 selection:text-teal-900 cursor-text">
              {textToDisplay}
            </p>
          )}
        </div>
      </div>
    </div>
  );
});
