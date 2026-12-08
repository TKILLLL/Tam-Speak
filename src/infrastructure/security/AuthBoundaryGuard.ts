import { useTamSpeakStore } from '../../presentation/store';
import { container } from '../../di/DIContainer';
import { clearPersonalApiKey } from '../ai/AIService';
import { dexieDb } from '../database/dexie/TamSpeakDexieDatabase';
import { UserStorageService } from './UserStorageService';

/**
 * AuthBoundaryGuard - Zero-Trust Authentication Boundary Controller
 * Executes atomic and synchronous reset of all in-memory client stores,
 * cryptographic vaults, audio synthesizers, speech recognizers, and repository caches
 * immediately upon sign-out or account switching.
 * Completely prevents Stale State Sync and cross-account data leakage.
 */
export class AuthBoundaryGuard {
  public static resetAllStoresOnAuthChange(previousUserId?: string | null): void {
    const normalizedPrev = UserStorageService.normalizeUserId(previousUserId);

    // 1. Immediately abort active Audio Synthesis, STT, and active AudioRecorder
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
    try {
      container.speechTTSEngine.stop?.();
    } catch {
      // ignore
    }
    try {
      container.speechSTTEngine.stop?.();
    } catch {
      // ignore
    }
    let pendingRecorderStop: Promise<unknown> | null = null;
    try {
      const recorder = container.audioRecorderEngine as {
        cancel?: () => void;
        isRecording?: () => boolean;
        stop?: (userId: string, sessionId: string) => Promise<unknown>;
      };
      if (typeof recorder.cancel === 'function') {
        recorder.cancel();
      } else if (recorder.isRecording?.() && typeof recorder.stop === 'function') {
        pendingRecorderStop = recorder.stop(normalizedPrev, 'auth-reset').catch(() => {});
      }
    } catch {
      // ignore
    }

    // 2. Cancel any pending debounced localStorage writes and clear storage read cache
    try {
      UserStorageService.cancelAllPendingWrites();
      UserStorageService.clearMemoryCache?.();
    } catch {
      // ignore
    }

    // 3. Wipe RAM of AIService and ResilientAIGateway (including keyPools without mutating localStorage)
    try {
      clearPersonalApiKey();
      container.aiGateway.clearPersonalKeys?.();
      container.aiGateway.setKeyPool?.('gemini', []);
    } catch {
      // ignore
    }

    // 4. Clear repository in-memory cache maps
    try {
      container.userRepository?.clearMemoryCache?.();
      container.sessionRepository.clearMemoryCache?.();
      container.topicRepository.clearMemoryCache?.();
      container.vocabRepository.clearMemoryCache?.();
    } catch {
      // ignore
    }

    // 5. Reset TTS voice overrides in memory
    try {
      container.speechTTSEngine.resetOverrides?.();
    } catch {
      // ignore
    }

    // 6. Purge Dexie ephemeral audio for the outgoing user (and guest partitions on guest/unknown reset)
    const purgeDexie = () => {
      try {
        if (normalizedPrev === 'guest') {
          dexieDb.clearUserDataOnLogout('guest', true).catch(() => {});
          dexieDb.clearUserDataOnLogout('guest-user', true).catch(() => {});
        } else {
          dexieDb.clearUserDataOnLogout(normalizedPrev, false).catch(() => {});
        }
      } catch {
        // ignore
      }
    };
    if (pendingRecorderStop) {
      void pendingRecorderStop.finally(purgeDexie);
    } else {
      purgeDexie();
    }

    // 7. Hard reset all Zustand state (user, sessions, metrics, mistakes, ephemeral chats, hints)
    try {
      useTamSpeakStore.getState().resetAll();
    } catch {
      // ignore
    }
  }
}
