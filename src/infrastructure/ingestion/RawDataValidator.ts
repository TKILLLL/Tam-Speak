import { z } from 'zod';
import { InvalidRawDataError } from '../../domain/errors/DomainErrors';

export const rawQuestionSchema = z.object({
  id: z.string().optional(),
  category: z.enum(['ielts_part1', 'ielts_part2', 'ielts_part3', 'conversation', 'interview']),
  topic: z.string().min(2).max(150),
  part: z.number().int().min(1).max(3).optional(),
  questionText: z.string().min(5).max(1000),
  targetKeywords: z.array(z.string().min(1).max(50)).default([]),
  suggestedCollocations: z.array(z.string()).optional(),
  sampleBand8Response: z.string().optional(),
});

export const rawVocabularySchema = z.object({
  word: z.string().min(1).max(80),
  ipa: z.string().optional(),
  definitionEn: z.string().min(3).max(1000),
  definitionVi: z.string().max(1000).optional(),
  exampleSentence: z.string().max(1000).optional(),
  collocations: z.array(z.string()).default([]),
  synonyms: z.array(z.string()).default([]),
});

export const rawLexiconEntrySchema = z.object({
  word: z.string().min(1).max(80),
  ipa: z.string().min(1).max(80),
  syllables: z.array(z.string()).default([]),
  stressPattern: z.string().default(''),
});

export type RawQuestionInput = z.infer<typeof rawQuestionSchema>;
export type RawVocabularyInput = z.infer<typeof rawVocabularySchema>;
export type RawLexiconInput = z.infer<typeof rawLexiconEntrySchema>;

/**
 * RawDataValidator
 * AppSec validator and sanitizer for bulk-loaded external files (.json, .csv, .txt, .md).
 * Enforces:
 * - 5MB maximum file size (DoS prevention)
 * - Prototype Pollution defense
 * - CSV Injection / DDE Formula Injection neutralization (for CSV export)
 * - XSS sanitization (loop-stabilized tag/protocol neutralization without mangling benign text)
 */
export class RawDataValidator {
  public static readonly MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5MB

  /**
   * Asserts file size is a valid non-negative finite byte length within safety limits.
   */
  public static validateFileSize(byteLength: number): void {
    if (typeof byteLength !== 'number' || !Number.isFinite(byteLength) || byteLength < 0) {
      throw new InvalidRawDataError('Invalid file size.');
    }
    if (byteLength > RawDataValidator.MAX_FILE_SIZE_BYTES) {
      throw new InvalidRawDataError(
        `File size (${(byteLength / 1024 / 1024).toFixed(2)}MB) exceeds maximum allowed limit of 5MB.`
      );
    }
  }

  /**
   * Neutralizes CSV Formula Injection (DDE) when exporting cells to CSV/spreadsheets.
   * If cell text starts with '=', '+', '-', '@', '\t', or '\r', prepends single quote "'".
   */
  public static sanitizeCSVCell(cellValue: string): string {
    if (!cellValue || typeof cellValue !== 'string') return cellValue;

    const trimmed = cellValue.trim();
    if (/^[=+\-@\t\r]/.test(trimmed)) {
      return `'${trimmed}`;
    }
    return trimmed;
  }

  /**
   * Sanitizes string against XSS attack vectors using iterative loop stabilization
   * so nested payloads (e.g. `<scr<script>ipt>`) cannot survive a single pass,
   * while preserving benign text like `"reason=why"`.
   */
  public static sanitizeString(input: string): string {
    if (!input || typeof input !== 'string') return '';

    // Strip ASCII control characters (except \t, \n, \r) that can obfuscate URI schemes
    let sanitized = input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
    let previous = '';

    do {
      previous = sanitized;
      sanitized = sanitized
        .replace(/<\s*script\b[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, '')
        .replace(/<\s*\/?\s*(?:script|iframe|object|embed|svg|img|style|link|meta|base|form)\b[^>]*>/gi, '')
        .replace(/(?:javascript|vbscript)\s*:/gi, '')
        .replace(/data\s*:\s*text\/html/gi, '')
        .replace(/\bon[a-z]{2,}\s*=/gi, '');
    } while (sanitized !== previous);

    return sanitized;
  }

  /**
   * Recursively sanitizes JSON objects against Prototype Pollution (__proto__, constructor, prototype)
   * and XSS strings.
   */
  public static sanitizeObject<T>(obj: T): T {
    if (obj === null || obj === undefined) return obj;

    if (typeof obj === 'string') {
      return RawDataValidator.sanitizeString(obj) as unknown as T;
    }

    if (Array.isArray(obj)) {
      return obj.map((item) => RawDataValidator.sanitizeObject(item)) as unknown as T;
    }

    if (typeof obj === 'object') {
      const clean: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(obj)) {
        // Block Prototype Pollution
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          continue;
        }
        clean[key] = RawDataValidator.sanitizeObject(value);
      }
      return clean as T;
    }

    return obj;
  }

  /**
   * Validates array of questions against Zod schema after sanitization.
   */
  public static validateQuestionsBatch(rawBatch: unknown[]): RawQuestionInput[] {
    const validated: RawQuestionInput[] = [];

    for (let i = 0; i < rawBatch.length; i++) {
      const sanitized = RawDataValidator.sanitizeObject(rawBatch[i]);
      const result = rawQuestionSchema.safeParse(sanitized);
      if (!result.success) {
        throw new InvalidRawDataError(
          `Validation failed for question at index ${i}: ${result.error.issues.map((e) => e.message).join(', ')}`
        );
      }
      validated.push(result.data);
    }

    return validated;
  }

  /**
   * Validates array of vocabulary items against Zod schema after sanitization.
   */
  public static validateVocabularyBatch(rawBatch: unknown[]): RawVocabularyInput[] {
    const validated: RawVocabularyInput[] = [];

    for (let i = 0; i < rawBatch.length; i++) {
      const sanitized = RawDataValidator.sanitizeObject(rawBatch[i]);
      const result = rawVocabularySchema.safeParse(sanitized);
      if (!result.success) {
        throw new InvalidRawDataError(
          `Validation failed for vocabulary item at index ${i}: ${result.error.issues.map((e) => e.message).join(', ')}`
        );
      }
      validated.push(result.data);
    }

    return validated;
  }
}
