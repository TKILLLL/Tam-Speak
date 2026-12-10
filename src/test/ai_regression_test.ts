import assert from 'node:assert/strict';
import {
  ResilientAIGateway,
  fetchGemini,
  formatLocationUnsupportedMessage,
  isLocationUnsupportedError,
  GEMINI_DIRECT_BASE_URL,
  GEMINI_PROXY_BASE_URL,
  blobToBase64,
} from '../infrastructure/ai';
import { AIService, setPersonalApiKey, clearPersonalApiKey } from '../infrastructure/ai/AIService';
import {
  GEMINI_CHAT_MODEL_PRIORITY,
  getSharedDiscoveredModels,
  setSharedDiscoveredModels,
} from '../infrastructure/ai/GeminiModels';
import { normalizeGeminiContents } from '../infrastructure/ai/normalizeGeminiContents';
import { CircuitBreaker } from '../infrastructure/security/CircuitBreaker';
import { IAIProviderStrategy } from '../infrastructure/ai/providers/IAIProviderStrategy';
import { GeminiProviderStrategy } from '../infrastructure/ai/providers/GeminiProviderStrategy';
import { GroqProviderStrategy } from '../infrastructure/ai/providers/GroqProviderStrategy';
import { OpenRouterProviderStrategy } from '../infrastructure/ai/providers/OpenRouterProviderStrategy';
import {
  GeminiStreamingService,
  SentenceSplitter,
  SentenceTTSQueue,
} from '../infrastructure/ai/GeminiStreamingService';
import { PhoneticAlignmentEngine } from '../infrastructure/external/PhoneticAlignmentEngine';
import { DatamuseAdapter } from '../infrastructure/external/DatamuseAdapter';
import { FreeTranslateAdapter } from '../infrastructure/external/FreeTranslateAdapter';
import { UnifiedDictionaryGateway } from '../infrastructure/external/UnifiedDictionaryGateway';
import { IPAPhonetic } from '../domain/value-objects/IPAPhonetic';
import { useTamSpeakStore } from '../presentation/store';

async function main() {
  console.log('Testing audio payload normalization, transcript comparison, model fallback and cooldown...');

  // 1. normalizeGeminiContents: valid text+audio, audio-only without empty text part, empty inlineData filtered
  const normalized = normalizeGeminiContents([{
    role: 'user', content: 'draft', inlineData: { mimeType: 'audio/webm', data: 'AQID' },
  }]);
  assert.equal(normalized[0]?.parts.length, 2);
  assert.equal(normalized[0]?.parts[1]?.inlineData?.data, 'AQID');

  const audioOnly = normalizeGeminiContents([{
    role: 'user', content: '   ', inlineData: { mimeType: 'audio/webm;codecs=opus', data: 'AQID' },
  }]);
  assert.equal(audioOnly[0]?.parts.length, 1);
  assert.equal(audioOnly[0]?.parts[0]?.text, undefined);
  assert.equal(audioOnly[0]?.parts[0]?.inlineData?.mimeType, 'audio/webm');

  const emptyAudio = normalizeGeminiContents([{
    role: 'user', content: '', inlineData: { mimeType: 'audio/webm', data: '' },
  }]);
  assert.deepEqual(emptyAudio, [{ role: 'user', parts: [{ text: 'Hello' }] }]);

  // 2. GeminiStreamingService: alternation, multi-line SSE data, trailing frame without \n\n, reader cleanup on abort
  const streamingService = new GeminiStreamingService();
  const originalFetch = globalThis.fetch;
  let streamingRequest: { url: string; body: any } | null = null;
  globalThis.fetch = (async (input, init) => {
    streamingRequest = { url: String(input), body: JSON.parse(String(init?.body)) };
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"candidates":[{"content":{"parts":[{"text":"Hello."}]}}]}\n' +
            'data: \n\n'
          )
        );
        // Trailing event without final \n\n before EOF
        controller.enqueue(
          encoder.encode('data: {"candidates":[{"content":{"parts":[{"text":" How are you?"}]}}]}')
        );
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as typeof fetch;
  const streamedSentences: string[] = [];
  let streamedFull = '';
  try {
    streamedFull = await streamingService.streamReply({
      apiKey: 'test-key',
      model: 'gemini-test-model',
      history: [
        { role: 'model', text: 'Welcome.' },
        { role: 'user', text: 'I am learning English.' },
        { role: 'user', text: 'I am learning English.' },
      ],
      onSentence: (s) => streamedSentences.push(s),
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  const capturedRequest = streamingRequest as { url: string; body: any } | null;
  assert.equal(
    capturedRequest?.url,
    `${GEMINI_DIRECT_BASE_URL}/models/gemini-test-model:streamGenerateContent?alt=sse`,
    'GeminiStreamingService must call Google Gemini directly first',
  );
  assert.deepEqual(
    capturedRequest?.body.contents.map((turn: any) => turn.role),
    ['user', 'model', 'user'],
    'streaming contents must start with user and alternate roles',
  );
  assert.deepEqual(streamedSentences, ['Hello.', 'How are you?']);
  assert.equal(streamedFull, 'Hello. How are you?');

  // Verify reader.cancel() is invoked on parse failure / abort
  let readerCancelled = false;
  globalThis.fetch = (async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {invalid-json\n\n'));
      },
      cancel() {
        readerCancelled = true;
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    await assert.rejects(
      () =>
        streamingService.streamReply({
          apiKey: 'test-key',
          history: [{ role: 'user', text: 'Hi' }],
          onSentence: () => undefined,
        }),
    );
    assert.equal(readerCancelled, true, 'stream reader must be cancelled when parsing throws');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3. SentenceTTSQueue clear() & throw resilience
  const spoken: string[] = [];
  const pendingDoneCallbacks: Array<() => void> = [];
  const ttsQueue = new SentenceTTSQueue((text, done) => {
    spoken.push(text);
    if (text === 'Throw.') throw new Error('TTS failure');
    pendingDoneCallbacks.push(done);
  });
  ttsQueue.enqueue('Throw.');
  ttsQueue.enqueue('First.');
  ttsQueue.enqueue('Second.');
  assert.deepEqual(spoken, ['Throw.', 'First.']);
  ttsQueue.clear();
  pendingDoneCallbacks[0]?.(); // stale done callback after clear() must NOT advance queue
  assert.deepEqual(spoken, ['Throw.', 'First.']);

  // 4. AIService: 404 fallback must try consecutive model indices (not skip index 1) & reset cooldown on key change
  const aiSvc = new AIService();
  useTamSpeakStore.getState().setActiveAIProvider('gemini-3.5-flash-lite');
  setSharedDiscoveredModels([]);
  setPersonalApiKey('test-key-1');
  const requestedModels: string[] = [];
  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    const match = url.match(/models\/([^:]+):generateContent/);
    if (match?.[1]) requestedModels.push(match[1]);
    if (requestedModels.length === 1) {
      return new Response('not found', { status: 404 });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Fallback succeeded' }] } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    const reply = await aiSvc.generateContent({
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(reply, 'Fallback succeeded');
    assert.ok(
      requestedUrls[0]?.startsWith(`${GEMINI_DIRECT_BASE_URL}/models/`),
      'AIService must call Google Gemini directly first',
    );
    assert.ok(!requestedUrls[0]?.startsWith(GEMINI_PROXY_BASE_URL));
    assert.equal(requestedModels[0], 'gemini-3.5-flash-lite');
    assert.equal(requestedModels[1], 'gemini-3.1-flash-lite', 'must not skip index 1 on 404 failover');
  } finally {
    globalThis.fetch = originalFetch;
    clearPersonalApiKey();
    useTamSpeakStore.getState().setActiveAIProvider('gemini-3.5-flash-lite');
  }

  // 4b. AIService model selection priority: activeAIProvider -> shared discovered models -> fallback chain
  setPersonalApiKey('test-key-priority');
  setSharedDiscoveredModels(['gemini-2.5-flash']);
  useTamSpeakStore.getState().setActiveAIProvider('gemini-2.5-pro');
  const priorityOrderTried: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    const match = url.match(/models\/([^:]+):generateContent/);
    if (match?.[1]) priorityOrderTried.push(match[1]);
    if (priorityOrderTried.length === 1) {
      return new Response('not found', { status: 404 });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Discovered model succeeded' }] } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    const priorityReply = await aiSvc.generateContent({
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hello' }],
    });
    assert.equal(priorityReply, 'Discovered model succeeded');
    assert.deepEqual(
      priorityOrderTried,
      ['gemini-2.5-pro', 'gemini-2.5-flash'],
      'AIService must try activeAIProvider first, then shared discovered models before fallback chain',
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearPersonalApiKey();
    setSharedDiscoveredModels([]);
    useTamSpeakStore.getState().setActiveAIProvider('gemini-3.5-flash-lite');
  }

  // Empty Retry-After header must not parse as 0ms, and setPersonalApiKey resets rateLimitUntil
  setPersonalApiKey('test-key-2');
  globalThis.fetch = (async () =>
    new Response('rate limited', {
      status: 429,
      headers: { 'Retry-After': '   ' },
    })
  ) as typeof fetch;
  try {
    await assert.rejects(
      () => aiSvc.generateContent({ systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] }),
      /HTTP 429/,
    );
    // Switching key must clear transient rateLimitUntil
    setPersonalApiKey('test-key-3');
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"feedbackTransition":"Great","nextQuestion":"Why?","mistakes":null}' }] } }],
      }), { status: 200 })
    ) as typeof fetch;
    const examinerTurn = await aiSvc.generateExaminerTurn({
      topicTitle: 'Travel',
      currentQuestion: 'Do you travel?',
      userAnswer: 'Yes I do.',
      audioBlob: new Blob([], { type: 'audio/webm' }),
    });
    assert.deepEqual(examinerTurn.mistakes, []);
    assert.equal(examinerTurn.nextQuestion, 'Why?');
  } finally {
    globalThis.fetch = originalFetch;
    clearPersonalApiKey();
  }

  // 5. ResilientAIGateway: speaking output parsing, 429 fallback, HTTP 400 fatal stop, clearPersonalKeys wipes keyPools
  const gateway = new ResilientAIGateway({ geminiKeys: ['test-key'] });
  const parse = (gateway as any).parseSpeakingAIOutput.bind(gateway);
  const parsed = parse(JSON.stringify({
    heard: 'I live in Dong Nai.',
    intended: 'I live in Dong Nai.',
    friend_reply: 'That sounds lovely.',
  }), '', 'test-model');
  assert.equal(parsed.rawSttInput, 'I live in Dong Nai.');
  assert.equal(parsed.wasSttMisrecognized, false);
  const corrected = parse(JSON.stringify({
    heard: 'I go yesterday.', intended: 'I went yesterday.', friend_reply: 'Where did you go?'
  }), '', 'test-model');
  assert.equal(corrected.wasSttMisrecognized, true);

  gateway.clearPersonalKeys();
  assert.throws(() => (gateway as any).getActiveKey('gemini'), /Chưa cấu hình Gemini API Key/);
  gateway.setKeyPool('gemini', ['test-key']);

  const calls: string[] = [];
  const first: IAIProviderStrategy = {
    providerId: 'first', modelName: 'first',
    generateChatCompletion: async () => { calls.push('first'); throw new Error('HTTP 429 rate limited'); },
  };
  const second: IAIProviderStrategy = {
    providerId: 'second', modelName: 'second',
    generateChatCompletion: async () => { calls.push('second'); return '{"ok":true}'; },
  };
  gateway.registerStrategy(first);
  gateway.registerStrategy(second);
  const execute = (gateway as any).executeWithFallback.bind(gateway);
  await execute(['first', 'second'], 'system', [{ role: 'user', content: 'hello' }]);
  assert.deepEqual(calls, ['first', 'second']);

  // GeminiProviderStrategy HTTP 400 must be fatal and stop fallback immediately
  const gateway400 = new ResilientAIGateway({ geminiKeys: ['test-key'] });
  const geminiStrategy = new GeminiProviderStrategy('g400', 'gemini-test');
  gateway400.registerStrategy(geminiStrategy);
  let fallbackAfter400Called = false;
  gateway400.registerStrategy({
    providerId: 'after400',
    modelName: 'after400',
    generateChatCompletion: async () => { fallbackAfter400Called = true; return 'ok'; },
  });
  const execute400 = (gateway400 as any).executeWithFallback.bind(gateway400);
  globalThis.fetch = (async () => new Response('bad payload', { status: 400 })) as typeof fetch;
  try {
    await assert.rejects(() => execute400(['g400', 'after400'], 'sys', [{ role: 'user', content: 'hi' }]), /HTTP 400/);
    assert.equal(fallbackAfter400Called, false, 'HTTP 400 must stop fallback immediately');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Groq & OpenRouter reject audio-only inlineData payloads cleanly instead of sending raw inlineData
  const groq = new GroqProviderStrategy();
  const openrouter = new OpenRouterProviderStrategy();
  await assert.rejects(
    () => groq.generateChatCompletion({
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: '', inlineData: { mimeType: 'audio/webm', data: 'AQID' } }],
      apiKey: 'gsk_test',
    }),
    /inline audio/i,
  );
  await assert.rejects(
    () => openrouter.generateChatCompletion({
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: '', inlineData: { mimeType: 'audio/webm', data: 'AQID' } }],
      apiKey: 'sk-or-test',
    }),
    /inline audio/i,
  );

  // 6. PhoneticAlignmentEngine & external adapters
  const affricateDropped = PhoneticAlignmentEngine.alignPhonetics(
    IPAPhonetic.create('/wɑːtʃ/'),
    IPAPhonetic.create('/wɑː/'),
  );
  assert.equal(affricateDropped.errorType, 'missing_ending_sound');
  assert.ok(affricateDropped.detailedAnalysis.includes('/tʃ/'));

  const finalConsonantSub = PhoneticAlignmentEngine.alignPhonetics(
    IPAPhonetic.create('/bæt/'),
    IPAPhonetic.create('/bæd/'),
  );
  assert.equal(finalConsonantSub.errorType, 'substitution', 'consonant substitution must not be misclassified as missing_ending_sound');

  const dotIndependentStress = PhoneticAlignmentEngine.alignPhonetics(
    IPAPhonetic.create('/ˌʌndərˈstænd/'),
    IPAPhonetic.create('/ˌʌn.dərˈstænd/'),
  );
  assert.equal(dotIndependentStress.isCorrect, true);

  const vowelShift = PhoneticAlignmentEngine.alignPhonetics(
    IPAPhonetic.create('/bɛd/'),
    IPAPhonetic.create('/bæd/'),
  );
  assert.equal(vowelShift.errorType, 'wrong_vowel');

  const omittedCluster = PhoneticAlignmentEngine.alignPhonetics(
    IPAPhonetic.create('/strɪkt/'),
    IPAPhonetic.create('/srɪkt/'),
  );
  assert.equal(omittedCluster.errorType, 'omission');

  // FreeTranslateAdapter ignores MyMemory HTTP 200 rate-limit warning banners
  const translateAdapter = new FreeTranslateAdapter();
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes('translate.googleapis.com')) {
      return new Response('', { status: 503 });
    }
    return new Response(JSON.stringify({
      responseStatus: 429,
      responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY.' },
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const translated = await translateAdapter.translateText('hello world');
    assert.equal(translated, 'hello world');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // DatamuseAdapter keeps fulfilled results when the sibling request fails
  const datamuse = new DatamuseAdapter();
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes('rel_bga')) {
      return new Response('', { status: 500 });
    }
    return new Response(JSON.stringify([{ word: 'make', score: 900 }]), { status: 200 });
  }) as typeof fetch;
  try {
    const collocations = await datamuse.getCollocations('decision');
    assert.deepEqual(collocations, [{ phrase: 'make decision', score: 900 }]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const breaker = new CircuitBreaker('cooldown-test', {
    failureThreshold: 1, recoveryTimeoutMs: 5, halfOpenSuccessThreshold: 1,
  });
  breaker.recordFailure();
  assert.equal(breaker.isAvailable(), false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(breaker.isAvailable(), true);

  // 7. geminiFetch: direct-first, TypeError-only browser fallback, and HTTP 400 location-unsupported handling
  assert.equal(isLocationUnsupportedError(400, 'User location is not supported for the API use.'), true);
  assert.equal(isLocationUnsupportedError(400, 'Invalid JSON payload'), false);
  assert.equal(isLocationUnsupportedError(403, 'User location is not supported for the API use.'), false);

  const originalWindow = (globalThis as any).window;
  const hasOwnWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');

  // 7a. Without window (non-browser), TypeError must NOT fall back to /api/gemini
  let fetchCalls: string[] = [];
  globalThis.fetch = (async (input) => {
    fetchCalls.push(String(input));
    throw new TypeError('Failed to fetch');
  }) as typeof fetch;
  try {
    await assert.rejects(() => fetchGemini('models/gemini-test:generateContent', { method: 'POST' }), TypeError);
    assert.deepEqual(fetchCalls, [`${GEMINI_DIRECT_BASE_URL}/models/gemini-test:generateContent`]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 7b. In browser http(s) context, TypeError falls back to /api/gemini/..., but AbortError and HTTP 400 never do
  try {
    (globalThis as any).window = { location: { origin: 'https://tamspeak.vercel.app' } };

    fetchCalls = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      fetchCalls.push(url);
      if (url.startsWith(GEMINI_DIRECT_BASE_URL)) {
        throw new TypeError('NetworkError when attempting to fetch resource.');
      }
      return new Response('proxied ok', { status: 200 });
    }) as typeof fetch;
    const proxiedResp = await fetchGemini('/models/gemini-test:generateContent', { method: 'POST' });
    assert.equal(proxiedResp.status, 200);
    assert.deepEqual(fetchCalls, [
      `${GEMINI_DIRECT_BASE_URL}/models/gemini-test:generateContent`,
      `${GEMINI_PROXY_BASE_URL}/models/gemini-test:generateContent`,
    ]);

    // AbortError must never fall back to /api/gemini
    fetchCalls = [];
    globalThis.fetch = (async (input) => {
      fetchCalls.push(String(input));
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }) as typeof fetch;
    await assert.rejects(
      () => fetchGemini('models/gemini-test:generateContent', { method: 'POST' }),
      (err: Error) => err.name === 'AbortError',
    );
    assert.deepEqual(fetchCalls, [`${GEMINI_DIRECT_BASE_URL}/models/gemini-test:generateContent`]);

    // HTTP 400 must never fall back to /api/gemini
    fetchCalls = [];
    globalThis.fetch = (async (input) => {
      fetchCalls.push(String(input));
      return new Response('User location is not supported for the API use.', { status: 400 });
    }) as typeof fetch;
    const direct400 = await fetchGemini('models/gemini-test:generateContent', { method: 'POST' });
    assert.equal(direct400.status, 400);
    assert.deepEqual(fetchCalls, [`${GEMINI_DIRECT_BASE_URL}/models/gemini-test:generateContent`]);
  } finally {
    globalThis.fetch = originalFetch;
    if (hasOwnWindow) {
      (globalThis as any).window = originalWindow;
    } else {
      delete (globalThis as any).window;
    }
  }

  // 7c. HTTP 400 "User location is not supported" returns formatLocationUnsupportedMessage() across services
  const expectedLocationMsg = formatLocationUnsupportedMessage();
  const location400Payload = JSON.stringify({
    error: { code: 400, message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' },
  });

  setPersonalApiKey('test-key-geo');
  globalThis.fetch = (async () => new Response(location400Payload, { status: 400 })) as typeof fetch;
  try {
    await assert.rejects(
      () => aiSvc.generateContent({ systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] }),
      (err: any) => err?.message === expectedLocationMsg && err?.isFatalAuthOrClientError === true,
    );
    await assert.rejects(
      () => streamingService.streamReply({
        apiKey: 'test-key-geo',
        history: [{ role: 'user', text: 'Hi' }],
        onSentence: () => undefined,
      }),
      (err: any) => err?.message === expectedLocationMsg && err?.isFatalAuthOrClientError === true,
    );
    await assert.rejects(
      () => geminiStrategy.generateChatCompletion({
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        apiKey: 'test-key-geo',
      }),
      (err: any) => err?.message === expectedLocationMsg && err?.isFatalAuthOrClientError === true,
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearPersonalApiKey();
  }

  // 8. Streaming default model, pre-stream 404/503 fallback & SentenceSplitter clause splitting
  const defaultStreamModels: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    const match = url.match(/models\/([^:]+):streamGenerateContent/);
    if (match?.[1]) defaultStreamModels.push(match[1]);
    if (defaultStreamModels.length === 1) {
      return new Response('model missing', { status: 404 });
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('data: {"candidates":[{"content":{"parts":[{"text":"Stream recovered."}]}}]}\n\n')
        );
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    const streamed = await streamingService.streamReply({
      apiKey: 'test-key-stream',
      history: [{ role: 'user', text: 'Hello' }],
      onSentence: () => undefined,
    });
    assert.equal(streamed, 'Stream recovered.');
    assert.deepEqual(
      defaultStreamModels,
      [GEMINI_CHAT_MODEL_PRIORITY[0], GEMINI_CHAT_MODEL_PRIORITY[1]],
      'streamReply must default to GEMINI_CHAT_MODEL_PRIORITY[0] and fall back to next on pre-stream 404',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Pre-stream 503 fallback capped at 2 attempts
  const stream503Models: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    const match = url.match(/models\/([^:]+):streamGenerateContent/);
    if (match?.[1]) stream503Models.push(match[1]);
    return new Response('overloaded', { status: 503 });
  }) as typeof fetch;
  try {
    await assert.rejects(
      () =>
        streamingService.streamReply({
          apiKey: 'test-key-stream-503',
          model: GEMINI_CHAT_MODEL_PRIORITY[0],
          history: [{ role: 'user', text: 'Hello' }],
          onSentence: () => undefined,
        }),
      /\(503\)/,
    );
    assert.equal(stream503Models.length, 2, 'streamReply 404/503 fallback must be capped at 2 attempts');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // SentenceSplitter clause splitting: flushes natural clauses >= 55 chars while preserving short sentences & numbers
  const splitter = new SentenceSplitter();
  assert.deepEqual(splitter.push('Well, how are you? '), ['Well, how are you?']);
  assert.deepEqual(splitter.push('There are 1,000,000 stars here. '), ['There are 1,000,000 stars here.']);
  const clauseOut = splitter.push(
    'I love exploring vibrant night markets across Southeast Asia, especially when traveling with friends.'
  );
  assert.deepEqual(clauseOut, [
    'I love exploring vibrant night markets across Southeast Asia,',
    'especially when traveling with friends.',
  ]);
  assert.equal(splitter.flush(), null);

  // 9. ResilientAIGateway.refreshAvailableModels: per-key in-flight dedup + 10-minute TTL cache + shared models
  const discoveryGateway = new ResilientAIGateway({ geminiKeys: ['key-discover-1'] });
  let listModelsCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes('/models?')) {
      listModelsCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-live-2.5-flash', supportedGenerationMethods: ['bidiGenerateContent'] },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    const [d1, d2] = await Promise.all([
      discoveryGateway.refreshAvailableModels('key-discover-1'),
      discoveryGateway.refreshAvailableModels('key-discover-1'),
    ]);
    const d3 = await discoveryGateway.refreshAvailableModels('key-discover-1');
    assert.equal(listModelsCalls, 1, 'refreshAvailableModels must deduplicate concurrent calls and serve 10m TTL cache');
    assert.deepEqual(d1, ['gemini-2.5-flash', 'gemini-2.5-pro']);
    assert.deepEqual(d2, d1);
    assert.deepEqual(d3, d1);
    assert.deepEqual(discoveryGateway.getDiscoveredModels(), ['gemini-2.5-flash', 'gemini-2.5-pro']);
    assert.deepEqual(getSharedDiscoveredModels(), ['gemini-2.5-flash', 'gemini-2.5-pro']);

    // Different key uses independent cache entry
    await discoveryGateway.refreshAvailableModels('key-discover-2');
    assert.equal(listModelsCalls, 2);
  } finally {
    discoveryGateway.clearPersonalKeys();
    globalThis.fetch = originalFetch;
  }

  // 10. AIService.generateVocabHints: in-flight deduplication + per-caller AbortSignal + shared blobToBase64
  setPersonalApiKey('test-key-vocab');
  let vocabFetchCount = 0;
  globalThis.fetch = (async (_input, init) => {
    vocabFetchCount += 1;
    await new Promise((resolve) => setTimeout(resolve, 15));
    if (init?.signal?.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    return new Response(JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              activeKeywords: [{ word: 'sustainable', ipa: '/səˈsteɪnəbl/', band: '8.0', meaningVi: 'ben vung', example: 'Sustainable energy matters.' }],
              collocations: [{ phrase: 'renewable energy', meaningVi: 'nang luong tai tao', example: 'We invest in renewable energy.' }],
              idioms: [{ idiom: 'a breath of fresh air', ipa: '/ə breθ əv freʃ eər/', meaningEn: 'something refreshing', meaningVi: 'lan gio moi', example: 'The park is a breath of fresh air.' }],
            }),
          }],
        },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    const abortA = new AbortController();
    const promiseA = aiSvc.generateVocabHints('Environment', 'How can we reduce pollution?', abortA.signal);
    const promiseB = aiSvc.generateVocabHints('Environment', 'How can we reduce pollution?');
    abortA.abort();
    await assert.rejects(() => promiseA, (err: Error) => err.name === 'AbortError');
    const hintsB = await promiseB;
    const hintsCached = await aiSvc.generateVocabHints('Environment', 'How can we reduce pollution?');
    assert.equal(vocabFetchCount, 1, 'generateVocabHints must deduplicate concurrent calls and hit cache afterwards');
    assert.equal(hintsB.activeKeywords[0]?.word, 'sustainable');
    assert.equal(hintsCached.activeKeywords[0]?.word, 'sustainable');
  } finally {
    globalThis.fetch = originalFetch;
    clearPersonalApiKey();
  }

  // Shared blobToBase64 utility works cleanly across runtimes
  const encodedAudio = await blobToBase64(new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' }));
  assert.equal(encodedAudio, 'AQID');

  // 11. AIService.generateExaminerTurn maxOutputTokens=500 & evaluatePlacementTest fatal error propagation
  setPersonalApiKey('test-key-placement');
  let capturedExaminerMaxTokens: number | undefined;
  globalThis.fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    capturedExaminerMaxTokens = body?.generationConfig?.maxOutputTokens;
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"feedbackTransition":"Nice","nextQuestion":"Why?"}' }] } }],
    }), { status: 200 });
  }) as typeof fetch;
  try {
    await aiSvc.generateExaminerTurn({
      topicTitle: 'Books',
      currentQuestion: 'Do you read?',
      userAnswer: 'Yes, daily.',
    });
    assert.equal(capturedExaminerMaxTokens, 500, 'generateExaminerTurn must cap maxOutputTokens at 500');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Bad API key (401) and geo-block (400) must rethrow in evaluatePlacementTest instead of fake Band 6.0
  globalThis.fetch = (async () => new Response('unauthorized', { status: 401 })) as typeof fetch;
  try {
    await assert.rejects(
      () => aiSvc.evaluatePlacementTest([{ question: 'Q1', answer: 'A1' }]),
      (err: any) => err?.isFatalAuthOrClientError === true,
      'evaluatePlacementTest must rethrow HTTP 401 fatal auth error',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  globalThis.fetch = (async () => new Response(location400Payload, { status: 400 })) as typeof fetch;
  try {
    await assert.rejects(
      () => aiSvc.evaluatePlacementTest([{ question: 'Q1', answer: 'A1' }]),
      (err: any) => err?.message === expectedLocationMsg && err?.isFatalAuthOrClientError === true,
      'evaluatePlacementTest must rethrow HTTP 400 geo-block error',
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearPersonalApiKey();
  }

  // 12. UnifiedDictionaryGateway: bounded LRU cache + in-flight dedup & failure non-caching
  const dictGateway = new UnifiedDictionaryGateway();
  let dictCalls = 0;
  let datamuseCalls = 0;
  let gtxCalls = 0;
  let ltCalls = 0;
  let failTransientCalls = true;

  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes('api.dictionaryapi.dev')) {
      dictCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(JSON.stringify([{
        word: 'eloquent',
        phonetic: '/ˈel.ə.kwənt/',
        meanings: [{ partOfSpeech: 'adjective', definitions: [{ definition: 'Fluent and persuasive.' }], synonyms: ['articulate'], antonyms: [] }],
      }]), { status: 200 });
    }
    if (url.includes('api.datamuse.com')) {
      datamuseCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(JSON.stringify([{ word: 'fluent', score: 850 }]), { status: 200 });
    }
    if (url.includes('translate.googleapis.com')) {
      gtxCalls += 1;
      if (failTransientCalls) {
        return new Response('', { status: 503 });
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(JSON.stringify([[['xin chao', 'hello']]]), { status: 200 });
    }
    if (url.includes('api.mymemory.translated.net')) {
      return new Response('', { status: 503 });
    }
    if (url.includes('api.languagetool.org')) {
      ltCalls += 1;
      if (failTransientCalls) {
        return new Response('', { status: 500 });
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(JSON.stringify({
        matches: [{ message: 'Use goes', offset: 4, length: 2, replacements: [{ value: 'goes' }], rule: { id: 'GRAMMAR' } }],
      }), { status: 200 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
  try {
    const [w1, w2] = await Promise.all([
      dictGateway.lookupWord('Eloquent'),
      dictGateway.lookupWord('eloquent'),
    ]);
    const w3 = await dictGateway.lookupWord('eloquent');
    assert.equal(dictCalls, 1, 'lookupWord must deduplicate concurrent requests and hit LRU cache');
    assert.equal(w1?.word, 'eloquent');
    assert.equal(w2?.word, 'eloquent');
    assert.equal(w3?.word, 'eloquent');

    const [c1, c2] = await Promise.all([
      dictGateway.getCollocations('speech'),
      dictGateway.getCollocations('speech'),
    ]);
    const c3 = await dictGateway.getCollocations('speech');
    assert.equal(datamuseCalls, 2, 'getCollocations must make only 1 followers+predecessors pair for concurrent+cached calls');
    assert.ok(c1.length > 0 && c2.length === c1.length && c3.length === c1.length);

    // Transient failures must NOT poison translate/grammar caches
    const failedTx = await dictGateway.translateText('hello', 'en', 'vi');
    assert.equal(failedTx, 'hello');
    const failedLt = await dictGateway.checkGrammar('She go home.');
    assert.deepEqual(failedLt, []);

    failTransientCalls = false;
    const [tx1, tx2] = await Promise.all([
      dictGateway.translateText('hello', 'en', 'vi'),
      dictGateway.translateText('hello', 'en', 'vi'),
    ]);
    const tx3 = await dictGateway.translateText('hello', 'en', 'vi');
    assert.equal(tx1, 'xin chao');
    assert.equal(tx2, 'xin chao');
    assert.equal(tx3, 'xin chao');
    assert.equal(gtxCalls, 2, 'translateText must retry after transient failure and then deduplicate/cache success');

    const [g1, g2] = await Promise.all([
      dictGateway.checkGrammar('She go home.'),
      dictGateway.checkGrammar('She go home.'),
    ]);
    const g3 = await dictGateway.checkGrammar('She go home.');
    assert.equal(g1.length, 1);
    assert.equal(g2.length, 1);
    assert.equal(g3.length, 1);
    assert.equal(ltCalls, 2, 'checkGrammar must retry after transient failure and then deduplicate/cache success');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 13. ResilientAIGateway.transcribeAudio() calls user-selected activeAIProvider first
  {
    const sttGateway = new ResilientAIGateway({ geminiKeys: ['test-key-stt'] });
    useTamSpeakStore.getState().setActiveAIProvider('gemini-3.5-flash-lite');
    const sttModelsCalled: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      const match = url.match(/models\/([^:]+):generateContent/);
      if (match?.[1]) sttModelsCalled.push(match[1]);
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Hello from flash lite' }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const transcript = await sttGateway.transcribeAudio(
        new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' }),
        'IELTS Speaking Part 1',
      );
      assert.equal(transcript, 'Hello from flash lite');
      assert.deepEqual(
        sttModelsCalled,
        ['gemini-3.5-flash-lite'],
        'transcribeAudio must call user-selected activeAIProvider first instead of hardcoded gemini-3.8-flash',
      );
    } finally {
      sttGateway.clearPersonalKeys();
      globalThis.fetch = originalFetch;
      useTamSpeakStore.getState().setActiveAIProvider('gemini-3.5-flash-lite');
    }
  }

  // 14. AIService.generateVocabHints() normalizes numeric band, missing ipa/example, snake_case fields & maxOutputTokens >= 1500
  {
    setPersonalApiKey('test-key-vocab-norm');
    useTamSpeakStore.getState().setActiveAIProvider('gemini-3.5-flash-lite');
    let capturedVocabMaxTokens = 0;
    globalThis.fetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      capturedVocabMaxTokens = body?.generationConfig?.maxOutputTokens ?? 0;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      active_keywords: [
                        { word: 'ubiquitous', band: 8.0, meaning_vi: 'pho bien khap noi' },
                      ],
                      collocations: [
                        { phrase: 'digital literacy', meaning_vi: 'ky nang so' },
                      ],
                      idioms: [
                        { idiom: 'cutting edge', meaning_en: 'very modern', meaning_vi: 'tien tien nhat' },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const normalizedHints = await aiSvc.generateVocabHints(
        'Technology',
        'How has technology changed education?',
      );
      assert.ok(
        capturedVocabMaxTokens >= 1500,
        `generateVocabHints must send maxOutputTokens >= 1500 (got ${capturedVocabMaxTokens})`,
      );
      assert.equal(normalizedHints.activeKeywords.length, 1);
      assert.equal(normalizedHints.activeKeywords[0]?.word, 'ubiquitous');
      assert.equal(normalizedHints.activeKeywords[0]?.band, '8.0');
      assert.equal(normalizedHints.activeKeywords[0]?.ipa, '');
      assert.equal(normalizedHints.activeKeywords[0]?.example, '');
      assert.equal(normalizedHints.activeKeywords[0]?.meaningVi, 'pho bien khap noi');
      assert.equal(normalizedHints.collocations[0]?.phrase, 'digital literacy');
      assert.equal(normalizedHints.collocations[0]?.meaningVi, 'ky nang so');
      assert.equal(normalizedHints.idioms[0]?.idiom, 'cutting edge');
      assert.equal(normalizedHints.idioms[0]?.meaningEn, 'very modern');
      assert.equal(normalizedHints.idioms[0]?.meaningVi, 'tien tien nhat');
    } finally {
      globalThis.fetch = originalFetch;
      clearPersonalApiKey();
    }
  }

  // 15. AIService.generateContent() fails over on internal timeout (with >= 4s remaining) but never retries external abort
  {
    setPersonalApiKey('test-key-timeout-failover');
    setSharedDiscoveredModels([]);
    useTamSpeakStore.getState().setActiveAIProvider('gemini-3.5-flash-lite');
    const timeoutModelsTried: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const match = url.match(/models\/([^:]+):generateContent/);
      if (match?.[1]) timeoutModelsTried.push(match[1]);
      if (timeoutModelsTried.length === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          };
          if (init?.signal?.aborted) {
            onAbort();
          } else {
            init?.signal?.addEventListener('abort', onAbort, { once: true });
          }
        });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Recovered after timeout' }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const failoverReply = await aiSvc.generateContent({
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        timeoutMs: 60,
        overallTimeoutMs: 5_000,
      });
      assert.equal(failoverReply, 'Recovered after timeout');
      assert.deepEqual(
        timeoutModelsTried,
        ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
        'Internal timeout with >= 4s remaining must fail over to candidate model #2',
      );
    } finally {
      globalThis.fetch = originalFetch;
      clearPersonalApiKey();
      useTamSpeakStore.getState().setActiveAIProvider('gemini-3.5-flash-lite');
    }

    // External signal.abort() must abort immediately without retrying
    setPersonalApiKey('test-key-external-abort');
    useTamSpeakStore.getState().setActiveAIProvider('gemini-3.5-flash-lite');
    const externalAbortModelsTried: string[] = [];
    const externalController = new AbortController();
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const match = url.match(/models\/([^:]+):generateContent/);
      if (match?.[1]) externalAbortModelsTried.push(match[1]);
      return await new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          const abortErr = new Error('The operation was aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        };
        if (init?.signal?.aborted) {
          onAbort();
        } else {
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        }
        setTimeout(() => externalController.abort(), 15);
      });
    }) as typeof fetch;
    try {
      await assert.rejects(
        () =>
          aiSvc.generateContent({
            systemPrompt: 'sys',
            messages: [{ role: 'user', content: 'hi' }],
            timeoutMs: 5_000,
            overallTimeoutMs: 10_000,
            signal: externalController.signal,
          }),
        (err: Error) => err.name === 'AbortError',
      );
      assert.deepEqual(
        externalAbortModelsTried,
        ['gemini-3.5-flash-lite'],
        'External signal.abort() must abort immediately without retrying another model',
      );
    } finally {
      globalThis.fetch = originalFetch;
      clearPersonalApiKey();
      useTamSpeakStore.getState().setActiveAIProvider('gemini-3.5-flash-lite');
    }
  }

  console.log('[SUCCESS] AI regression tests passed.');
}

main().catch((err) => {
  console.error('AI regression test failed:', err);
  process.exit(1);
});
