export const GEMINI_DIRECT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_PROXY_BASE_URL = '/api/gemini';

function normalizeGeminiPath(path: string): string {
  return path.replace(/^\/+/, '');
}

export function buildGeminiDirectUrl(path: string): string {
  const normalizedPath = normalizeGeminiPath(path);
  return normalizedPath
    ? `${GEMINI_DIRECT_BASE_URL}/${normalizedPath}`
    : GEMINI_DIRECT_BASE_URL;
}

export function isLocationUnsupportedError(status: number, body: string): boolean {
  return status === 400 && /user location is not supported/i.test(body);
}

export function formatLocationUnsupportedMessage(): string {
  return (
    'Google Gemini API không hỗ trợ khu vực mạng hiện tại (HTTP 400: User location is not supported). ' +
    'Đây không phải lỗi sai API Key — hãy tắt VPN/proxy qua Hong Kong hoặc khu vực bị hạn chế, ' +
    'hoặc chuyển sang khu vực được hỗ trợ như Việt Nam, Mỹ, Singapore, Nhật Bản rồi thử lại.'
  );
}

function canFallbackToProxy(): boolean {
  return (
    typeof window !== 'undefined' &&
    /^https?:/i.test(window.location?.origin || '')
  );
}

/**
 * Calls Google Gemini directly first to bypass Vercel Edge geo-blocked PoPs (e.g. hkg1),
 * falling back to the same-origin `/api/gemini` proxy only on browser network/CORS TypeErrors.
 */
export async function fetchGemini(path: string, init: RequestInit = {}): Promise<Response> {
  const normalizedPath = normalizeGeminiPath(path);
  try {
    return await fetch(buildGeminiDirectUrl(normalizedPath), init);
  } catch (err: unknown) {
    const isAbortError =
      (err as { name?: string } | null)?.name === 'AbortError' ||
      Boolean(init?.signal?.aborted);
    if (err instanceof TypeError && !isAbortError && canFallbackToProxy()) {
      const proxyUrl = normalizedPath
        ? `${GEMINI_PROXY_BASE_URL}/${normalizedPath}`
        : GEMINI_PROXY_BASE_URL;
      return fetch(proxyUrl, init);
    }
    throw err;
  }
}
