import { dexieDb } from '../database/dexie/TamSpeakDexieDatabase';

export interface RecordedAudioResult {
  recordingId: string;
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
}

export interface AudioRecorderStopOptions {
  persist?: boolean;
  awaitPersist?: boolean;
}

/**
 * AudioRecorderEngine
 * High-performance audio capture using W3C MediaRecorder API.
 * Captures microphone stream, encodes to Opus/WebM, and commits Blob directly to Dexie.js
 * with 30-day TTL automatic purge protection.
 */
export class AudioRecorderEngine {
  private mediaRecorder: MediaRecorder | null = null;
  private audioChunks: Blob[] = [];
  private startTime = 0;
  private durationSeconds = 0;
  private stream: MediaStream | null = null;
  private selectedMimeType = '';

  /**
   * Identifies supported high-fidelity audio MIME types on the client.
   */
  public static getSupportedMimeType(): string {
    const types = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/mp4',
      'audio/aac',
      'audio/wav',
    ];

    if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
      return 'audio/webm';
    }

    for (const t of types) {
      if (MediaRecorder.isTypeSupported(t)) {
        return t;
      }
    }
    return '';
  }

  private stopStreamTracks(): void {
    if (this.stream) {
      this.stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Safe ignore
        }
      });
      this.stream = null;
    }
  }

  private resetRecorderState(): void {
    this.stopStreamTracks();
    this.mediaRecorder = null;
    this.audioChunks = [];
    this.startTime = 0;
    this.selectedMimeType = '';
  }

  /**
   * Aborts any active recording and releases microphone tracks without saving to IndexedDB.
   */
  public cancel(): void {
    const recorder = this.mediaRecorder;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Safe ignore
        }
      }
    }
    this.resetRecorderState();
  }

  public async start(stream: MediaStream): Promise<void> {
    this.cancel();

    this.stream = stream;
    this.audioChunks = [];
    this.startTime = Date.now();

    const mimeType = AudioRecorderEngine.getSupportedMimeType();
    this.selectedMimeType = mimeType;
    const options: MediaRecorderOptions = {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: 32_000,
    };

    try {
      const recorder = new MediaRecorder(stream, options);
      this.mediaRecorder = recorder;

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data && event.data.size > 0) {
          this.audioChunks.push(event.data);
        }
      };

      recorder.start(250); // Emit chunk every 250ms
    } catch (err) {
      this.resetRecorderState();
      throw err;
    }
  }

  public async stop(
    userId: string = 'guest-user',
    sessionId: string = `rec-session-${Date.now()}`,
    options?: AudioRecorderStopOptions
  ): Promise<RecordedAudioResult> {
    return new Promise((resolve, reject) => {
      const recorder = this.mediaRecorder;
      if (!recorder || recorder.state === 'inactive') {
        this.resetRecorderState();
        reject(new Error('MediaRecorder is not active.'));
        return;
      }

      let settled = false;
      const settleReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        this.resetRecorderState();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      this.durationSeconds =
        this.startTime > 0 ? Math.max(0.1, (Date.now() - this.startTime) / 1000) : 0.1;
      const fallbackMime = this.selectedMimeType || 'audio/webm';

      recorder.onerror = (event: Event) => {
        const errorEvent = event as Event & { error?: Error };
        settleReject(errorEvent.error || new Error('MediaRecorder error during recording.'));
      };

      recorder.onstop = async () => {
        if (settled) return;
        const mimeType = recorder.mimeType || fallbackMime;
        const audioBlob = new Blob(this.audioChunks, { type: mimeType });
        const recordingId = `rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const durationSeconds = this.durationSeconds;

        this.resetRecorderState();

        const shouldSkipPersist =
          options?.persist === false ||
          sessionId.startsWith('ephemeral-') ||
          audioBlob.size === 0 ||
          durationSeconds < 0.5;

        const result: RecordedAudioResult = {
          recordingId,
          blob: audioBlob,
          mimeType,
          durationSeconds,
        };

        if (shouldSkipPersist) {
          settled = true;
          resolve(result);
          return;
        }

        if (options?.awaitPersist === true) {
          try {
            await dexieDb.saveAudioRecording({
              id: recordingId,
              userId,
              sessionId,
              audioBlob,
              mimeType,
              durationSeconds,
              isBookmarked: false,
            });
            settled = true;
            resolve(result);
          } catch (err) {
            settled = true;
            reject(err);
          }
          return;
        }

        // Persist in background so stop() resolves immediately without blocking voice turn-taking on IndexedDB
        void dexieDb
          .saveAudioRecording({
            id: recordingId,
            userId,
            sessionId,
            audioBlob,
            mimeType,
            durationSeconds,
            isBookmarked: false,
          })
          .catch((err) => {
            console.warn('Background audio recording persistence failed:', err);
          });

        settled = true;
        resolve(result);
      };

      try {
        recorder.stop();
      } catch (err) {
        settleReject(err);
      }
    });
  }

  public pause(): void {
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      this.mediaRecorder.pause();
    }
  }

  public resume(): void {
    if (this.mediaRecorder && this.mediaRecorder.state === 'paused') {
      this.mediaRecorder.resume();
    }
  }

  public isRecording(): boolean {
    return this.mediaRecorder?.state === 'recording';
  }
}
