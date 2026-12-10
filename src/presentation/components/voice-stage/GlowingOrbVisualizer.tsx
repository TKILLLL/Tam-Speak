import React, { useEffect, useRef } from 'react';
import { motion } from 'framer-motion';
import { OrbState } from '../../store';
import { SharedAudioContext } from '../../../infrastructure/audio/SharedAudioContext';

interface GlowingOrbVisualizerProps {
  orbState: OrbState;
  audioLevel?: number; // Optional fallback; live updates driven directly by SharedAudioContext at 60fps
}

export const GlowingOrbVisualizer: React.FC<GlowingOrbVisualizerProps> = React.memo(({
  orbState,
}) => {
  const haloRef = useRef<HTMLDivElement>(null);
  const coreRef = useRef<HTMLDivElement>(null);

  // Hardware-accelerated 60fps audio pulse without virtual DOM re-renders or layout/paint filter thrashing
  useEffect(() => {
    if (orbState !== 'listening') return;

    const unsubscribe = SharedAudioContext.subscribeLevel((level) => {
      const scale = 1 + level * 0.45;
      const haloOpacity = Math.min(1, 0.55 + level * 0.45);
      if (coreRef.current) {
        coreRef.current.style.transform = `scale3d(${scale}, ${scale}, 1)`;
      }
      if (haloRef.current) {
        haloRef.current.style.transform = `scale3d(${scale * 1.15}, ${scale * 1.15}, 1)`;
        haloRef.current.style.opacity = String(haloOpacity);
      }
    });

    return () => {
      unsubscribe();
      if (coreRef.current) coreRef.current.style.transform = '';
      if (haloRef.current) {
        haloRef.current.style.transform = '';
        haloRef.current.style.opacity = '';
      }
    };
  }, [orbState]);

  return (
    <div className="relative flex items-center justify-center w-28 h-28 sm:w-48 sm:h-48 md:w-56 md:h-56 select-none my-1 sm:my-3 mb-5 sm:mb-7">
      {/* Outer Glow Halo */}
      <div
        ref={haloRef}
        style={{ willChange: 'transform, opacity', filter: 'blur(25px)' }}
        className="absolute w-24 h-24 sm:w-40 sm:h-40 md:w-48 md:h-48 rounded-full bg-gradient-to-tr from-teal-500 via-cyan-400 to-sky-300 pointer-events-none transition-transform duration-75"
      >
        <motion.div
          animate={
            orbState === 'idle'
              ? { scale: [1, 1.08, 1], opacity: [0.4, 0.6, 0.4] }
              : orbState === 'thinking'
              ? { rotate: 360, opacity: [0.5, 0.8, 0.5] }
              : { scale: [1, 1.12, 1], opacity: [0.6, 0.9, 0.6] }
          }
          transition={
            orbState === 'thinking'
              ? { repeat: Infinity, duration: 3, ease: 'linear' }
              : { repeat: Infinity, duration: 4, ease: 'easeInOut' }
          }
          className="w-full h-full rounded-full"
        />
      </div>

      {/* Ripple wave when speaking */}
      {orbState === 'speaking' && (
        <motion.div
          animate={{ scale: [1, 1.6], opacity: [0.6, 0] }}
          transition={{ repeat: Infinity, duration: 1.5, ease: 'easeOut' }}
          className="absolute w-20 h-20 sm:w-36 sm:h-36 md:w-44 md:h-44 rounded-full border border-cyan-400/60 pointer-events-none"
        />
      )}

      {/* Main Core Orb Body (Hardware Accelerated) */}
      <div
        ref={coreRef}
        style={{ willChange: 'transform' }}
        className="relative w-20 h-20 sm:w-36 sm:h-36 md:w-44 md:h-44 rounded-full shadow-2xl flex items-center justify-center overflow-hidden cursor-pointer transition-transform duration-75"
      >
        <motion.div
          animate={
            orbState === 'idle'
              ? { scale: [1, 1.03, 1] }
              : orbState === 'thinking'
              ? { rotate: 360 }
              : { scale: [1, 1.06, 0.98, 1] }
          }
          transition={
            orbState === 'thinking'
              ? { repeat: Infinity, duration: 2.2, ease: 'linear' }
              : { repeat: Infinity, duration: 3.2, ease: 'easeInOut' }
          }
          className="w-full h-full flex items-center justify-center rounded-full"
          style={{
            background:
              orbState === 'thinking'
                ? 'radial-gradient(circle at 35% 35%, #5EEAD4 0%, #0D9488 60%, #115E59 100%)'
                : 'radial-gradient(circle at 35% 35%, #67E8F9 0%, #2DD4BF 45%, #0F766E 100%)',
            boxShadow: `0 0 35px rgba(13, 148, 136, 0.5), inset 0 0 25px rgba(255, 255, 255, 0.4)`,
          }}
        >
          {/* Inner Liquid Texture / Highlights */}
          <div className="absolute inset-0 bg-gradient-to-b from-white/30 via-transparent to-black/20 rounded-full pointer-events-none" />

          {/* Ambient Orb Center Light */}
          <motion.div
            animate={
              orbState === 'thinking'
                ? { scale: [0.8, 1.2, 0.8], opacity: [0.6, 1, 0.6] }
                : { scale: [1, 1.1, 1], opacity: [0.7, 0.9, 0.7] }
            }
            transition={{ repeat: Infinity, duration: 2, ease: 'easeInOut' }}
            className="w-8 h-8 sm:w-14 sm:h-14 md:w-16 md:h-16 rounded-full bg-white/40 blur-xs"
          />
        </motion.div>
      </div>

      {/* Dynamic Status Indicator Tag */}
      <div className="absolute -bottom-5 sm:-bottom-6">
        <span className="whitespace-nowrap text-[10px] sm:text-[11px] font-bold uppercase tracking-wider px-3 py-1 rounded-full bg-slate-100 text-slate-600 border border-slate-200 shadow-2xs">
          {orbState === 'idle' && 'Ready • Hold Space'}
          {orbState === 'listening' && 'Listening...'}
          {orbState === 'thinking' && 'AI Thinking...'}
          {orbState === 'speaking' && 'AI Speaking...'}
        </span>
      </div>
    </div>
  );
});
