import React from 'react';
import { GlowingOrbVisualizer } from './GlowingOrbVisualizer';
import { InteractiveTranscriptBox } from './InteractiveTranscriptBox';
import { HoldSpaceToTalk } from './HoldSpaceToTalk';
import { LiveSpeechDetectionBar } from './LiveSpeechDetectionBar';
import { useTamSpeakStore } from '../../store';
import { Compass } from 'lucide-react';

export const VoiceStage: React.FC = React.memo(() => {
  const orbState = useTamSpeakStore((s) => s.orbState);
  const activeTopicTitle = useTamSpeakStore((s) => s.activeTopicTitle);
  const activeTopicFallbackTitle = useTamSpeakStore((s) => s.activeTopic?.title);
  const activePart = useTamSpeakStore((s) => s.activePart);
  const practiceMode = useTamSpeakStore((s) => s.practiceMode);

  const displayTitle = activeTopicTitle || activeTopicFallbackTitle || 'Part 1: Introduction & Interview';
  const rawPart = activePart || practiceMode || 'part1';
  const displayPart = String(rawPart).replace(/_/g, ' ');

  return (
    <div className="h-full min-h-0 flex-1 flex flex-col overflow-hidden relative bg-gradient-to-b from-white via-slate-50/60 to-slate-100/40 select-none">
      {/* Top/Middle Scrollable Region */}
      <div className="flex-1 min-h-0 overflow-y-auto w-full flex flex-col items-center justify-start sm:justify-center px-3 sm:px-6 pt-2 sm:pt-4 pb-2">
        {/* Top Scenario Banner */}
        <div className="shrink-0 flex items-center gap-1.5 sm:gap-2 px-3 sm:px-4 py-1.5 sm:py-2 rounded-full bg-white/85 border border-slate-200/80 shadow-2xs backdrop-blur-xs mb-2 max-w-[92vw]">
          <Compass className="w-3.5 h-3.5 text-teal-600 shrink-0" />
          <span className="text-xs font-semibold text-slate-800 truncate">
            Topic: {displayTitle}
          </span>
          <span className="text-slate-300 shrink-0">•</span>
          <span className="text-[11px] font-medium text-teal-700 bg-teal-50 px-2 py-0.5 rounded-full capitalize shrink-0">
            {displayPart}
          </span>
        </div>

        {/* Center Voice Core: Glowing Orb + Interactive Transcript */}
        <div className="shrink-0 flex flex-col items-center justify-center w-full max-w-xl">
          <GlowingOrbVisualizer orbState={orbState || 'idle'} />
          <InteractiveTranscriptBox />
        </div>

        {/* Live Speech Detection Bar (Decoupled atomic 60fps renderer) */}
        <div className="shrink-0 w-full max-w-xl px-4 flex flex-col items-center min-h-[2rem] justify-center mt-1.5">
          <LiveSpeechDetectionBar />
        </div>
      </div>

      {/* Pinned Bottom Dock */}
      <div className="shrink-0 w-full border-t border-slate-200/80 bg-white/95 backdrop-blur-md px-2.5 sm:px-6 py-2 sm:py-3 shadow-xs">
        <HoldSpaceToTalk />
      </div>
    </div>
  );
});
