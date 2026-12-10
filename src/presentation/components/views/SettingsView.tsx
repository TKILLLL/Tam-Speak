import React, { useState, useEffect, useRef } from 'react';
import {
  Volume2,
  Trash2,
  CheckCircle2,
  Cpu,
  Key,
  Eye,
  EyeOff,
  Zap,
  Save,
  Sparkles,
  Sliders,
  Loader2,
} from 'lucide-react';
import { useTamSpeakStore } from '../../store';
import { container } from '../../../di/DIContainer';
import { GEMINI_MODELS_FALLBACK_CHAIN, setPersonalApiKey, clearPersonalApiKey } from '../../../infrastructure/ai/AIService';
import { UserStorageService } from '../../../infrastructure/security/UserStorageService';
import { SensitiveDataRedactor } from '../../../infrastructure/security/SensitiveDataRedactor';
import { SettingsStore } from '../../../infrastructure/security/SettingsStore';

export const GEMINI_DIRECT_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
export const GEMINI_PROXY_MODELS_URL = '/api/gemini/models';

/**
 * Pings Google Gemini /models directly first, falling back to the Vercel proxy
 * only when the direct fetch fails with a non-AbortError network TypeError.
 */
export async function pingGeminiModelsEndpoint(
  apiKey: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<Response> {
  const requestInit: RequestInit = {
    headers: { 'X-goog-api-key': apiKey },
    signal,
  };
  try {
    return await fetchImpl(GEMINI_DIRECT_MODELS_URL, requestInit);
  } catch (directErr: any) {
    if (directErr?.name === 'AbortError' || !(directErr instanceof TypeError)) {
      throw directErr;
    }
    return await fetchImpl(GEMINI_PROXY_MODELS_URL, requestInit);
  }
}

/**
 * Formats non-OK responses from the Gemini API key check, surfacing a clear
 * Vietnamese explanation for Google's HTTP 400 geo-block error.
 */
export function formatGeminiTestErrorMessage(status: number, rawMsg: string): string {
  if (status === 400 && /user location is not supported/i.test(rawMsg)) {
    return 'Khu vực mạng / VPN hiện tại không được Google Gemini API hỗ trợ (lỗi vị trí địa lý, KHÔNG phải do API Key sai). Vui lòng tắt VPN bị chặn (như Hồng Kông) hoặc đổi sang mạng ở khu vực được hỗ trợ rồi thử lại.';
  }
  return `Lỗi (${status}): ${SensitiveDataRedactor.redactString(rawMsg)}`;
}

export const SettingsView: React.FC = () => {
  const userId = useTamSpeakStore((s) => s.user?.id || null);
  const activeAIVoice = useTamSpeakStore((s) => s.activeAIVoice);
  const setActiveAIVoice = useTamSpeakStore((s) => s.setActiveAIVoice);
  const activeAIProvider = useTamSpeakStore((s) => s.activeAIProvider);
  const setActiveAIProvider = useTamSpeakStore((s) => s.setActiveAIProvider);
  const feedbackLanguage = useTamSpeakStore((s) => s.feedbackLanguage);
  const setFeedbackLanguage = useTamSpeakStore((s) => s.setFeedbackLanguage);
  const practiceMode = useTamSpeakStore((s) => s.practiceMode);
  const setPracticeMode = useTamSpeakStore((s) => s.setPracticeMode);
  const targetLevel = useTamSpeakStore((s) => s.targetLevel);
  const setTargetLevel = useTamSpeakStore((s) => s.setTargetLevel);

  // 1. Google Gemini BYOK State
  const [geminiKey, setGeminiKey] = useState('');
  const [geminiModels, setGeminiModels] = useState<string[]>([...GEMINI_MODELS_FALLBACK_CHAIN]);
  const [showGeminiKey, setShowGeminiKey] = useState(false);
  const [geminiTestStatus, setGeminiTestStatus] = useState<{
    state: 'idle' | 'testing' | 'valid' | 'invalid';
    message?: string;
    pingMs?: number;
  }>({ state: 'idle' });

  // 2. TTS Voice List & Mapping State
  const [availableSystemVoices, setAvailableSystemVoices] = useState<
    Array<{ id: string; name: string; lang: string }>
  >([]);

  // 3. Vault & General Settings State
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [speechRate, setSpeechRate] = useState(1);
  const [customProperNouns, setCustomProperNouns] = useState('');
  const isMountedRef = useRef(true);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const testAbortControllerRef = useRef<AbortController | null>(null);

  const scheduleStatusClear = (delayMs = 3500) => {
    if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
    statusTimerRef.current = setTimeout(() => {
      statusTimerRef.current = null;
      if (isMountedRef.current) setStatusMessage(null);
    }, delayMs);
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
      if (savingTimerRef.current) clearTimeout(savingTimerRef.current);
      if (testAbortControllerRef.current) {
        testAbortControllerRef.current.abort();
        testAbortControllerRef.current = null;
      }
    };
  }, []);

  // Load existing settings from user-scoped storage on mount or user change
  useEffect(() => {
    let active = true;
    const currentUserId = userId;

    // Load unified settings bundle
    const savedBundle = UserStorageService.getUserSettings(currentUserId);
    if (savedBundle) {
      if (savedBundle.activeVoice) setActiveAIVoice(savedBundle.activeVoice);
      if (savedBundle.activeAIProvider) {
        setActiveAIProvider(savedBundle.activeAIProvider);
        container.aiGateway.setPreferredModel(savedBundle.activeAIProvider);
      }
      if (savedBundle.feedbackLanguage) setFeedbackLanguage(savedBundle.feedbackLanguage);
      if (savedBundle.practiceMode) setPracticeMode(savedBundle.practiceMode as any);
      if (savedBundle.targetLevel) setTargetLevel(savedBundle.targetLevel as any);
      setSpeechRate(SettingsStore.getSpeechRate(currentUserId));
      setCustomProperNouns((savedBundle.customProperNouns || []).join(', '));
    } else {
      setSpeechRate(SettingsStore.getSpeechRate(currentUserId));
      setCustomProperNouns('');
    }

    // Load Gemini API Key strictly for current user
    const savedGemini = UserStorageService.getUserPersonalApiKey(currentUserId);
    if (savedGemini && savedGemini.trim().length > 0) {
      setGeminiKey(savedGemini.trim());
      container.aiGateway.setPersonalKey?.('gemini', savedGemini.trim(), currentUserId);
      setPersonalApiKey(savedGemini.trim());
      void container.aiGateway
        .refreshAvailableModels(savedGemini.trim())
        .then((models) => {
          if (active && isMountedRef.current) {
            setGeminiModels(models);
            if (savedBundle?.activeAIProvider) {
              container.aiGateway.setPreferredModel(savedBundle.activeAIProvider);
            }
          }
        })
        .catch(() => {
          if (active && isMountedRef.current) {
            setGeminiModels([...GEMINI_MODELS_FALLBACK_CHAIN]);
          }
        });
    } else {
      setGeminiKey('');
      setGeminiModels([...GEMINI_MODELS_FALLBACK_CHAIN]);
    }

    return () => {
      active = false;
    };
  }, [userId, setActiveAIProvider, setActiveAIVoice, setFeedbackLanguage, setPracticeMode, setTargetLevel]);

  // Subscribe to system voices loaded event
  useEffect(() => {
    const updateVoices = () => {
      const voices = container.speechTTSEngine.getVoices();
      setAvailableSystemVoices(
        voices.map((v) => ({ id: v.id, name: v.name, lang: v.lang }))
      );
    };

    updateVoices();
    const unsubscribe = container.speechTTSEngine.subscribeVoicesLoaded(updateVoices);
    return () => unsubscribe();
  }, []);

  // --- Gemini API Key Handlers ---
  const handleTestGemini = async () => {
    const trimmedKey = geminiKey.trim();
    if (!trimmedKey) {
      setGeminiTestStatus({ state: 'invalid', message: 'Vui lòng nhập API Key trước khi kiểm tra.' });
      return;
    }

    if (testAbortControllerRef.current) {
      testAbortControllerRef.current.abort();
    }
    const controller = new AbortController();
    testAbortControllerRef.current = controller;
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    setGeminiTestStatus({ state: 'testing', message: 'Đang gửi ping kiểm tra đến Google Gemini API qua Header X-goog-api-key...' });
    try {
      const now = () =>
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
      const startedAt = now();
      const response = await pingGeminiModelsEndpoint(trimmedKey, controller.signal);
      const pingMs = Math.max(0, Math.round(now() - startedAt));

      if (!isMountedRef.current || controller.signal.aborted) return;

      if (response.ok) {
        const currentUserId = userId;
        UserStorageService.setUserPersonalApiKey(trimmedKey, currentUserId);
        container.aiGateway.setPersonalKey?.('gemini', trimmedKey, currentUserId);
        setPersonalApiKey(trimmedKey);

        setGeminiTestStatus({
          state: 'valid',
          message: `Valid API Key! Đã xác thực thành công (${pingMs} ms) và lưu vào Local Vault của bạn.`,
          pingMs,
        });
        setStatusMessage('Đã tự động lưu Google Gemini API Key cá nhân vào Local Vault của bạn!');
        const discovered = await container.aiGateway
          .refreshAvailableModels(trimmedKey)
          .catch(() => [...GEMINI_MODELS_FALLBACK_CHAIN]);
        if (isMountedRef.current) {
          setGeminiModels(discovered);
          scheduleStatusClear(3500);
        }
      } else {
        const errorData = await response.json().catch(() => ({}));
        const rawMsg = errorData?.error?.message || 'API Key không hợp lệ hoặc chưa được kích hoạt Generative Language API.';
        setGeminiTestStatus({
          state: 'invalid',
          message: formatGeminiTestErrorMessage(response.status, rawMsg),
          pingMs,
        });
      }
    } catch (err: any) {
      if (!isMountedRef.current) return;
      if (err?.name === 'AbortError') {
        setGeminiTestStatus({
          state: 'invalid',
          message: 'Hết thời gian chờ (8 giây) khi kiểm tra Gemini API. Vui lòng thử lại.',
        });
        return;
      }
      const safeErrorMsg = SensitiveDataRedactor.redactString(err?.message || 'Không thể ping đến Gemini API.');
      setGeminiTestStatus({
        state: 'invalid',
        message: `Lỗi kết nối mạng: ${safeErrorMsg}`,
      });
    } finally {
      clearTimeout(timeoutId);
      if (testAbortControllerRef.current === controller) {
        testAbortControllerRef.current = null;
      }
    }
  };

  const handleSaveAllSettings = () => {
    setIsSaving(true);
    try {
      const trimmedKey = geminiKey.trim();
      const currentUserId = userId;

      if (trimmedKey) {
        UserStorageService.setUserPersonalApiKey(trimmedKey, currentUserId);
        container.aiGateway.setPersonalKey?.('gemini', trimmedKey, currentUserId);
        setPersonalApiKey(trimmedKey);
      }

      const voiceOverrides = container.speechTTSEngine.getManualVoiceOverrides();
      UserStorageService.setUserVoiceOverrides(voiceOverrides, currentUserId);

      const clampedRate = SettingsStore.clampSpeechRate(speechRate);
      // Apply speech rate before saving full bundle so debounced setUserSettings is not overwritten
      container.speechTTSEngine.setSpeechRate(clampedRate, currentUserId);

      const settingsBundle = {
        activeVoice: activeAIVoice,
        activeAIProvider,
        feedbackLanguage,
        practiceMode,
        targetLevel,
        speechRate: clampedRate,
        customProperNouns: customProperNouns.split(',').map((word) => word.trim()).filter(Boolean),
      };

      UserStorageService.setUserSettings(settingsBundle, currentUserId);
      container.aiGateway.setPreferredModel(activeAIProvider);
      setStatusMessage('Đã lưu toàn bộ cấu hình cài đặt vào hồ sơ riêng của bạn thành công!');
      scheduleStatusClear(3500);
    } finally {
      if (savingTimerRef.current) clearTimeout(savingTimerRef.current);
      savingTimerRef.current = setTimeout(() => {
        savingTimerRef.current = null;
        if (isMountedRef.current) setIsSaving(false);
      }, 300);
    }
  };

  const handleClearGemini = () => {
    const currentUserId = userId;
    UserStorageService.clearUserPersonalApiKey(currentUserId);
    container.aiGateway.setPersonalKey?.('gemini', null, currentUserId);
    clearPersonalApiKey();
    setGeminiKey('');
    setGeminiModels([...GEMINI_MODELS_FALLBACK_CHAIN]);
    setGeminiTestStatus({ state: 'idle' });
    setStatusMessage('Đã xóa Gemini Key cá nhân. Hệ thống quay về hạn mức mặc định.');
    scheduleStatusClear(3500);
  };

  // --- Voice Handlers ---
  const handlePreviewVoice = (persona: string) => {
    container.speechTTSEngine.previewVoice(persona);
  };

  const handleSelectVoicePersona = (persona: string) => {
    setActiveAIVoice(persona);
    container.speechTTSEngine.setActivePersona(persona);
    container.speechTTSEngine.previewVoice(persona);
  };

  const handleVoiceOverrideChange = (persona: string, voiceName: string) => {
    const currentUserId = userId;
    container.speechTTSEngine.setManualVoiceOverride(persona, voiceName, currentUserId);
    setStatusMessage(`Đã gắn giọng "${voiceName}" cho persona ${persona}`);
    scheduleStatusClear(3000);
  };

  return (
    <div className="flex-1 p-3.5 sm:p-6 md:p-8 overflow-y-auto bg-slate-50 select-none pb-safe">
      <div className="max-w-3xl mx-auto space-y-4 sm:space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-lg sm:text-xl font-extrabold text-slate-900 tracking-tight flex items-center gap-2 flex-wrap">
              <span>Cài Đặt Hệ Thống & Giọng Nói</span>
              <span className="text-[10px] sm:text-[11px] bg-teal-100 text-teal-800 font-bold px-2 py-0.5 rounded-full">
                Google Gemini Native
              </span>
            </h2>
            <p className="text-xs text-slate-500 mt-1">
              Quản lý API Key cá nhân, tinh chỉnh giọng đọc phản xạ và chế độ học tập.
            </p>
          </div>

          <button
            type="button"
            onClick={handleSaveAllSettings}
            disabled={isSaving}
            className="flex items-center justify-center gap-2 px-5 py-2.5 rounded-2xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold shadow-md active-press transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer w-full sm:w-auto shrink-0"
          >
            {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            <span>{isSaving ? 'Đang Lưu...' : 'Lưu Toàn Bộ Cài Đặt'}</span>
          </button>
        </div>

        {statusMessage && (
          <div className="p-3.5 rounded-2xl bg-teal-50 border border-teal-200 text-teal-900 text-xs font-semibold flex items-center gap-2 animate-in fade-in">
            <CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0" />
            <span>{statusMessage}</span>
          </div>
        )}

        {/* ======================================================== */}
        {/* 1. PERSONAL API KEY CONFIGURATION (BYOK) - GOOGLE GEMINI */}
        {/* ======================================================== */}
        <div className="p-4 sm:p-6 rounded-2xl sm:rounded-3xl border-2 border-teal-200/90 bg-white shadow-md space-y-4 sm:space-y-5">
          <div className="flex items-start justify-between border-b border-slate-100 pb-3">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-teal-600 text-white flex items-center justify-center shadow-xs">
                <Key className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <span>Google Gemini API Key (Bring Your Own Key)</span>
                  <span className="text-[10px] bg-amber-100 text-amber-800 font-extrabold px-2 py-0.5 rounded-full">
                    Khuyên Dùng
                  </span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Hệ thống kết nối trực tiếp đến Google Generative Language API qua Header X-goog-api-key (Hỗ trợ mọi định dạng Key).
                </p>
              </div>
            </div>
          </div>

          <div className="space-y-3 p-4 rounded-2xl bg-slate-50 border border-slate-200/80">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-teal-600" />
                <label className="text-xs font-bold text-slate-800">
                  Gemini API Key cá nhân
                </label>
              </div>
              <a
                href="https://aistudio.google.com/app/apikey"
                target="_blank"
                rel="noreferrer"
                className="text-[11px] text-teal-700 font-bold hover:underline"
              >
                Lấy Key miễn phí tại Google AI Studio ↗
              </a>
            </div>

            <div className="relative">
              <input
                type={showGeminiKey ? 'text' : 'password'}
                value={geminiKey}
                onChange={(e) => {
                  const val = e.target.value;
                  setGeminiKey(val);
                  setGeminiTestStatus({ state: 'idle' });
                }}
                placeholder="Nhập Gemini API Key cá nhân của bạn (AIza... hoặc AQ.Ab8...)"
                className="w-full px-3.5 py-2.5 pr-10 rounded-xl border border-slate-300 font-mono text-xs focus:outline-hidden focus:ring-2 focus:ring-teal-500 bg-white"
              />
              <button
                type="button"
                onClick={() => setShowGeminiKey(!showGeminiKey)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                {showGeminiKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>

            {/* Test Status Feedback */}
            {geminiTestStatus.state !== 'idle' && (
              <div
                className={`text-[11px] font-semibold p-2.5 rounded-xl flex items-center justify-between gap-2 ${
                  geminiTestStatus.state === 'valid'
                    ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                    : geminiTestStatus.state === 'invalid'
                    ? 'bg-rose-50 text-rose-800 border border-rose-200'
                    : 'bg-teal-50 text-teal-800 border border-teal-200'
                }`}
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  {geminiTestStatus.state === 'testing' && <Zap className="w-3.5 h-3.5 animate-spin text-amber-500 shrink-0" />}
                  <span>{geminiTestStatus.message}</span>
                </div>
                {typeof geminiTestStatus.pingMs === 'number' && (
                  <span
                    className={`shrink-0 font-mono text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                      geminiTestStatus.pingMs < 800
                        ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                        : geminiTestStatus.pingMs < 2000
                        ? 'bg-amber-100 text-amber-800 border-amber-300'
                        : 'bg-rose-100 text-rose-800 border-rose-300'
                    }`}
                  >
                    Ping: {geminiTestStatus.pingMs} ms
                  </span>
                )}
              </div>
            )}

            {/* Actions */}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                onClick={handleTestGemini}
                disabled={geminiTestStatus.state === 'testing' || isSaving}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-xs font-semibold text-slate-700 transition-colors shadow-2xs disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {geminiTestStatus.state === 'testing' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-teal-600" />
                ) : (
                  <Zap className="w-3.5 h-3.5 text-amber-500" />
                )}
                <span>{geminiTestStatus.state === 'testing' ? 'Đang kiểm tra...' : 'Kiểm tra & Xác thực Key'}</span>
              </button>

              <button
                type="button"
                onClick={handleSaveAllSettings}
                disabled={isSaving}
                className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold transition-colors shadow-2xs disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {isSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                <span>{isSaving ? 'Đang Lưu...' : 'Lưu vào Local Vault'}</span>
              </button>

              {geminiKey && (
                <button
                  type="button"
                  onClick={handleClearGemini}
                  className="flex items-center gap-1 px-3 py-1.5 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold transition-colors ml-auto"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Xóa Key</span>
                </button>
              )}
            </div>
          </div>
        </div>

        {/* ======================================================== */}
        {/* 2. PRACTICE CONFIGURATION (MODE, CEFR, FEEDBACK LANGUAGE) */}
        {/* ======================================================== */}
        <div className="p-6 rounded-3xl border border-slate-200 bg-white shadow-xs space-y-4">
          <h3 className="text-sm font-bold text-slate-900">Tốc độ AI & Tên riêng đặc biệt</h3>
          <div>
            <label className="block text-[11px] font-bold text-slate-700 mb-1.5">Tốc độ giọng AI: {speechRate.toFixed(1)}x</label>
            <input type="range" min="0.5" max="1.5" step="0.1" value={speechRate} onChange={(e) => setSpeechRate(Number(e.target.value))} className="w-full accent-teal-600" />
          </div>
          <div>
            <label className="block text-[11px] font-bold text-slate-700 mb-1.5">Từ vựng / tên riêng của tôi</label>
            <input value={customProperNouns} onChange={(e) => setCustomProperNouns(e.target.value)} placeholder="Xiemeng, tên công ty, quê quán..." className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs" />
            <p className="mt-1 text-[10px] text-slate-400">Phân cách bằng dấu phẩy; được gửi cùng ngữ cảnh nhận diện audio.</p>
          </div>
        </div>

        <div className="p-6 rounded-3xl border border-slate-200 bg-white shadow-xs space-y-4">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-teal-50 text-teal-600 flex items-center justify-center">
                <Sliders className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">Chế Độ Luyện Tập & Trình Độ</h3>
                <p className="text-[11px] text-slate-500">
                  Cấu hình phương pháp luyện thi và mục tiêu CEFR.
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Practice Mode */}
            <div>
              <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                Chế độ luyện thi
              </label>
              <select
                value={practiceMode}
                onChange={(e) => setPracticeMode(e.target.value as any)}
                className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:ring-1 focus:ring-teal-500"
              >
                <option value="mock_test">Thi thử nghiêm ngặt (Mock Test)</option>
                <option value="coaching">Kèm cặp & Sửa lỗi chi tiết (Coaching)</option>
                <option value="free_roleplay">Trò chuyện tự do (Free Roleplay)</option>
              </select>
            </div>

            {/* Target Level */}
            <div>
              <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                Trình độ CEFR
              </label>
              <select
                value={targetLevel}
                onChange={(e) => setTargetLevel(e.target.value as any)}
                className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:ring-1 focus:ring-teal-500"
              >
                <option value="a2">A2 (Elementary)</option>
                <option value="b1">B1 (Intermediate)</option>
                <option value="b2">B2 (Upper-Intermediate)</option>
                <option value="c1">C1 (Advanced)</option>
                <option value="c2">C2 (Proficient / Mastery)</option>
              </select>
            </div>

            {/* Feedback Language */}
            <div>
              <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wider mb-1.5">
                Ngôn ngữ giải thích
              </label>
              <select
                value={feedbackLanguage}
                onChange={(e) => setFeedbackLanguage(e.target.value as any)}
                className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:ring-1 focus:ring-teal-500"
              >
                <option value="en_vn">Song ngữ Anh - Việt (Khuyên Dùng)</option>
                <option value="en_en">100% Tiếng Anh (Full Immersion)</option>
              </select>
            </div>
          </div>
        </div>

        {/* ======================================================== */}
        {/* 3. MULTI-VOICE & ACCENT SYNTHESIS WITH SMART MAPPER      */}
        {/* ======================================================== */}
        <div className="p-6 rounded-3xl border border-slate-200 bg-white shadow-xs space-y-4">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-teal-50 text-teal-600 flex items-center justify-center">
                <Volume2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">Giọng Đọc Phản Xạ (Multi-Voice Synthesis)</h3>
                <p className="text-[11px] text-slate-500">
                  Tự động ánh xạ thông minh (Smart Voice Mapper) sang giọng đọc chuẩn trên hệ điều hành.
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            {[
              {
                persona: 'Aoede (US)',
                displayName: 'Aoede (US)',
                accent: 'American English Accent',
                badge: 'Standard',
                pitchDesc: 'Pitch: 1.05 • Rate: 1.0',
              },
              {
                persona: 'Charon (UK)',
                displayName: 'Charon (UK)',
                accent: 'British Received Pronunciation',
                badge: 'BBC / IELTS',
                pitchDesc: 'Pitch: 0.90 • Rate: 0.98',
              },
              {
                persona: 'Kore (AU)',
                displayName: 'Kore (AU)',
                accent: 'Australian English Accent',
                badge: 'Natural AU',
                pitchDesc: 'Pitch: 1.10 • Rate: 1.02',
              },
            ].map((v) => {
              const personaConfig = container.speechTTSEngine.getPersonaConfig(v.persona);
              const isActive = activeAIVoice === v.persona;

              return (
                <div
                  key={v.persona}
                  onClick={() => handleSelectVoicePersona(v.persona)}
                  className={`p-4 rounded-2xl border transition-all flex flex-col justify-between cursor-pointer space-y-3 ${
                    isActive
                      ? 'border-teal-500 bg-teal-50/60 shadow-xs ring-2 ring-teal-500/20'
                      : 'border-slate-200 bg-slate-50 hover:border-slate-300'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <span className="font-bold text-slate-900">{v.displayName}</span>
                      <span className="text-[9px] bg-white border text-teal-800 font-bold px-2 py-0.5 rounded-full">
                        {v.badge}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500">{v.accent}</p>
                    <p className="text-[10px] text-slate-400 mt-0.5 font-mono">{v.pitchDesc}</p>

                    {/* Mapped System Voice Tag */}
                    <div className="mt-2.5 p-2 rounded-xl bg-white border border-slate-200 text-[10px]">
                      <span className="font-bold text-slate-500 block mb-0.5">Ánh xạ giọng OS:</span>
                      <span className="font-semibold text-teal-800 truncate block">
                        {personaConfig.mappedVoiceName}
                      </span>
                    </div>

                    {/* Manual OS Voice Dropdown Override */}
                    <div className="mt-2" onClick={(e) => e.stopPropagation()}>
                      <label className="text-[10px] font-bold text-slate-500 block mb-1">
                        Ghi đè bằng giọng OS:
                      </label>
                      <select
                        value={personaConfig.mappedVoiceName}
                        onChange={(e) => handleVoiceOverrideChange(v.persona, e.target.value)}
                        className="w-full bg-white border border-slate-200 rounded-lg p-1 text-[10px] text-slate-700 focus:ring-1 focus:ring-teal-500"
                      >
                        {availableSystemVoices.map((voice) => (
                          <option key={voice.id} value={voice.name}>
                            {voice.name} ({voice.lang})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* Preview Voice Button */}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handlePreviewVoice(v.persona);
                    }}
                    className="w-full py-2 px-3 rounded-xl bg-white border border-teal-200 hover:bg-teal-100/50 text-teal-800 font-bold text-xs flex items-center justify-center gap-1.5 transition-colors shadow-2xs"
                  >
                    <Volume2 className="w-3.5 h-3.5 text-teal-600" />
                    <span>Nghe Thử Giọng</span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* ======================================================== */}
        {/* 4. GEMINI FAILOVER CHAIN MONITOR                         */}
        {/* ======================================================== */}
        <div className="p-5 rounded-3xl border border-slate-200 bg-white shadow-xs space-y-3">
          <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
            <div className="w-8 h-8 rounded-xl bg-teal-50 text-teal-600 flex items-center justify-center">
              <Cpu className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900">Chuỗi Dự Phòng Tự Động (Gemini Failover Chain)</h3>
              <p className="text-[11px] text-slate-500">
                Hệ thống ưu tiên model đã chọn, sau đó fallback qua các model chat được API key của bạn hỗ trợ.
              </p>
            </div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            {geminiModels.map((model) => {
              const isSelected = activeAIProvider === model;
              return (
                <button
                  key={model}
                  type="button"
                  onClick={() => {
                    container.aiGateway.setPreferredModel(model);
                    setActiveAIProvider(model);
                  }}
                  className={`py-2 px-3 rounded-xl border text-xs font-mono font-medium transition-all truncate ${
                    isSelected
                      ? 'bg-teal-600 text-white border-teal-600 shadow-xs font-bold'
                      : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {model}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
