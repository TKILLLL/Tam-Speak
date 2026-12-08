export interface AudioRecordingLike {
  blob: Blob;
  durationSeconds: number;
}

export interface AudioAnalyzerStatsLike {
  peakLevel: number;
}

export const AUDIO_TRANSCRIPTION_MIN_DURATION_SEC = 0.6;
export const AUDIO_TRANSCRIPTION_MIN_PEAK_LEVEL = 0.035;

/**
 * Determines whether browser STT missed an audible user utterance (e.g. Safari/iOS/Firefox)
 * and should fall back to multimodal Gemini audio transcription.
 */
export function shouldFallbackToAudioTranscription(
  spokenTranscript: string,
  recResult: AudioRecordingLike | null | undefined,
  analyzerStats: AudioAnalyzerStatsLike | null | undefined
): boolean {
  if (spokenTranscript.trim().length > 0) return false;
  if (!recResult?.blob || recResult.blob.size <= 0) return false;
  if (recResult.durationSeconds < AUDIO_TRANSCRIPTION_MIN_DURATION_SEC) return false;
  if (!analyzerStats || analyzerStats.peakLevel < AUDIO_TRANSCRIPTION_MIN_PEAK_LEVEL) return false;
  return true;
}

/**
 * Resolves empty browser STT transcripts on audible recordings using the AI gateway's
 * audio transcription fallback while keeping non-empty or silent inputs untouched.
 */
export async function resolveTranscriptWithAudioFallback(params: {
  spokenTranscript: string;
  recResult: AudioRecordingLike | null | undefined;
  analyzerStats: AudioAnalyzerStatsLike | null | undefined;
  topicContext: string;
  transcribeAudio?: (audioBlob: Blob, promptContext?: string) => Promise<string>;
}): Promise<string> {
  const { spokenTranscript, recResult, analyzerStats, topicContext, transcribeAudio } = params;
  if (!shouldFallbackToAudioTranscription(spokenTranscript, recResult, analyzerStats)) {
    return spokenTranscript;
  }
  if (typeof transcribeAudio !== 'function' || !recResult) {
    return spokenTranscript;
  }
  try {
    const transcribed = await transcribeAudio(recResult.blob, topicContext);
    return typeof transcribed === 'string' && transcribed.trim() ? transcribed.trim() : spokenTranscript;
  } catch (err) {
    console.warn('Gemini audio transcription fallback failed:', err);
    return spokenTranscript;
  }
}
