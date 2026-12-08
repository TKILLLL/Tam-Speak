/**
 * SensitiveDataRedactor - Zero-Trust AppSec Utility
 * Automatically masks sensitive tokens, API keys (Gemini, Groq, OpenRouter, OpenAI),
 * Bearer JWTs, URL query secrets, and passwords from logs, error stack traces, and console telemetry.
 */
export class SensitiveDataRedactor {
  // Regex patterns targeting standard AI provider API keys and sensitive tokens
  private static readonly SENSITIVE_PATTERNS: Array<{ name: string; regex: RegExp }> = [
    {
      name: 'Google Gemini API Key',
      regex: /AIza[0-9A-Za-z\-_]{30,40}/g,
    },
    {
      name: 'Google Gemini Express Key',
      regex: /AQ\.[0-9A-Za-z\-_]{40,60}/g,
    },
    {
      name: 'Groq API Key',
      regex: /gsk_[a-zA-Z0-9]{48,64}/g,
    },
    {
      name: 'OpenRouter API Key',
      regex: /sk-or-v1-[a-zA-Z0-9]{48,128}/g,
    },
    {
      name: 'OpenAI Project / Service Key',
      regex: /sk-(?:proj|svcacct|admin)-[a-zA-Z0-9_\-]{20,}/g,
    },
    {
      name: 'OpenAI API Key',
      regex: /sk-[a-zA-Z0-9]{48,51}/g,
    },
    {
      name: 'JWT Bearer Token',
      regex: /Bearer\s+eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/gi,
    },
    {
      name: 'General Bearer Token',
      regex: /Bearer\s+[a-zA-Z0-9_\-\.]{20,}/gi,
    },
    {
      name: 'URL Query Secret Parameter',
      regex: /([?&](?:api_?key|key|(?:access_|refresh_|id_|auth_)?token|(?:client_)?secret)=)([^&\s"']+)/gi,
    },
    {
      name: 'Password in JSON',
      regex: /"password"\s*:\s*"(?:[^"\\]|\\.)*"/gi,
    },
  ];

  private static isSensitiveFieldName(key: string): boolean {
    const lower = key.toLowerCase();
    if (
      lower === 'keywords' ||
      lower === 'targetkeywords' ||
      lower === 'target_keywords' ||
      lower === 'keyalias' ||
      lower === 'key_alias' ||
      lower === 'primarykey' ||
      lower === 'primary_key'
    ) {
      return false;
    }

    return (
      lower.includes('password') ||
      lower.includes('secret') ||
      lower.includes('authorization') ||
      lower.includes('token') ||
      lower === 'key' ||
      lower.includes('apikey') ||
      lower.includes('api_key') ||
      lower.endsWith('_key') ||
      lower.endsWith('-key') ||
      /Key$/.test(key)
    );
  }

  /**
   * Redacts sensitive substrings within any text input.
   * Retains the first 4 and last 3 characters for debugging identification while masking the rest.
   */
  public static redactString(input: string): string {
    if (!input || typeof input !== 'string') {
      return '';
    }

    let sanitized = input;

    for (const { name, regex } of SensitiveDataRedactor.SENSITIVE_PATTERNS) {
      sanitized = sanitized.replace(regex, (match, group1?: string) => {
        if (name === 'Password in JSON' || match.toLowerCase().startsWith('"password"')) {
          return '"password": "[REDACTED]"';
        }
        if (name === 'URL Query Secret Parameter' && typeof group1 === 'string') {
          return `${group1}[REDACTED]`;
        }
        if (/^bearer\s+/i.test(match)) {
          return 'Bearer [REDACTED_TOKEN]';
        }

        if (match.length <= 10) {
          return '***[REDACTED]***';
        }

        const prefix = match.slice(0, 4);
        const suffix = match.slice(-3);
        return `${prefix}...[REDACTED]...${suffix}`;
      });
    }

    return sanitized;
  }

  /**
   * Recursively traverses an object, stringifying or masking any sensitive properties.
   */
  public static redactObject<T>(obj: T, seen: WeakSet<object> = new WeakSet()): T {
    if (obj === null || obj === undefined) {
      return obj;
    }

    if (typeof obj === 'string') {
      return SensitiveDataRedactor.redactString(obj) as unknown as T;
    }

    if (typeof obj !== 'object') {
      return obj;
    }

    if (obj instanceof Date || obj instanceof RegExp || (typeof Blob !== 'undefined' && obj instanceof Blob)) {
      return obj;
    }

    if (seen.has(obj as object)) {
      return '[Circular]' as unknown as T;
    }
    seen.add(obj as object);

    if (Array.isArray(obj)) {
      return obj.map((item) => SensitiveDataRedactor.redactObject(item, seen)) as unknown as T;
    }

    if (obj instanceof Error) {
      const sanitizedError = new Error(SensitiveDataRedactor.redactString(obj.message));
      sanitizedError.name = obj.name;
      if (obj.stack) {
        sanitizedError.stack = SensitiveDataRedactor.redactString(obj.stack);
      }
      if ('cause' in obj && (obj as Error & { cause?: unknown }).cause !== undefined) {
        (sanitizedError as Error & { cause?: unknown }).cause = SensitiveDataRedactor.redactObject(
          (obj as Error & { cause?: unknown }).cause,
          seen
        );
      }
      return sanitizedError as unknown as T;
    }

    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      const lowerKey = key.toLowerCase();
      if (SensitiveDataRedactor.isSensitiveFieldName(key)) {
        if (typeof value === 'string') {
          if (lowerKey.includes('password') || lowerKey.includes('secret')) {
            result[key] = '***[REDACTED]***';
          } else {
            result[key] = SensitiveDataRedactor.redactString(value);
            if (result[key] === value) {
              if (value.length >= 16) {
                const prefix = value.slice(0, 4);
                const suffix = value.slice(-3);
                result[key] = `${prefix}...[REDACTED]...${suffix}`;
              } else if (value.length > 0) {
                result[key] = '***[REDACTED]***';
              }
            }
          }
        } else {
          result[key] = '[REDACTED_STRUCTURE]';
        }
      } else {
        result[key] = SensitiveDataRedactor.redactObject(value, seen);
      }
    }
    return result as T;
  }
}
