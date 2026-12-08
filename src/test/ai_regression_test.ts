import assert from 'node:assert/strict';
import {
  ResilientAIGateway,
  fetchGemini,
  formatLocationUnsupportedMessage,
  isLocationUnsupportedError,
  GEMINI_DIRECT_BASE_URL,
  GEMINI_PROXY_BASE_URL,
} from '../infrastructure/ai';
import { AIService, setPersonalApiKey, clearPersonalApiKey } from '../infrastructure/ai/AIService';
import { normalizeGeminiContents } from '../infrastructure/ai/normalizeGeminiContents';
import { CircuitBreaker } from '../infrastructure/security/CircuitBreaker';
import { IAIProviderStrategy } from '../infrastructure/ai/providers/IAIProviderStrategy';
import { GeminiProviderStrategy } from '../infrastructure/ai/providers/GeminiProviderStrategy';
import { GroqProviderStrategy } from '../infrastructure/ai/providers/GroqProviderStrategy';
import { OpenRouterProviderStrategy } from '../infrastructure/ai/providers/OpenRouterProviderStrategy';
import { GeminiStreamingService, SentenceTTSQueue } from '../infrastructure/ai/GeminiStreamingService';
import { PhoneticAlignmentEngine } from '../infrastructure/external/PhoneticAlignmentEngine';
import { DatamuseAdapter } from '../infrastructure/external/DatamuseAdapter';
import { FreeTranslateAdapter } from '../infrastructure/external/FreeTranslateAdapter';
import { IPAPhonetic } from '../domain/value-objects/IPAPhonetic';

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

  console.log('[SUCCESS] AI regression tests passed.');
}

main().catch((err) => {
  console.error('AI regression test failed:', err);
  process.exit(1);
});
