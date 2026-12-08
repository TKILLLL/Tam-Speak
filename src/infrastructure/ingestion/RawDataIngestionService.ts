import {
  dexieDb,
  RawQuestionRecord,
  OfflineDictionaryRecord,
  CustomVocabularyRecord,
} from '../database/dexie/TamSpeakDexieDatabase';
import {
  RawDataValidator,
  RawQuestionInput,
  RawVocabularyInput,
  RawLexiconInput,
  rawQuestionSchema,
  rawLexiconEntrySchema,
} from './RawDataValidator';
import { InvalidRawDataError } from '../../domain/errors/DomainErrors';

export interface IngestionResult {
  successCount: number;
  errorCount: number;
  errors: string[];
}

/**
 * RawDataIngestionService
 * Production-grade ingestion engine for external learning data (.json, .csv, .txt, .md).
 * Ingests:
 * 1. Question Banks (IELTS Part 1/2/3, Roleplays, Interviews) -> IndexedDB rawQuestions
 * 2. CMUdict Offline IPA Lexicon -> IndexedDB offlineDictionary (0ms, 0-token IPA lookup)
 * 3. Custom Vocabulary Lists -> IndexedDB customVocabulary (+ offlineDictionary when IPA present)
 */
export class RawDataIngestionService {
  private static readonly LEXICON_CHUNK_SIZE = 1000;

  private normalizeTextInput(content: string, emptyMessage: string): string {
    if (typeof content !== 'string') {
      throw new InvalidRawDataError(emptyMessage);
    }
    return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  }

  /**
   * Ingests Question Bank data from JSON string.
   */
  public async ingestQuestionsFromJSON(jsonString: string): Promise<IngestionResult> {
    const normalizedJson = this.normalizeTextInput(jsonString, 'Expected JSON string input.');
    RawDataValidator.validateFileSize(new Blob([normalizedJson]).size);

    let parsed: unknown;
    try {
      parsed = JSON.parse(normalizedJson);
    } catch {
      throw new InvalidRawDataError('Failed to parse input as valid JSON.');
    }

    if (!Array.isArray(parsed)) {
      throw new InvalidRawDataError('Expected JSON array of question objects.');
    }

    const validatedList = RawDataValidator.validateQuestionsBatch(parsed);
    const now = Date.now();
    const records: RawQuestionRecord[] = validatedList.map((item, index) => ({
      id: item.id ?? `q-${now}-${index}`,
      category: item.category,
      topic: item.topic,
      part: item.part,
      questionText: item.questionText,
      targetKeywords: item.targetKeywords,
      suggestedCollocations: item.suggestedCollocations,
      sampleBand8Response: item.sampleBand8Response,
      createdAt: new Date(),
    }));

    if (records.length > 0) {
      await dexieDb.rawQuestions.bulkPut(records);
    }

    return {
      successCount: records.length,
      errorCount: 0,
      errors: [],
    };
  }

  /**
   * Ingests Question Bank from CSV text.
   * CSV Header Expected: category,topic,part,questionText,targetKeywords
   * Validates per-row so invalid rows are reported in `errors` without discarding valid rows.
   */
  public async ingestQuestionsFromCSV(csvContent: string): Promise<IngestionResult> {
    const normalizedCsv = this.normalizeTextInput(csvContent, 'Expected CSV string input.');
    RawDataValidator.validateFileSize(new Blob([normalizedCsv]).size);

    const rows = this.parseCSVRows(normalizedCsv);
    if (rows.length < 2) {
      throw new InvalidRawDataError('CSV must contain a header row and at least one data row.');
    }

    const header = rows[0]!.map((h) => h.trim().toLowerCase());
    const catIdx = header.indexOf('category');
    const topicIdx = header.indexOf('topic');
    const partIdx = header.indexOf('part');
    const questionIdx = header.indexOf('questiontext');
    const keywordsIdx = header.indexOf('targetkeywords');

    if (catIdx === -1 || topicIdx === -1 || questionIdx === -1) {
      throw new InvalidRawDataError('CSV header must contain "category", "topic", and "questionText" columns.');
    }

    const validatedList: RawQuestionInput[] = [];
    const errors: string[] = [];

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.length === 0 || (row.length === 1 && row[0]?.trim() === '')) continue;

      const category = RawDataValidator.sanitizeString(row[catIdx] ?? '').trim();
      const topic = RawDataValidator.sanitizeString(row[topicIdx] ?? '').trim();
      const rawPart = partIdx !== -1 && row[partIdx] ? parseInt(row[partIdx]!.trim(), 10) : undefined;
      const questionText = RawDataValidator.sanitizeString(row[questionIdx] ?? '').trim();
      const rawKeywords = keywordsIdx !== -1 && row[keywordsIdx] ? row[keywordsIdx]!.split(';') : [];
      const targetKeywords = rawKeywords
        .map((k) => RawDataValidator.sanitizeString(k).trim())
        .filter(Boolean);

      const candidate = RawDataValidator.sanitizeObject({
        category,
        topic,
        part: rawPart !== undefined && !Number.isNaN(rawPart) ? rawPart : undefined,
        questionText,
        targetKeywords,
      });

      const parsed = rawQuestionSchema.safeParse(candidate);
      if (parsed.success) {
        validatedList.push(parsed.data);
      } else {
        errors.push(`Row ${i}: ${parsed.error.issues.map((e) => e.message).join(', ')}`);
      }
    }

    const now = Date.now();
    const records: RawQuestionRecord[] = validatedList.map((item, index) => ({
      id: item.id ?? `q-csv-${now}-${index}`,
      category: item.category,
      topic: item.topic,
      part: item.part,
      questionText: item.questionText,
      targetKeywords: item.targetKeywords,
      suggestedCollocations: item.suggestedCollocations,
      sampleBand8Response: item.sampleBand8Response,
      createdAt: new Date(),
    }));

    if (records.length > 0) {
      await dexieDb.rawQuestions.bulkPut(records);
    }

    return {
      successCount: records.length,
      errorCount: errors.length,
      errors,
    };
  }

  /**
   * Ingests Question Bank from Markdown text.
   * Recognizes:
   * ## Topic Name
   * - Question text [keyword1, keyword2]
   */
  public async ingestQuestionsFromMarkdown(
    markdownContent: string,
    defaultCategory: 'ielts_part1' | 'ielts_part2' | 'ielts_part3' | 'conversation' = 'ielts_part1'
  ): Promise<IngestionResult> {
    const normalizedMd = this.normalizeTextInput(
      markdownContent,
      'Expected Markdown string input.'
    );
    RawDataValidator.validateFileSize(new Blob([normalizedMd]).size);

    const lines = normalizedMd.split('\n');
    let currentTopic = 'General Speaking';
    const batch: RawQuestionInput[] = [];
    const defaultPart =
      defaultCategory === 'ielts_part1'
        ? 1
        : defaultCategory === 'ielts_part2'
          ? 2
          : defaultCategory === 'ielts_part3'
            ? 3
            : undefined;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (line.startsWith('#')) {
        const heading = RawDataValidator.sanitizeString(line.replace(/^#+\s*/, '').trim());
        if (heading.length >= 2) {
          currentTopic = heading;
        }
      } else if (line.startsWith('-') || line.startsWith('*') || /^\d+\./.test(line)) {
        let questionText = line.replace(/^(?:[-*]|\d+\.)\s*/, '').trim();
        const keywords: string[] = [];

        // Check for bracketed keywords e.g. "Do you like travel? [journey, vacation]"
        const matchKeywords = questionText.match(/\[(.*?)\]$/);
        if (matchKeywords && matchKeywords[1]) {
          keywords.push(...matchKeywords[1].split(',').map((k) => k.trim()).filter(Boolean));
          questionText = questionText.replace(/\[(.*?)\]$/, '').trim();
        }

        if (questionText.length >= 5) {
          batch.push({
            category: defaultCategory,
            topic: currentTopic,
            part: defaultPart,
            questionText: RawDataValidator.sanitizeString(questionText),
            targetKeywords: keywords.map(RawDataValidator.sanitizeString).filter(Boolean),
          });
        }
      }
    }

    const validatedList = RawDataValidator.validateQuestionsBatch(batch);
    const now = Date.now();
    const records: RawQuestionRecord[] = validatedList.map((item, index) => ({
      id: `q-md-${now}-${index}`,
      category: item.category,
      topic: item.topic,
      part: item.part,
      questionText: item.questionText,
      targetKeywords: item.targetKeywords,
      createdAt: new Date(),
    }));

    if (records.length > 0) {
      await dexieDb.rawQuestions.bulkPut(records);
    }

    return {
      successCount: records.length,
      errorCount: 0,
      errors: [],
    };
  }

  /**
   * Ingests batch CMUdict / Lexicon records into Dexie offline dictionary.
   * Enforces size limits, sanitizes payloads, and chunks writes for IndexedDB stability.
   */
  public async ingestCMUDictLexicon(lexiconEntries: RawLexiconInput[]): Promise<IngestionResult> {
    if (!Array.isArray(lexiconEntries)) {
      throw new InvalidRawDataError('Expected array of lexicon objects.');
    }

    RawDataValidator.validateFileSize(new Blob([JSON.stringify(lexiconEntries)]).size);

    const records: OfflineDictionaryRecord[] = [];
    const errors: string[] = [];

    for (let i = 0; i < lexiconEntries.length; i++) {
      const sanitized = RawDataValidator.sanitizeObject(lexiconEntries[i]);
      const parsed = rawLexiconEntrySchema.safeParse(sanitized);
      if (parsed.success) {
        records.push({
          word: parsed.data.word.toLowerCase(),
          ipa: parsed.data.ipa,
          syllables: parsed.data.syllables,
          stressPattern: parsed.data.stressPattern,
        });
      } else {
        errors.push(`Lexicon index ${i}: ${parsed.error.message}`);
      }
    }

    for (let offset = 0; offset < records.length; offset += RawDataIngestionService.LEXICON_CHUNK_SIZE) {
      const chunk = records.slice(offset, offset + RawDataIngestionService.LEXICON_CHUNK_SIZE);
      await dexieDb.bulkInsertDictionary(chunk);
    }

    return {
      successCount: records.length,
      errorCount: errors.length,
      errors,
    };
  }

  /**
   * Ingests custom vocabulary list from JSON, preserving all definitions, examples,
   * collocations, and synonyms in `customVocabulary` while also indexing IPA entries.
   */
  public async ingestVocabularyFromJSON(jsonString: string): Promise<IngestionResult> {
    const normalizedJson = this.normalizeTextInput(jsonString, 'Expected JSON string input.');
    RawDataValidator.validateFileSize(new Blob([normalizedJson]).size);

    let parsed: unknown;
    try {
      parsed = JSON.parse(normalizedJson);
    } catch {
      throw new InvalidRawDataError('Failed to parse input as valid JSON.');
    }

    if (!Array.isArray(parsed)) {
      throw new InvalidRawDataError('Expected JSON array of vocabulary objects.');
    }

    const validatedList: RawVocabularyInput[] = RawDataValidator.validateVocabularyBatch(parsed);
    const now = new Date();

    const vocabRecords: CustomVocabularyRecord[] = validatedList.map((v) => ({
      word: v.word.trim().toLowerCase(),
      ipa: v.ipa,
      definitionEn: v.definitionEn,
      definitionVi: v.definitionVi,
      exampleSentence: v.exampleSentence,
      collocations: v.collocations,
      synonyms: v.synonyms,
      createdAt: now,
    }));

    if (vocabRecords.length > 0) {
      await dexieDb.customVocabulary.bulkPut(vocabRecords);
    }

    // Also index entries with IPA into offlineDictionary for 0ms phonetic lookup
    const dictionaryRecords: OfflineDictionaryRecord[] = validatedList
      .filter((v) => v.ipa && v.ipa.trim().length > 0)
      .map((v) => ({
        word: v.word.trim().toLowerCase(),
        ipa: v.ipa!.trim(),
        syllables: [],
        stressPattern: '',
      }));

    if (dictionaryRecords.length > 0) {
      await dexieDb.bulkInsertDictionary(dictionaryRecords);
    }

    return {
      successCount: validatedList.length,
      errorCount: 0,
      errors: [],
    };
  }

  // --- Robust CSV Parser (Supports Commas Inside Quotes) ---
  private parseCSVRows(csvText: string): string[][] {
    const rows: string[][] = [];
    let currentRow: string[] = [];
    let currentCell = '';
    let insideQuotes = false;

    for (let i = 0; i < csvText.length; i++) {
      const char = csvText[i];
      const nextChar = csvText[i + 1];

      if (char === '"') {
        if (insideQuotes && nextChar === '"') {
          currentCell += '"';
          i++; // Skip escaped quote
        } else {
          insideQuotes = !insideQuotes;
        }
      } else if (char === ',' && !insideQuotes) {
        currentRow.push(currentCell);
        currentCell = '';
      } else if ((char === '\r' || char === '\n') && !insideQuotes) {
        if (char === '\r' && nextChar === '\n') {
          i++;
        }
        currentRow.push(currentCell);
        rows.push(currentRow);
        currentRow = [];
        currentCell = '';
      } else {
        currentCell += char;
      }
    }

    if (currentCell.length > 0 || currentRow.length > 0) {
      currentRow.push(currentCell);
      rows.push(currentRow);
    }

    return rows;
  }
}

export const rawDataIngestionService = new RawDataIngestionService();
