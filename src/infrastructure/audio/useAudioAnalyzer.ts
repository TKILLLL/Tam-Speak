import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { SharedAudioContext } from './SharedAudioContext';

export interface HesitationMarker {
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
}

export interface AudioAnalyzerState {
  isListening: boolean;
  audioLevel: number; // 0.0 to 1.0
  frequencyData: number[]; // 32 frequency bins (0 to 255)
  hesitations: HesitationMarker[];
  totalSilenceSeconds: number;
  durationSeconds: number;
  currentWpm: number;
}

export interface UseAudioAnalyzerReturn extends AudioAnalyzerState {
  startAnalyzing: () => Promise<MediaStream>;
  stopAnalyzing: (wordCount?: number) => {
    hesitations: HesitationMarker[];
    wpm: number;
    durationSeconds: number;
    silenceDurations: number[];
    peakLevel: number;
  };
}

const ZERO_FREQUENCY_BINS: number[] = new Array(32).fill(0);
export const AUDIO_STATE_THROTTLE_MS = 66; // ~15fps ceiling for React state updates
export const AUDIO_LEVEL_DELTA_THRESHOLD = 0.02;
export const FREQ_BIN_DELTA_THRESHOLD = 4;

export function shouldEmitAudioLevelUpdate(
  prevLevel: number,
  nextLevel: number,
  deltaThreshold = AUDIO_LEVEL_DELTA_THRESHOLD
): boolean {
  if (nextLevel === 0 && prevLevel !== 0) return true;
  if (prevLevel === 0 && nextLevel > 0) return true;
  return Math.abs(nextLevel - prevLevel) >= deltaThreshold;
}

export function haveFrequencyBinsChanged(
  prevBins: readonly number[] | null,
  nextBins: readonly number[],
  deltaThreshold = FREQ_BIN_DELTA_THRESHOLD
): boolean {
  if (!prevBins || prevBins.length !== nextBins.length) return true;
  for (let i = 0; i < nextBins.length; i++) {
    if (Math.abs((nextBins[i] ?? 0) - (prevBins[i] ?? 0)) >= deltaThreshold) {
      return true;
    }
  }
  return false;
}

/**
 * useAudioAnalyzer
 * React Hook wrapping Web Audio API AnalyserNode.
 * 1. Broadcasts 60fps audio level via SharedAudioContext.publishLevel without React re-renders.
 * 2. Throttles React state updates (~15fps + meaningful delta) to avoid 60fps parent re-render storms.
 * 3. Zero-Token Client-Side Hesitation Detector: identifies pauses > 0.8s with exact timestamps.
 * 4. Client-side WPM calculator based on active phonation time.
 */
export function useAudioAnalyzer(): UseAudioAnalyzerReturn {
  const [isListening, setIsListening] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [frequencyData, setFrequencyData] = useState<number[]>(ZERO_FREQUENCY_BINS);
  const [hesitations, setHesitations] = useState<HesitationMarker[]>([]);
  const [totalSilenceSeconds, setTotalSilenceSeconds] = useState(0);
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [currentWpm, setCurrentWpm] = useState(0);

  const analyserRef = useRef<AnalyserNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const timeDataRef = useRef<Float32Array<ArrayBuffer> | null>(null);
  const freqDataRef = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const lastStateEmitTimeRef = useRef<number>(0);
  const lastEmittedAudioLevelRef = useRef<number>(0);
  const lastEmittedBinsRef = useRef<number[] | null>(null);
  const lastEmittedDurationRef = useRef<number>(0);
  const analysisGenerationRef = useRef<number>(0);

  const recordingStartTimeRef = useRef(0);
  const silenceStartTimeRef = useRef<number | null>(null);
  const detectedHesitationsRef = useRef<HesitationMarker[]>([]);
  const peakLevelRef = useRef(0);
  const isMountedRef = useRef(true);

  // Silence threshold: RMS below 0.015 is considered silence/pause
  const SILENCE_RMS_THRESHOLD = 0.015;
  // Hesitation threshold: minimum 800ms of consecutive silence
  const MIN_HESITATION_SECONDS = 0.8;

  const stopStreamsAndNodes = useCallback(() => {
    analysisGenerationRef.current += 1;

    if (animFrameRef.current !== null) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }

    if (sourceRef.current) {
      try {
        sourceRef.current.disconnect();
      } catch {
        // Safe ignore
      }
      sourceRef.current = null;
    }

    if (analyserRef.current) {
      try {
        analyserRef.current.disconnect();
      } catch {
        // Safe ignore
      }
      analyserRef.current = null;
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Safe ignore
        }
      });
      streamRef.current = null;
    }

    timeDataRef.current = null;
    freqDataRef.current = null;
    silenceStartTimeRef.current = null;
    lastStateEmitTimeRef.current = 0;
    lastEmittedAudioLevelRef.current = 0;
    lastEmittedBinsRef.current = null;
    lastEmittedDurationRef.current = 0;
    SharedAudioContext.publishLevel(0);
  }, []);

  const analyzeAudio = useCallback(() => {
    const analyser = analyserRef.current;
    if (!analyser || !isMountedRef.current) return;

    let timeData = timeDataRef.current;
    if (!timeData || timeData.length !== analyser.fftSize) {
      timeData = new Float32Array(analyser.fftSize);
      timeDataRef.current = timeData;
    }
    analyser.getFloatTimeDomainData(timeData);

    // Compute RMS amplitude
    let sumSquares = 0;
    for (let i = 0; i < timeData.length; i++) {
      const val = timeData[i] ?? 0;
      sumSquares += val * val;
    }
    const rms = Math.sqrt(sumSquares / timeData.length);
    const normalizedLevel = Math.min(1.0, rms * 5.0); // Boosted for UI visualization
    peakLevelRef.current = Math.max(peakLevelRef.current, normalizedLevel);

    // 60FPS Direct GPU Broadcast: Update visualizers without triggering React virtual DOM tree re-render
    SharedAudioContext.publishLevel(normalizedLevel);

    const now = Date.now();
    // Throttle React state updates (~15fps) and gate on meaningful deltas to avoid unnecessary parent re-renders
    if (now - lastStateEmitTimeRef.current >= AUDIO_STATE_THROTTLE_MS) {
      lastStateEmitTimeRef.current = now;

      if (shouldEmitAudioLevelUpdate(lastEmittedAudioLevelRef.current, normalizedLevel)) {
        lastEmittedAudioLevelRef.current = normalizedLevel;
        setAudioLevel(normalizedLevel);
      }

      // Compute 32-bin frequency spectrum using pre-allocated buffer
      let freqData = freqDataRef.current;
      if (!freqData || freqData.length !== analyser.frequencyBinCount) {
        freqData = new Uint8Array(analyser.frequencyBinCount);
        freqDataRef.current = freqData;
      }
      analyser.getByteFrequencyData(freqData);

      const binSize = Math.max(1, Math.floor(freqData.length / 32));
      const bins: number[] = new Array(32);
      for (let i = 0; i < 32; i++) {
        let sum = 0;
        const base = i * binSize;
        for (let j = 0; j < binSize; j++) {
          sum += freqData[base + j] ?? 0;
        }
        bins[i] = Math.round(sum / binSize);
      }

      if (haveFrequencyBinsChanged(lastEmittedBinsRef.current, bins)) {
        lastEmittedBinsRef.current = bins;
        setFrequencyData(bins);
      }

      const elapsedBucket = Math.floor(((now - recordingStartTimeRef.current) / 1000) * 2) / 2;
      if (elapsedBucket !== lastEmittedDurationRef.current) {
        lastEmittedDurationRef.current = elapsedBucket;
        setDurationSeconds(elapsedBucket);
      }
    }

    // Silence & Hesitation Tracking
    if (rms < SILENCE_RMS_THRESHOLD) {
      if (silenceStartTimeRef.current === null) {
        silenceStartTimeRef.current = now;
      }
    } else {
      if (silenceStartTimeRef.current !== null) {
        const pauseDuration = (now - silenceStartTimeRef.current) / 1000;
        if (pauseDuration >= MIN_HESITATION_SECONDS) {
          const startSeconds = (silenceStartTimeRef.current - recordingStartTimeRef.current) / 1000;
          const endSeconds = startSeconds + pauseDuration;

          const marker: HesitationMarker = {
            startSeconds: Math.round(startSeconds * 10) / 10,
            endSeconds: Math.round(endSeconds * 10) / 10,
            durationSeconds: Math.round(pauseDuration * 10) / 10,
          };

          detectedHesitationsRef.current.push(marker);
          setHesitations([...detectedHesitationsRef.current]);
          setTotalSilenceSeconds((prev) => Math.round((prev + marker.durationSeconds) * 100) / 100);
        }
        silenceStartTimeRef.current = null;
      }
    }

    animFrameRef.current = requestAnimationFrame(analyzeAudio);
  }, []);

  const startAnalyzing = useCallback(async (): Promise<MediaStream> => {
    // Clean up any existing analyzer session before starting a new one
    stopStreamsAndNodes();
    const generation = analysisGenerationRef.current;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        sampleRate: 16000,
      },
    });

    if (!isMountedRef.current || generation !== analysisGenerationRef.current) {
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Safe ignore
        }
      });
      throw new Error('Audio analyzer stopped or unmounted before microphone stream was initialized.');
    }

    try {
      // Reuse singleton AudioContext to prevent Chrome/Safari 6-instance hardware limit
      const audioContext = SharedAudioContext.getContext();
      if (!audioContext) {
        throw new Error('Web Audio API is not supported in this environment.');
      }

      const ctxState = audioContext.state as string;
      if (ctxState === 'suspended' || ctxState === 'interrupted') {
        audioContext.resume().catch(() => {});
      }

      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.8;

      const source = audioContext.createMediaStreamSource(stream);
      source.connect(analyser);

      timeDataRef.current = new Float32Array(analyser.fftSize);
      freqDataRef.current = new Uint8Array(analyser.frequencyBinCount);
      sourceRef.current = source;
      analyserRef.current = analyser;
      streamRef.current = stream;
    } catch (err) {
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Safe ignore
        }
      });
      stopStreamsAndNodes();
      throw err;
    }

    detectedHesitationsRef.current = [];
    peakLevelRef.current = 0;
    setAudioLevel(0);
    setFrequencyData(ZERO_FREQUENCY_BINS);
    setDurationSeconds(0);
    setHesitations([]);
    setTotalSilenceSeconds(0);
    setCurrentWpm(0);

    recordingStartTimeRef.current = Date.now();
    lastStateEmitTimeRef.current = 0;
    lastEmittedAudioLevelRef.current = 0;
    lastEmittedBinsRef.current = null;
    lastEmittedDurationRef.current = 0;
    silenceStartTimeRef.current = null;
    setIsListening(true);

    animFrameRef.current = requestAnimationFrame(analyzeAudio);
    return stream;
  }, [analyzeAudio, stopStreamsAndNodes]);

  const stopAnalyzing = useCallback((wordCount = 0) => {
    const startTime = recordingStartTimeRef.current;
    recordingStartTimeRef.current = 0;

    stopStreamsAndNodes();

    if (isMountedRef.current) {
      setIsListening(false);
      setAudioLevel(0);
      setFrequencyData(ZERO_FREQUENCY_BINS);
    }

    const totalDuration = startTime > 0 ? (Date.now() - startTime) / 1000 : 0;
    const finalDuration = startTime > 0 ? Math.max(1, Math.round(totalDuration * 10) / 10) : 0;

    // Compute WPM: words / (minutes)
    const minutes = finalDuration / 60;
    const calculatedWpm = minutes > 0 && wordCount > 0 ? Math.round(wordCount / minutes) : 0;
    if (isMountedRef.current) {
      setCurrentWpm(calculatedWpm);
    }

    const silenceDurations = detectedHesitationsRef.current.map((h) => h.durationSeconds);

    return {
      hesitations: [...detectedHesitationsRef.current],
      wpm: calculatedWpm,
      durationSeconds: finalDuration,
      silenceDurations,
      peakLevel: peakLevelRef.current,
    };
  }, [stopStreamsAndNodes]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      stopStreamsAndNodes();
    };
  }, [stopStreamsAndNodes]);

  return useMemo(
    () => ({
      isListening,
      audioLevel,
      frequencyData,
      hesitations,
      totalSilenceSeconds,
      durationSeconds,
      currentWpm,
      startAnalyzing,
      stopAnalyzing,
    }),
    [
      isListening,
      audioLevel,
      frequencyData,
      hesitations,
      totalSilenceSeconds,
      durationSeconds,
      currentWpm,
      startAnalyzing,
      stopAnalyzing,
    ]
  );
}
