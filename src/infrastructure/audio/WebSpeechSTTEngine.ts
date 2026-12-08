import { VietnameseEntityPhoneticNormalizer } from './VietnameseEntityPhoneticNormalizer';

// SpeechRecognition interface declarations for cross-browser Web Speech API support

interface SpeechRecognitionAlternative {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResult {
  isFinal: boolean;
  length: number;
  item(index: number): SpeechRecognitionAlternative;
  [index: number]: SpeechRecognitionAlternative;
}

interface SpeechRecognitionResultList {
  length: number;
  item(index: number): SpeechRecognitionResult;
  [index: number]: SpeechRecognitionResult;
}

interface SpeechRecognitionEvent extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultList;
}

interface SpeechRecognitionErrorEvent extends Event {
  error: string;
  message?: string;
}

interface ISpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
}

interface SpeechRecognitionConstructor {
  new (): ISpeechRecognition;
}

/**
 * WebSpeechSTTEngine
 * Zero-Token, client-side Speech-to-Text using native Web Speech API.
 * Provides continuous transcript streaming, confidence tracking, and auto-restart resilience.
 */
export class WebSpeechSTTEngine {
  private recognition: ISpeechRecognition | null = null;
  private isListening = false;
  private committedTranscript = '';
  private finalTranscript = '';
  private interimTranscript = '';
  private activeCustomWords: string[] = [];
  private onTranscriptUpdateCallback?: (finalText: string, interimText: string) => void;
  private onErrorCallback?: (error: string) => void;
  private consecutiveEmptyRestarts = 0;

  private static readonly MAX_CONSECUTIVE_EMPTY_RESTARTS = 10;
  private static readonly FATAL_ERRORS = new Set([
    'not-allowed',
    'service-not-allowed',
    'audio-capture',
    'aborted',
    'language-not-supported',
  ]);

  constructor() {
    this.initRecognition();
  }

  private normalize(text: string): string {
    return this.activeCustomWords.length > 0
      ? VietnameseEntityPhoneticNormalizer.normalizeWithCustomVocabulary(text, this.activeCustomWords)
      : VietnameseEntityPhoneticNormalizer.normalizeTranscript(text);
  }

  public setCustomVocabulary(words: string[]): void {
    this.activeCustomWords = Array.isArray(words)
      ? words.filter((w) => typeof w === 'string' && w.trim().length > 0)
      : [];
  }

  private initRecognition(): void {
    if (typeof window === 'undefined') return;

    const SpeechRecognition =
      (window as unknown as { SpeechRecognition?: SpeechRecognitionConstructor }).SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: SpeechRecognitionConstructor }).webkitSpeechRecognition;

    if (!SpeechRecognition) {
      return;
    }

    this.recognition = new SpeechRecognition();
    this.recognition.continuous = true;
    this.recognition.interimResults = true;
    this.recognition.lang = 'en-US';

    this.recognition.onresult = (event: SpeechRecognitionEvent) => {
      if (!this.isListening) return;
      this.consecutiveEmptyRestarts = 0;

      let accumulatedFinal = '';
      let interim = '';

      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        if (result && result[0]) {
          const text = result[0].transcript;
          if (result.isFinal) {
            accumulatedFinal += `${text} `;
          } else {
            interim += text;
          }
        }
      }

      const combinedFinal = [this.committedTranscript, accumulatedFinal.trim()]
        .filter(Boolean)
        .join(' ');
      this.finalTranscript = this.normalize(combinedFinal);
      this.interimTranscript = this.normalize(interim.trim());
      if (this.onTranscriptUpdateCallback) {
        this.onTranscriptUpdateCallback(this.finalTranscript, this.interimTranscript);
      }
    };

    this.recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
      if (event.error === 'no-speech') {
        return; // Ignore normal silence timeouts
      }
      if (WebSpeechSTTEngine.FATAL_ERRORS.has(event.error)) {
        this.isListening = false;
      }
      if (this.onErrorCallback) {
        this.onErrorCallback(event.error);
      }
    };

    this.recognition.onend = () => {
      // Auto-restart if user has not explicitly stopped listening
      if (this.isListening && this.recognition) {
        if (this.consecutiveEmptyRestarts >= WebSpeechSTTEngine.MAX_CONSECUTIVE_EMPTY_RESTARTS) {
          this.isListening = false;
          return;
        }
        this.consecutiveEmptyRestarts += 1;
        this.committedTranscript = [this.finalTranscript, this.interimTranscript]
          .filter(Boolean)
          .join(' ')
          .trim();
        this.finalTranscript = this.committedTranscript;
        this.interimTranscript = '';
        try {
          this.recognition.start();
        } catch {
          this.isListening = false;
        }
      }
    };
  }

  public isSupported(): boolean {
    if (!this.recognition) {
      this.initRecognition();
    }
    return this.recognition !== null;
  }

  public start(callbacks: {
    onUpdate: (finalText: string, interimText: string) => void;
    onError?: (error: string) => void;
    customWords?: string[];
  }): void {
    if (!this.recognition) {
      this.initRecognition();
    }
    if (!this.recognition) {
      callbacks.onError?.('Speech recognition is not supported in this browser.');
      return;
    }

    if (this.isListening) {
      try {
        this.recognition.abort();
      } catch {
        // Safe ignore
      }
    }

    if (callbacks.customWords) {
      this.setCustomVocabulary(callbacks.customWords);
    }

    this.consecutiveEmptyRestarts = 0;
    this.committedTranscript = '';
    this.finalTranscript = '';
    this.interimTranscript = '';
    this.onTranscriptUpdateCallback = callbacks.onUpdate;
    this.onErrorCallback = callbacks.onError;
    this.isListening = true;

    try {
      this.recognition.start();
    } catch {
      // Already running
    }
  }

  public stop(): string {
    this.isListening = false;
    const completeText = this.normalize(
      [this.finalTranscript, this.interimTranscript].filter(Boolean).join(' ').trim()
    );
    this.onTranscriptUpdateCallback = undefined;
    this.onErrorCallback = undefined;
    this.committedTranscript = '';
    this.finalTranscript = '';
    this.interimTranscript = '';

    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // Safe ignore
      }
    }
    return completeText;
  }

  public abort(): void {
    this.isListening = false;
    this.onTranscriptUpdateCallback = undefined;
    this.onErrorCallback = undefined;
    this.committedTranscript = '';
    this.finalTranscript = '';
    this.interimTranscript = '';

    if (this.recognition) {
      try {
        this.recognition.abort();
      } catch {
        // Safe ignore
      }
    }
  }

  public setLanguage(lang: 'en-US' | 'en-GB' | 'en-AU'): void {
    if (this.recognition) {
      this.recognition.lang = lang;
    }
  }
}
