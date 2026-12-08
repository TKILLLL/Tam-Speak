/**
 * Low-latency Gemini voice reply helper.
 * Uses the Gemini SSE endpoint and forwards complete sentences as soon as they
 * arrive, so the caller can start TTS before the response finishes.
 */
import { normalizeGeminiContents } from './normalizeGeminiContents';
import { SensitiveDataRedactor } from '../security/SensitiveDataRedactor';
import { GEMINI_CHAT_MODEL_PRIORITY } from './GeminiModels';
import {
  fetchGemini,
  formatLocationUnsupportedMessage,
  isLocationUnsupportedError,
} from './geminiFetch';
export const GEMINI_VOICE_CONFIG = {
  model: GEMINI_CHAT_MODEL_PRIORITY[0],
  temperature: 0.6,
  topP: 0.85,
  topK: 40,
  maxOutputTokens: 120,
} as const;

export const GEMINI_VOICE_SYSTEM_INSTRUCTION = [
  'You are a friendly speaking partner in a voice conversation.',
  'Reply in 2 or 3 short sentences, no more than 40 words total.',
  'End with one natural question.',
  'Use plain text only. Never use Markdown, asterisks, headings, bullets, or list markers.',
].join(' ');

export function cleanVoiceText(text: string): string {
  return text
    .replace(/[\*#_`>\[\]{}|~]/g, '')
    .replace(/^\s*[-+•]\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Keeps an unfinished sentence in memory until punctuation, newline, or a long natural clause arrives. */
export class SentenceSplitter {
  private static readonly CLAUSE_FLUSH_MIN_CHARS = 55;
  private buffer = '';

  push(chunk: string): string[] {
    this.buffer += chunk;
    const ready: string[] = [];
    let start = 0;
    const boundary = /([.!?。！？\n]+(?=\s|$))|((?:[,;:](?=\s)|—(?=\s|[A-Za-z])))/g;
    for (const match of this.buffer.matchAll(boundary)) {
      const isSentenceBoundary = Boolean(match[1]);
      const end = (match.index ?? 0) + match[0].length;
      const candidate = cleanVoiceText(this.buffer.slice(start, end));
      if (!candidate) {
        if (isSentenceBoundary) start = end;
        continue;
      }
      if (isSentenceBoundary || candidate.length >= SentenceSplitter.CLAUSE_FLUSH_MIN_CHARS) {
        ready.push(candidate);
        start = end;
      }
    }
    this.buffer = this.buffer.slice(start);
    return ready;
  }

  flush(): string | null {
    const tail = cleanVoiceText(this.buffer);
    this.buffer = '';
    return tail || null;
  }
}

/** Serializes streamed sentences because the browser speech engine cancels an
 * active utterance when a new one is submitted. */
export class SentenceTTSQueue {
  private queue: string[] = [];
  private active = false;
  private generation = 0;

  constructor(
    private readonly speak: (text: string, done: () => void) => void,
    private readonly onDrained?: () => void
  ) {}

  enqueue(sentence: string): void {
    const cleaned = cleanVoiceText(sentence);
    if (!cleaned) return;
    this.queue.push(cleaned);
    this.drain();
  }

  clear(): void {
    this.generation += 1;
    this.queue = [];
    this.active = false;
  }

  private drain(): void {
    if (this.active) return;
    if (this.queue.length === 0) {
      this.onDrained?.();
      return;
    }
    this.active = true;
    const gen = this.generation;
    const next = this.queue.shift()!;
    const done = () => {
      if (this.generation !== gen) return;
      this.active = false;
      this.drain();
    };
    try {
      this.speak(next, done);
    } catch {
      done();
    }
  }
}

export class GeminiStreamingService {
  async streamReply(params: {
    apiKey: string;
    model?: string;
    history: Array<{ role: 'user' | 'model'; text: string }>;
    onSentence: (sentence: string) => void;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<string> {
    if (!params.apiKey.trim()) throw new Error('Gemini API key is required.');
    const primaryModel = params.model?.trim() || GEMINI_VOICE_CONFIG.model;
    const priorityIndex = (GEMINI_CHAT_MODEL_PRIORITY as readonly string[]).indexOf(primaryModel);
    const fallbackModel =
      priorityIndex >= 0 && GEMINI_CHAT_MODEL_PRIORITY.length > 1
        ? GEMINI_CHAT_MODEL_PRIORITY[(priorityIndex + 1) % GEMINI_CHAT_MODEL_PRIORITY.length]!
        : GEMINI_CHAT_MODEL_PRIORITY[0];
    const candidateModels = [...new Set([primaryModel, fallbackModel])].slice(0, 2);

    const contents = normalizeGeminiContents(params.history.map((turn) => ({
      role: turn.role,
      content: turn.text,
    })));
    const requestBody = JSON.stringify({
      contents,
      systemInstruction: { parts: [{ text: GEMINI_VOICE_SYSTEM_INSTRUCTION }] },
      generationConfig: {
        temperature: GEMINI_VOICE_CONFIG.temperature,
        topP: GEMINI_VOICE_CONFIG.topP,
        topK: GEMINI_VOICE_CONFIG.topK,
        maxOutputTokens: GEMINI_VOICE_CONFIG.maxOutputTokens,
      },
      // No tools are declared: search, code execution, and function calling are disabled.
    });

    const controller = new AbortController();
    const timeoutMs = params.timeoutMs ?? 30_000;
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (params.signal) {
      if (params.signal.aborted) {
        clearTimeout(timeoutId);
        controller.abort();
      } else {
        params.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    try {
      let response: Response | null = null;
      for (let attempt = 0; attempt < candidateModels.length; attempt++) {
        if (controller.signal.aborted) {
          const abortErr = new Error('The operation was aborted.');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        const model = candidateModels[attempt]!;
        const endpointPath = `models/${model}:streamGenerateContent?alt=sse`;
        const candidateResponse = await fetchGemini(endpointPath, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-goog-api-key': params.apiKey.trim() },
          body: requestBody,
          signal: controller.signal,
        });

        if (!candidateResponse.ok) {
          const detail = await candidateResponse.text().catch(() => '');
          if (
            (candidateResponse.status === 404 || candidateResponse.status === 503) &&
            attempt + 1 < candidateModels.length &&
            !controller.signal.aborted
          ) {
            continue;
          }
          if (isLocationUnsupportedError(candidateResponse.status, detail)) {
            const locationErr = new Error(formatLocationUnsupportedMessage());
            (locationErr as any).isFatalAuthOrClientError = true;
            throw locationErr;
          }
          const safeDetail = SensitiveDataRedactor.redactString(detail).slice(0, 240);
          throw new Error(`Gemini streaming request failed (${candidateResponse.status}): ${safeDetail}`);
        }

        response = candidateResponse;
        break;
      }

      if (!response || !response.body) throw new Error('Gemini did not return a streaming response body.');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const splitter = new SentenceSplitter();
      let pending = '';
      let fullText = '';
      let streamFinished = false;
      const emit = (delta: string) => {
        fullText += delta;
        for (const sentence of splitter.push(delta)) params.onSentence(sentence);
      };
      const processSseEvent = (eventText: string) => {
        const dataLines = eventText
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''));
        if (dataLines.length === 0) return;
        const data = dataLines.join('\n').trim();
        if (!data || data === '[DONE]') return;
        const payload = JSON.parse(data) as {
          error?: { message?: string };
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
        };
        if (payload.error?.message) {
          throw new Error(SensitiveDataRedactor.redactString(payload.error.message));
        }
        const delta = payload.candidates?.[0]?.content?.parts
          ?.filter((part) => !part.thought)
          .map((part) => part.text || '')
          .join('');
        if (delta) emit(delta);
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          pending += decoder.decode(value ?? new Uint8Array(), { stream: !done });
          const events = pending.split(/\r?\n\r?\n/);
          pending = events.pop() || '';
          for (const event of events) {
            processSseEvent(event);
          }
          if (done) {
            if (pending.trim().length > 0) {
              processSseEvent(pending);
              pending = '';
            }
            streamFinished = true;
            break;
          }
        }
      } finally {
        if (!streamFinished) {
          await reader.cancel().catch(() => {});
        }
        try {
          reader.releaseLock();
        } catch {
          // ignore if already released
        }
      }
      const tail = splitter.flush();
      if (tail) params.onSentence(tail);
      return cleanVoiceText(fullText);
    } finally {
      clearTimeout(timeoutId);
      if (params.signal) {
        params.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}
