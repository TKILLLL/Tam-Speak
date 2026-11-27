import { IPAPhonetic } from '../../domain/value-objects/IPAPhonetic';

export type PhoneticErrorType =
  | 'missing_ending_sound'
  | 'wrong_vowel'
  | 'incorrect_stress'
  | 'omission'
  | 'substitution';

export interface PhoneticAlignmentResult {
  expectedIPA: string;
  spokenIPA: string;
  accuracyScore: number; // 0.0 to 1.0
  isCorrect: boolean;
  errorType?: PhoneticErrorType;
  detailedAnalysis: string;
}

/**
 * PhoneticAlignmentEngine
 * Zero-Token, client-side phonemic alignment and error categorization.
 * Detects pronunciation issues common to English learners (Vietnamese, Asian, and Romance L1 speakers):
 * - Dropped ending sounds (/s/, /z/, /t/, /d/, /k/, /g/, /θ/, /ð/)
 * - Vowel shifts (/iː/ vs /ɪ/, /æ/ vs /e/)
 * - Stress placement errors (e.g. first vs second syllable stress)
 */
export class PhoneticAlignmentEngine {
  private static readonly ENDING_DIGRAPHS = ['tʃ', 'dʒ'] as const;

  private static readonly ENDING_CONSONANTS = new Set([
    's', 'z', 't', 'd', 'k', 'g', 'θ', 'ð', 'ʃ', 'ʒ', 'p', 'b', 'm', 'n', 'ŋ', 'l', 'r', 'f', 'v',
  ]);

  private static readonly VOWEL_SYMBOLS = new Set([
    'iː', 'ɪ', 'i', 'e', 'ɛ', 'æ', 'ɑː', 'ɑ', 'ɒ', 'ɔː', 'ɔ', 'ʊ', 'uː', 'u',
    'ʌ', 'ɜː', 'ɜ', 'ɝ', 'ɚ', 'ə', 'a', 'o',
    'eɪ', 'aɪ', 'ɔɪ', 'aʊ', 'əʊ', 'oʊ', 'ɪə', 'eə', 'ʊə',
  ]);

  public static alignPhonetics(
    expectedVo: IPAPhonetic,
    spokenVo: IPAPhonetic
  ): PhoneticAlignmentResult {
    const expectedClean = expectedVo.getCleanedIPA();
    const spokenClean = spokenVo.getCleanedIPA();

    // 1. Check for stress divergence (dot-independent syllable count before primary stress ˈ)
    const expectedStressIndex = this.countSyllablesBeforePrimaryStress(expectedClean);
    const spokenStressIndex = this.countSyllablesBeforePrimaryStress(spokenClean);
    const isStressDivergent =
      expectedStressIndex !== -1 &&
      spokenStressIndex !== -1 &&
      expectedStressIndex !== spokenStressIndex;

    const rawSimilarity = expectedVo.calculateSimilarity(spokenVo);
    const accuracy = isStressDivergent ? Math.max(0.0, rawSimilarity - 0.25) : rawSimilarity;

    if (isStressDivergent) {
      return {
        expectedIPA: expectedVo.toEnclosedString(),
        spokenIPA: spokenVo.toEnclosedString(),
        accuracyScore: accuracy,
        isCorrect: false,
        errorType: 'incorrect_stress',
        detailedAnalysis: `Stress placed on syllable ${spokenStressIndex + 1} instead of syllable ${expectedStressIndex + 1}.`,
      };
    }

    if (accuracy >= 0.85) {
      return {
        expectedIPA: expectedVo.toEnclosedString(),
        spokenIPA: spokenVo.toEnclosedString(),
        accuracyScore: accuracy,
        isCorrect: true,
        detailedAnalysis: 'Accurate pronunciation matching native phonetic model.',
      };
    }

    const expectedBase = expectedClean.replace(/[ˈˌ.\s͡]/g, '');
    const spokenBase = spokenClean.replace(/[ˈˌ.\s͡]/g, '');

    // 2. Check for missing ending sound (omitted final consonant or cluster ending, not substitution)
    const expectedEnding = this.extractEndingConsonant(expectedBase);
    const spokenEnding = this.extractEndingConsonant(spokenBase);

    if (expectedEnding && expectedEnding !== spokenEnding) {
      const expectedStem = expectedBase.slice(0, expectedBase.length - expectedEnding.length);
      const stemEnding = this.extractEndingConsonant(expectedStem);
      const isDroppedEnding =
        spokenEnding === null ||
        (spokenBase.length < expectedBase.length && stemEnding !== null && spokenEnding === stemEnding);

      if (isDroppedEnding) {
        return {
          expectedIPA: expectedVo.toEnclosedString(),
          spokenIPA: spokenVo.toEnclosedString(),
          accuracyScore: accuracy,
          isCorrect: false,
          errorType: 'missing_ending_sound',
          detailedAnalysis: `Missing final consonant sound /${expectedEnding}/. Make sure to release the ending sound clearly.`,
        };
      }
    }

    // 3. Check for vowel distortion
    const expectedVowels = this.extractVowels(expectedBase);
    const spokenVowels = this.extractVowels(spokenBase);

    if (
      expectedVowels.length > 0 &&
      expectedVowels.length === spokenVowels.length &&
      expectedVowels.some((v, i) => v !== spokenVowels[i])
    ) {
      return {
        expectedIPA: expectedVo.toEnclosedString(),
        spokenIPA: spokenVo.toEnclosedString(),
        accuracyScore: accuracy,
        isCorrect: false,
        errorType: 'wrong_vowel',
        detailedAnalysis: `Vowel sound divergence. Expected /${expectedVowels.join(', ')}/ but detected /${spokenVowels.join(', ')}/.`,
      };
    }

    // 4. Check for omitted segments when spoken is a strict shorter subsequence
    if (spokenBase.length < expectedBase.length && this.isSubsequence(spokenBase, expectedBase)) {
      return {
        expectedIPA: expectedVo.toEnclosedString(),
        spokenIPA: spokenVo.toEnclosedString(),
        accuracyScore: accuracy,
        isCorrect: false,
        errorType: 'omission',
        detailedAnalysis: 'Omitted sound segment detected. Articulate every syllable and consonant cluster clearly.',
      };
    }

    return {
      expectedIPA: expectedVo.toEnclosedString(),
      spokenIPA: spokenVo.toEnclosedString(),
      accuracyScore: accuracy,
      isCorrect: false,
      errorType: 'substitution',
      detailedAnalysis: 'Phonetic mismatch detected. Re-listen to native audio model and match mouth posture.',
    };
  }

  private static countSyllablesBeforePrimaryStress(ipa: string): number {
    const normalized = ipa.replace(/[ˌ.\s͡]/g, '');
    const stressIndex = normalized.indexOf('ˈ');
    if (stressIndex === -1) return -1;
    const prefix = normalized.slice(0, stressIndex);
    if (prefix.length === 0) return 0;
    return Math.max(1, this.extractVowels(prefix).length);
  }

  private static extractEndingConsonant(baseIpa: string): string | null {
    if (!baseIpa) return null;
    for (const digraph of PhoneticAlignmentEngine.ENDING_DIGRAPHS) {
      if (baseIpa.endsWith(digraph)) return digraph;
    }
    const lastChar = baseIpa.slice(-1);
    return PhoneticAlignmentEngine.ENDING_CONSONANTS.has(lastChar) ? lastChar : null;
  }

  private static isSubsequence(shorter: string, longer: string): boolean {
    if (!shorter) return false;
    let i = 0;
    for (let j = 0; j < longer.length && i < shorter.length; j++) {
      if (shorter[i] === longer[j]) i++;
    }
    return i === shorter.length;
  }

  private static extractVowels(ipa: string): string[] {
    const clean = ipa.replace(/[ˈˌ.\s͡]/g, '');
    const vowels: string[] = [];
    let i = 0;
    while (i < clean.length) {
      // Check 2-character vowels first
      const twoChar = clean.slice(i, i + 2);
      if (PhoneticAlignmentEngine.VOWEL_SYMBOLS.has(twoChar)) {
        vowels.push(twoChar);
        i += 2;
        continue;
      }
      // Check 1-character vowel
      const oneChar = clean.slice(i, i + 1);
      if (PhoneticAlignmentEngine.VOWEL_SYMBOLS.has(oneChar)) {
        vowels.push(oneChar);
        i += 1;
        continue;
      }
      i++;
    }
    return vowels;
  }
}
