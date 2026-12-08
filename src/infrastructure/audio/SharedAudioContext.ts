/**
 * SharedAudioContext
 * Singleton manager for browser AudioContext instances.
 * Chrome and Safari strictly limit tabs to at most 6 AudioContext instances.
 * This singleton guarantees exactly one AudioContext instance is reused across the entire app lifecycle.
 */

export class SharedAudioContext {
  private static instance: AudioContext | null = null;
  private static activeListeners: Set<(level: number) => void> = new Set();
  private static currentAudioLevel = 0;

  /**
   * Retrieves or initializes the shared browser AudioContext.
   */
  public static getContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;

    if (!SharedAudioContext.instance || SharedAudioContext.instance.state === 'closed') {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

      if (AudioCtx) {
        try {
          SharedAudioContext.instance = new AudioCtx();
        } catch {
          return null;
        }
      }
    }

    const state = SharedAudioContext.instance?.state as string | undefined;
    if (SharedAudioContext.instance && (state === 'suspended' || state === 'interrupted')) {
      SharedAudioContext.instance.resume().catch(() => {});
    }

    return SharedAudioContext.instance;
  }

  /**
   * Broadcasts real-time audio amplitude to registered 60fps listeners
   * without triggering React state updates or virtual DOM re-renders.
   */
  public static broadcastLevel(level: number): void {
    const safeLevel = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
    SharedAudioContext.currentAudioLevel = safeLevel;
    SharedAudioContext.activeListeners.forEach((listener) => {
      try {
        listener(safeLevel);
      } catch {
        // Safe ignore
      }
    });
  }

  /**
   * Alias for broadcastLevel used by 60fps direct DOM subscribers.
   */
  public static publishLevel(level: number): void {
    SharedAudioContext.broadcastLevel(level);
  }

  public static getCurrentLevel(): number {
    return SharedAudioContext.currentAudioLevel;
  }

  public static async unlock(): Promise<void> {
    const context = SharedAudioContext.getContext();
    const state = context?.state as string | undefined;
    if (context && (state === 'suspended' || state === 'interrupted')) {
      await context.resume().catch(() => undefined);
    }
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      try {
        window.speechSynthesis.getVoices?.();
      } catch {
        // Safe ignore
      }
      if (
        typeof SpeechSynthesisUtterance !== 'undefined' &&
        !window.speechSynthesis.speaking &&
        !window.speechSynthesis.pending
      ) {
        try {
          const utterance = new SpeechSynthesisUtterance('');
          utterance.volume = 0;
          window.speechSynthesis.speak(utterance);
        } catch {
          // Safe ignore in restricted/headless environments
        }
      }
    }
  }

  public static subscribeLevel(listener: (level: number) => void): () => void {
    SharedAudioContext.activeListeners.add(listener);
    return () => {
      SharedAudioContext.activeListeners.delete(listener);
    };
  }
}
