import { UserStorageService } from '../security/UserStorageService';
import { SettingsStore } from '../security/SettingsStore';

export interface VoiceOption {
  id: string;
  name: string;
  lang: string;
  accent: 'US' | 'UK' | 'AU' | 'Other';
  voiceObject: SpeechSynthesisVoice;
}

export interface PersonaVoiceConfig {
  persona: string;
  mappedVoiceName: string;
  actualVoice: SpeechSynthesisVoice | null;
  accent: 'US' | 'UK' | 'AU';
  pitch: number;
  rate: number;
  previewSample: string;
}

/**
 * WebSpeechTTSEngine
 * Zero-Token, multi-voice Text-to-Speech using native Web Speech Synthesis.
 * Supports Smart Voice Mapping for Aoede (US), Charon (UK), and Kore (AU).
 * Handles asynchronous getVoices() across macOS, Windows, Chrome, Safari, and Edge.
 */
export class WebSpeechTTSEngine {
  private availableVoices: VoiceOption[] = [];
  private selectedVoice: SpeechSynthesisVoice | null = null;
  private isSpeaking = false;
  private activePersona: string = 'Aoede (US)';
  private activeUserId: string | null = null;
  private manualPersonaVoiceOverrides: Record<string, string> = {};
  private onVoicesLoadedCallbacks: Array<() => void> = [];
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private chunkWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private speechGeneration = 0;
  private voicesListenerAttached = false;
  private hasManualVoiceSelection = false;
  private inMemorySpeechRates = new Map<string, number>();
  private activeSpeech: { text: string; options?: Parameters<WebSpeechTTSEngine['speak']>[1] } | null = null;

  constructor() {
    this.loadSavedVoiceOverrides();
    this.preWarmVoices();
  }

  /**
   * Safely pre-warms SpeechSynthesis voices on initialization without throwing in restricted environments.
   */
  public preWarmVoices(): void {
    try {
      this.loadVoices();
    } catch {
      // Safe ignore in headless/restricted environments
    }
  }

  public getManualVoiceOverrides(): Record<string, string> {
    return { ...this.manualPersonaVoiceOverrides };
  }

  public loadSavedVoiceOverrides(userId?: string | null): void {
    if (userId !== undefined) {
      this.activeUserId = userId ?? null;
    }
    this.manualPersonaVoiceOverrides = UserStorageService.getUserVoiceOverrides(userId);
  }

  public resetOverrides(): void {
    this.manualPersonaVoiceOverrides = {};
    this.activeUserId = null;
    this.inMemorySpeechRates.clear();
  }

  private isSafariBrowser(): boolean {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent;
    return /Safari/i.test(ua) && !/Chrome|Chromium|Edg|OPR|CriOS|FxiOS|Android/i.test(ua);
  }

  private clearChunkWatchdog(): void {
    if (this.chunkWatchdogTimer) {
      clearTimeout(this.chunkWatchdogTimer);
      this.chunkWatchdogTimer = null;
    }
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();
    // Safari WebKit freezes or stutters when pause()/resume() is called mid-utterance
    if (this.isSafariBrowser()) return;

    let idleTicks = 0;
    this.keepAliveTimer = setInterval(() => {
      if (!this.isSpeaking || typeof window === 'undefined' || !window.speechSynthesis) {
        this.stopKeepAlive();
        return;
      }
      if (window.speechSynthesis.speaking) {
        idleTicks = 0;
        window.speechSynthesis.pause();
        window.speechSynthesis.resume();
      } else {
        idleTicks += 1;
        if (idleTicks >= 3) {
          this.stopKeepAlive();
        }
      }
    }, 7000);
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private loadVoices(): void {
    if (typeof window === 'undefined' || !window.speechSynthesis) return;

    const populate = () => {
      let rawVoices: SpeechSynthesisVoice[] = [];
      try {
        rawVoices = window.speechSynthesis.getVoices() || [];
      } catch {
        return;
      }
      if (!rawVoices || rawVoices.length === 0) return;

      const englishVoices = rawVoices.filter(
        (v) => typeof v.lang === 'string' && v.lang.toLowerCase().startsWith('en')
      );

      this.availableVoices = (englishVoices.length > 0 ? englishVoices : rawVoices).map((v, index) => {
        let accent: 'US' | 'UK' | 'AU' | 'Other' = 'Other';
        const lang = typeof v.lang === 'string' ? v.lang : '';
        const langUpper = lang.toUpperCase();
        if (langUpper.includes('US') || langUpper === 'EN_US') accent = 'US';
        else if (langUpper.includes('GB') || langUpper.includes('UK') || langUpper === 'EN_GB') accent = 'UK';
        else if (langUpper.includes('AU') || langUpper === 'EN_AU') accent = 'AU';

        return {
          id: `voice-${index}-${v.name}`,
          name: v.name,
          lang,
          accent,
          voiceObject: v,
        };
      });

      if (!this.hasManualVoiceSelection) {
        const personaConfig = this.getPersonaConfig(this.activePersona);
        if (personaConfig.actualVoice) {
          this.selectedVoice = personaConfig.actualVoice;
        }
      }

      // Notify any registered listeners that voices have loaded
      this.onVoicesLoadedCallbacks.forEach((cb) => {
        try {
          cb();
        } catch {
          // Safe ignore listener failure
        }
      });
    };

    populate();
    if (!this.voicesListenerAttached) {
      try {
        if (typeof window.speechSynthesis.addEventListener === 'function') {
          window.speechSynthesis.addEventListener('voiceschanged', populate);
          this.voicesListenerAttached = true;
        } else if (window.speechSynthesis.onvoiceschanged !== undefined) {
          window.speechSynthesis.onvoiceschanged = populate;
          this.voicesListenerAttached = true;
        }
      } catch {
        // Safe ignore in restricted environments
      }
    }
  }

  public subscribeVoicesLoaded(callback: () => void): () => void {
    this.onVoicesLoadedCallbacks.push(callback);
    // If voices already available, invoke immediately
    if (this.availableVoices.length > 0) {
      callback();
    }
    return () => {
      this.onVoicesLoadedCallbacks = this.onVoicesLoadedCallbacks.filter((cb) => cb !== callback);
    };
  }

  public getVoices(): VoiceOption[] {
    if (this.availableVoices.length === 0) {
      this.loadVoices();
    }
    return this.availableVoices;
  }

  /**
   * Smart Voice Mapper for Aoede (US), Charon (UK), Kore (AU)
   */
  public getPersonaConfig(persona: string): PersonaVoiceConfig {
    const voices = this.getVoices();
    const manualVoiceName = this.manualPersonaVoiceOverrides[persona];

    if (manualVoiceName) {
      const found = voices.find((v) => v.name === manualVoiceName);
      if (found) {
        return {
          persona,
          mappedVoiceName: found.name,
          actualVoice: found.voiceObject,
          accent: found.accent === 'Other' ? 'US' : found.accent,
          pitch: persona.includes('UK') ? 0.9 : persona.includes('AU') ? 1.1 : 1.05,
          rate: persona.includes('UK') ? 0.98 : persona.includes('AU') ? 1.02 : 1.0,
          previewSample: this.getPreviewSample(persona),
        };
      }
    }

    if (persona.includes('UK') || persona.toLowerCase().includes('charon')) {
      // Prioritize male UK voice (Google UK English Male, Microsoft George, Daniel, Arthur)
      const ukVoices = voices.filter((v) => v.accent === 'UK');
      const maleUkVoice = ukVoices.find((v) =>
        /male|george|daniel|arthur|oliver/i.test(v.name)
      ) || ukVoices[0] || voices.find((v) => /uk|gb/i.test(v.lang)) || voices[0];

      return {
        persona: 'Charon (UK)',
        mappedVoiceName: maleUkVoice?.name || 'Default British Voice',
        actualVoice: maleUkVoice?.voiceObject || null,
        accent: 'UK',
        pitch: 0.9,
        rate: 0.98,
        previewSample: "Greetings. I am Charon, your British IELTS examiner. We shall focus on your fluency, coherence, and lexical resource.",
      };
    }

    if (persona.includes('AU') || persona.toLowerCase().includes('kore')) {
      // Prioritize Australian voice (Karen, Catherine, Natasha, Google Australian)
      const auVoices = voices.filter((v) => v.accent === 'AU');
      const preferredAu = auVoices.find((v) =>
        /karen|catherine|natasha|australian/i.test(v.name)
      ) || auVoices[0] || voices[0];

      return {
        persona: 'Kore (AU)',
        mappedVoiceName: preferredAu?.name || 'Default Australian Voice',
        actualVoice: preferredAu?.voiceObject || null,
        accent: 'AU',
        pitch: 1.1,
        rate: 1.02,
        previewSample: "G'day! I am Kore, your Australian English conversation coach. Ready to speak naturally with confidence?",
      };
    }

    // Default: Aoede (US) - prioritize female US voice (Samantha, Jenny, Aria, Google US English, Zira)
    const usVoices = voices.filter((v) => v.accent === 'US');
    const femaleUsVoice = usVoices.find((v) =>
      /female|samantha|jenny|aria|victoria|zira|google us english/i.test(v.name)
    ) || usVoices[0] || voices[0];

    return {
      persona: 'Aoede (US)',
      mappedVoiceName: femaleUsVoice?.name || 'Default American Voice',
      actualVoice: femaleUsVoice?.voiceObject || null,
      accent: 'US',
      pitch: 1.05,
      rate: 1.0,
      previewSample: "Hello! I am Aoede, your American English pronunciation coach. Let's speak with natural clarity and confidence.",
    };
  }

  private getPreviewSample(persona: string): string {
    if (persona.includes('UK')) {
      return "Greetings. I am Charon, your British IELTS examiner. We shall focus on your fluency, coherence, and lexical resource.";
    }
    if (persona.includes('AU')) {
      return "G'day! I am Kore, your Australian English conversation coach. Ready to speak naturally with confidence?";
    }
    return "Hello! I am Aoede, your American English pronunciation coach. Let's speak with natural clarity and confidence.";
  }

  public setActivePersona(persona: string): void {
    this.activePersona = persona;
    this.hasManualVoiceSelection = false;
    const config = this.getPersonaConfig(persona);
    this.selectedVoice = config.actualVoice;
  }

  public setManualVoiceOverride(persona: string, voiceName: string, userId?: string | null): void {
    this.manualPersonaVoiceOverrides[persona] = voiceName;
    UserStorageService.setUserVoiceOverrides(this.manualPersonaVoiceOverrides, userId);
    if (this.activePersona === persona) {
      this.setActivePersona(persona);
    }
  }

  public previewVoice(
    persona: string,
    callbacks?: { onStart?: () => void; onEnd?: () => void; onError?: (err: Error) => void }
  ): void {
    const config = this.getPersonaConfig(persona);
    this.speak(config.previewSample, {
      voice: config.actualVoice || undefined,
      pitch: config.pitch,
      rate: config.rate,
      onStart: callbacks?.onStart,
      onEnd: callbacks?.onEnd,
      onError: callbacks?.onError,
    });
  }

  public setVoiceByAccent(accent: 'US' | 'UK' | 'AU'): void {
    const voice = this.availableVoices.find((v) => v.accent === accent);
    if (voice) {
      this.hasManualVoiceSelection = true;
      this.selectedVoice = voice.voiceObject;
    }
  }

  public setVoiceByName(voiceName: string): void {
    const voice = this.availableVoices.find((v) => v.name === voiceName);
    if (voice) {
      this.hasManualVoiceSelection = true;
      this.selectedVoice = voice.voiceObject;
    }
  }

  /**
   * Scales chunk watchdog timeout by chunkText.length / chosenRate so long sentences
   * at slow rates (e.g. 0.5x) are not prematurely cut off while preserving a 15s floor.
   */
  public static computeChunkWatchdogTimeoutMs(chunkLength: number, rate: number): number {
    const safeLength = Number.isFinite(chunkLength) && chunkLength > 0 ? chunkLength : 0;
    const safeRate = Number.isFinite(rate) && rate > 0 ? Math.max(0.1, rate) : 1.0;
    return Math.max(15_000, Math.min(180_000, Math.round((safeLength * 250) / safeRate)));
  }

  private static splitLongSentence(sentence: string, maxChars = 180): string[] {
    if (sentence.length <= maxChars) return [sentence];

    const clauses = sentence
      .split(/(?<=[,;:])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    if (clauses.length <= 1) return [sentence];

    const result: string[] = [];
    let buffer = '';
    for (const clause of clauses) {
      const candidate = buffer ? `${buffer} ${clause}` : clause;
      if (candidate.length <= maxChars) {
        buffer = candidate;
      } else {
        if (buffer) result.push(buffer);
        buffer = clause;
      }
    }
    if (buffer) result.push(buffer);
    return result.length > 0 ? result : [sentence];
  }

  /**
   * Cleans text before sending to SpeechSynthesisUtterance.
   * Strips markdown symbols (#, *, _, `, ~), IPA phonetics (/.../), and HTML tags
   * so the AI voice never reads aloud formatting syntax.
   */
  public static cleanTextForTTS(text: string): string {
    if (!text) return '';
    return text
      // Strip Markdown headings, bold, italics, strikethrough
      .replace(/#{1,6}\s+/g, '')
      .replace(/\*{1,3}(.*?)\*{1,3}/g, '$1')
      .replace(/_{1,3}(.*?)_{1,3}/g, '$1')
      .replace(/`{1,3}(.*?)(`{1,3}|$)/gs, '$1')
      .replace(/~~(.*?)~~/g, '$1')
      // Strip Markdown links [text](url) -> keep text
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      // Strip HTML tags
      .replace(/<[^>]+>/g, '')
      // Strip phonetic transcriptions inside slashes or brackets only when IPA symbols are present
      .replace(/(?<![\p{L}\p{N}])\/[^/\n]{1,30}\/(?![\p{L}\p{N}])/gu, (match) =>
        /[ˈˌːəæɑɒɔɪʊʌɜθðʃʒŋɾʔɡ]/.test(match) ? '' : match
      )
      .replace(/\[[^\]\n]{1,30}\]/g, (match) =>
        /[ˈˌːəæɑɒɔɪʊʌɜθðʃʒŋɾʔɡ]/.test(match) ? '' : match
      )
      // Strip Markdown bullet points at line starts
      .replace(/^\s*[-*•+]\s+/gm, '')
      // Strip leftover formatting symbols
      .replace(/[*_#`~|]/g, '')
      // Collapse whitespace
      .replace(/\s+/g, ' ')
      .trim();
  }

  public speak(
    text: string,
    options?: {
      rate?: number;
      pitch?: number;
      voice?: SpeechSynthesisVoice;
      userId?: string | null;
      onStart?: () => void;
      onEnd?: () => void;
      onError?: (err: Error) => void;
    }
  ): void {
    if (typeof window === 'undefined' || !window.speechSynthesis) {
      options?.onError?.(new Error('SpeechSynthesis is not supported in this browser.'));
      return;
    }

    this.stop();
    const generation = ++this.speechGeneration;

    const cleanText = WebSpeechTTSEngine.cleanTextForTTS(text);
    if (!cleanText) {
      options?.onEnd?.();
      return;
    }

    // Split long speech into sentence/clause chunks to circumvent the Chrome 15-second speech cutoff bug
    const sentences = cleanText
      .split(/(?<=[.!?\n])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .flatMap((s) => WebSpeechTTSEngine.splitLongSentence(s));

    const chunks = sentences.length > 0 ? sentences : [cleanText];
    const personaConfig = this.getPersonaConfig(this.activePersona);
    const chosenVoice = options?.voice || this.selectedVoice || personaConfig.actualVoice;
    const chosenPitch = options?.pitch ?? personaConfig.pitch;
    const effectiveUserId = options?.userId !== undefined ? options.userId : this.activeUserId;
    const savedRate = this.getSpeechRate(effectiveUserId);
    const chosenRate = Math.min(2, Math.max(0.1, (options?.rate ?? personaConfig.rate) * savedRate));
    this.activeSpeech = { text, options };

    let chunkIndex = 0;
    this.isSpeaking = true;
    this.startKeepAlive();
    options?.onStart?.();

    const finishSuccess = () => {
      if (generation !== this.speechGeneration) return;
      this.clearChunkWatchdog();
      this.isSpeaking = false;
      this.activeSpeech = null;
      this.stopKeepAlive();
      options?.onEnd?.();
    };

    const speakNextChunk = () => {
      if (generation !== this.speechGeneration) return;
      if (!this.isSpeaking || chunkIndex >= chunks.length) {
        finishSuccess();
        return;
      }

      const chunkText = chunks[chunkIndex]!;
      chunkIndex += 1;

      const utterance = new SpeechSynthesisUtterance(chunkText);
      utterance.voice = chosenVoice;
      utterance.pitch = chosenPitch;
      utterance.rate = chosenRate;

      let chunkSettled = false;

      // Safety watchdog in case browser drops onend/onerror silently
      this.clearChunkWatchdog();
      const timeoutMs = WebSpeechTTSEngine.computeChunkWatchdogTimeoutMs(chunkText.length, chosenRate);
      this.chunkWatchdogTimer = setTimeout(() => {
        if (chunkSettled || generation !== this.speechGeneration) return;
        chunkSettled = true;
        utterance.onend = null;
        utterance.onerror = null;
        try {
          if (window.speechSynthesis.speaking) {
            window.speechSynthesis.cancel();
          }
        } catch {
          // Safe ignore
        }
        speakNextChunk();
      }, timeoutMs);

      utterance.onend = () => {
        if (chunkSettled || generation !== this.speechGeneration) return;
        chunkSettled = true;
        this.clearChunkWatchdog();
        speakNextChunk();
      };

      utterance.onerror = (e) => {
        if (chunkSettled || generation !== this.speechGeneration) return;
        chunkSettled = true;
        this.clearChunkWatchdog();
        this.isSpeaking = false;
        this.activeSpeech = null;
        this.stopKeepAlive();
        if (e.error === 'interrupted' || e.error === 'canceled') {
          return;
        }
        options?.onError?.(new Error(`TTS Error: ${e.error}`));
      };

      try {
        if (window.speechSynthesis.paused) {
          window.speechSynthesis.resume();
        }
        window.speechSynthesis.speak(utterance);
      } catch (err) {
        if (chunkSettled || generation !== this.speechGeneration) return;
        chunkSettled = true;
        this.clearChunkWatchdog();
        this.isSpeaking = false;
        this.activeSpeech = null;
        this.stopKeepAlive();
        options?.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    };

    speakNextChunk();
  }

  public stop(): void {
    this.speechGeneration += 1;
    this.clearChunkWatchdog();
    this.stopKeepAlive();
    this.isSpeaking = false;
    this.activeSpeech = null;
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
  }

  /** Change the shared learner speed and replay the active utterance immediately. */
  public setSpeechRate(rate: number, userId?: string | null): number {
    const effectiveUserId = userId !== undefined ? userId : this.activeUserId;
    if (userId !== undefined) {
      this.activeUserId = userId ?? null;
    }
    const next = SettingsStore.clampSpeechRate(rate);
    const cacheKey = effectiveUserId && effectiveUserId.trim().length > 0 ? effectiveUserId.trim() : 'guest';
    this.inMemorySpeechRates.set(cacheKey, next);
    SettingsStore.setSpeechRate(next, effectiveUserId);
    const active = this.activeSpeech;
    if (active && this.isSpeaking) {
      this.stop();
      this.speak(active.text, { ...active.options, userId: effectiveUserId });
    }
    return next;
  }

  public getSpeechRate(userId?: string | null): number {
    const effectiveUserId = userId !== undefined ? userId : this.activeUserId;
    const cacheKey = effectiveUserId && effectiveUserId.trim().length > 0 ? effectiveUserId.trim() : 'guest';
    const inMemory = this.inMemorySpeechRates.get(cacheKey);
    if (inMemory !== undefined) {
      return inMemory;
    }
    return SettingsStore.getSpeechRate(effectiveUserId);
  }

  public isCurrentlySpeaking(): boolean {
    return this.isSpeaking;
  }
}
