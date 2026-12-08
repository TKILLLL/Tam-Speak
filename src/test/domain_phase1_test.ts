import {
  BandScore,
  SpeechMetrics,
  EncryptedApiKey,
  IPAPhonetic,
  EmailAddress,
  User,
  PracticeSession,
  CustomTopic,
  VocabularyItem,
  InvalidBandScoreError,
  InvalidSpeechMetricsError,
} from '../domain/index';

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

console.log('--- Running TamSpeak Phase 1 Domain Layer Tests ---');

// 1. BandScore Tests
console.log('Testing BandScore invariants and IELTS rounding rules...');
const band7 = BandScore.create(7.0);
assert(band7.getValue() === 7.0, 'Band 7.0 value check');
assert(band7.toCEFR() === 'B2', 'Band 7.0 CEFR level');

const band85 = BandScore.create(8.5);
assert(band85.toCEFR() === 'C1', 'Band 8.5 CEFR level');

// IELTS Rounding: .25 rounds up to .5; .75 rounds up to next whole band
const roundedA = BandScore.fromRawAverage(6.25);
assert(roundedA.getValue() === 6.5, `IELTS rounding 6.25 -> 6.5 (got ${roundedA.getValue()})`);

const roundedB = BandScore.fromRawAverage(6.125);
assert(roundedB.getValue() === 6.0, `IELTS rounding 6.125 -> 6.0 (got ${roundedB.getValue()})`);

const roundedC = BandScore.fromRawAverage(6.75);
assert(roundedC.getValue() === 7.0, `IELTS rounding 6.75 -> 7.0 (got ${roundedC.getValue()})`);

let errorCaught = false;
try {
  BandScore.create(9.2); // Invalid: not multiple of 0.5
} catch (e) {
  if (e instanceof InvalidBandScoreError) {
    errorCaught = true;
  }
}
assert(errorCaught, 'BandScore(9.2) properly threw InvalidBandScoreError');

// 2. SpeechMetrics Tests
console.log('Testing SpeechMetrics invariants and client-side fluency factor...');
const metrics = SpeechMetrics.create({
  wpm: 130,
  hesitationCount: 2,
  silenceDurations: [0.9, 1.2],
  totalDurationSeconds: 60,
});
assert(metrics.getWpm() === 130, 'WPM check');
assert(metrics.getFluencyRating() === 'native_pace', 'Pace check');
assert(metrics.getTotalSilenceSeconds() === 2.1, 'Cumulative silence check');

let metricsError = false;
try {
  // Invalid: hesitation duration < 0.8s
  SpeechMetrics.create({
    wpm: 120,
    hesitationCount: 1,
    silenceDurations: [0.5],
    totalDurationSeconds: 30,
  });
} catch (e) {
  if (e instanceof InvalidSpeechMetricsError) {
    metricsError = true;
  }
}
assert(metricsError, 'SpeechMetrics rejected pause < 0.8s');

// 3. EncryptedApiKey Tests
console.log('Testing EncryptedApiKey Base64 invariants...');
const encryptedKey = EncryptedApiKey.create({
  ciphertext: 'c29tZV9lbmNyeXB0ZWRfY2lwaGVydGV4dA==',
  iv: 'AQIDBAUGBwgJCgsMDQ4PEA==',
  salt: 'AAECAwQFBgcICQoLDA0ODw==',
});
assert(encryptedKey.getCiphertext().length > 0, 'Ciphertext stored');

// 4. IPAPhonetic & Levenshtein Similarity Tests
console.log('Testing IPAPhonetic parsing and Levenshtein similarity...');
const ipa1 = IPAPhonetic.create('/həˈloʊ/');
assert(ipa1.getCleanedIPA() === 'həˈloʊ', 'IPA brackets stripped');
assert(ipa1.getSyllableCount() === 2, `Syllable count is 2 (got ${ipa1.getSyllableCount()})`);
assert(ipa1.getPrimaryStressSyllableIndex() === 1, 'Primary stress detected on second syllable');

const wordTarget = IPAPhonetic.create('bæd');
const wordClose = IPAPhonetic.create('bed');
const wordIdentical = IPAPhonetic.create('bæd');
assert(wordTarget.calculateSimilarity(wordIdentical) === 1.0, 'Identical IPA similarity = 1.0');
const closeSim = wordTarget.calculateSimilarity(wordClose);
assert(closeSim > 0.5 && closeSim < 1.0, `Close IPA similarity ~0.67 (got ${closeSim})`);

// 5. PracticeSession Composite Scoring State Machine
console.log('Testing PracticeSession state machine and 4-criterion IELTS scoring...');
const session = PracticeSession.create({
  id: 'sess-123',
  userId: 'user-456',
  mode: 'ielts_part2',
});
assert(session.status === 'created', 'Session starts in created');

session.startRecording();
assert(session.status === 'recording', 'Session transitions to recording');

session.appendDialogueTurn({
  id: 'turn-1',
  speaker: 'user',
  text: 'I would like to talk about a memorable journey I took last summer.',
  timestampSeconds: 5,
});
assert(session.transcriptDialogue.length === 1, 'Turn appended');

session.completeRecording(120, metrics);
assert(session.status === 'analyzing', 'Session transitions to analyzing');

session.finalizeEvaluation({
  pronunciationScore: BandScore.create(7.0),
  fluencyScore: BandScore.create(7.5),
  lexicalScore: BandScore.create(8.0),
  grammarScore: BandScore.create(7.0),
  detailedFeedback: {
    summary: 'Great coherent response with broad topic-specific vocabulary.',
    strengths: ['Natural intonation', 'Effective complex sentences'],
    weaknesses: ['Minor pause at transition'],
    suggestedPhrases: [],
    grammarCorrections: [],
    vocabularyEnhancements: [],
  },
  aiProviderUsed: 'gemini_flash',
});
// Average = (7.0 + 7.5 + 8.0 + 7.0) / 4 = 29.5 / 4 = 7.375 -> Rounds to 7.5
assert(session.status === 'completed', 'Session transitions to completed');
assert(session.overallScore !== null && session.overallScore.getValue() === 7.5, `Overall IELTS score is 7.5 (got ${session.overallScore?.getValue()})`);

// 5b. CustomTopic Tests
console.log('Testing CustomTopic roleplay prompt generation and keyword deduplication...');
const topic = CustomTopic.create({
  id: 'top-1',
  userId: 'user-456',
  title: 'Job Interview at Tech Startup',
  description: 'A mock interview for a Senior Fullstack Engineer position.',
  contextPrompt: 'Focus on system design and clean architecture questions.',
  aiRole: 'Hiring Manager',
  userRole: 'Candidate',
  targetKeywords: ['scalability', 'microservices', 'Scalability'], // test deduplication
  targetLevel: 'c1',
});
assert(topic.targetKeywords.length === 2, `Keywords deduplicated to 2 (got ${topic.targetKeywords.length})`);
const roleplayPrompt = topic.generateRoleplayInstruction();
assert(roleplayPrompt.includes('Hiring Manager'), 'AI Role included in prompt');
assert(roleplayPrompt.includes('Candidate'), 'User Role included in prompt');
assert(roleplayPrompt.includes('scalability'), 'Keyword included in prompt');

// 6. VocabularyItem Spaced Repetition (Leitner System)
console.log('Testing VocabularyItem Leitner Spaced Repetition...');
const vocab = VocabularyItem.create({
  id: 'v-1',
  userId: 'user-456',
  word: 'meticulous',
  definitionEn: 'Showing great attention to detail; very careful and precise.',
  ipa: IPAPhonetic.create('/məˈtɪkjələs/'),
});
assert(vocab.masteryLevel === 1, 'Initial mastery level is 1');

vocab.recordReviewSuccess(new Date('2026-10-26T00:00:00Z'));
assert(vocab.masteryLevel === 2, 'Mastery promoted to level 2');
assert(vocab.nextReviewDate === '2026-10-29', `Next review in 3 days (got ${vocab.nextReviewDate})`);

vocab.recordReviewFailure(new Date('2026-10-29T00:00:00Z'));
assert(vocab.masteryLevel === 1, 'Failure resets mastery to level 1');
assert(vocab.nextReviewDate === '2026-10-30', 'Review scheduled for tomorrow');

// 7. User Streak Business Logic
console.log('Testing User daily streak progression...');
const user = User.create({
  id: 'u-1',
  email: EmailAddress.create('user@tamspeak.ai'),
  displayName: 'Tam Phan',
});
assert(user.streakDays === 0, 'Initial streak 0');

user.recordPracticeSession(300, new Date('2026-10-25T10:00:00Z'));
assert(user.streakDays === 1, 'First day streak is 1');

// Next day practice
user.recordPracticeSession(600, new Date('2026-10-26T10:00:00Z'));
assert(user.streakDays === 2, 'Consecutive day streak is 2');
assert(user.totalPracticeMinutes === 15, 'Total minutes aggregated (5 + 10 = 15)');

// Regression checks for Phase 2 domain invariant fixes
console.log('Testing domain regression invariants (NaN/Infinity, out-of-order streak, empty sets)...');

// BandScore off-step and non-finite checks
for (const invalidScore of [6.04, 6.96, NaN, Infinity, -Infinity]) {
  let caught = false;
  try {
    BandScore.create(invalidScore);
  } catch (e) {
    if (e instanceof InvalidBandScoreError) caught = true;
  }
  assert(caught, `BandScore.create(${invalidScore}) rejected`);
}

let rawAvgInfCaught = false;
try {
  BandScore.fromRawAverage(Infinity);
} catch (e) {
  if (e instanceof InvalidBandScoreError) rawAvgInfCaught = true;
}
assert(rawAvgInfCaught, 'BandScore.fromRawAverage(Infinity) rejected');

// SpeechMetrics NaN/Infinity checks
for (const badParams of [
  { wpm: NaN, hesitationCount: 0, silenceDurations: [], totalDurationSeconds: 10 },
  { wpm: 120, hesitationCount: 0, silenceDurations: [], totalDurationSeconds: NaN },
  { wpm: 120, hesitationCount: 1, silenceDurations: [NaN], totalDurationSeconds: 10 },
]) {
  let caught = false;
  try {
    SpeechMetrics.create(badParams);
  } catch (e) {
    if (e instanceof InvalidSpeechMetricsError) caught = true;
  }
  assert(caught, 'SpeechMetrics.create rejected non-finite input');
}

// IPAPhonetic hyphenated syllable splitting
const hyphenIpa = IPAPhonetic.create('/ˈmʌð-ər/');
assert(hyphenIpa.getSyllableCount() === 2, `IPAPhonetic splits hyphenated syllables (got ${hyphenIpa.getSyllableCount()})`);

// CustomTopic & VocabularyItem blank entry filtering + 50-keyword cap
const cleanTopic = CustomTopic.create({
  id: 'top-clean',
  userId: 'user-456',
  title: 'Clean Topic',
  description: 'Testing keyword cleanup and limits.',
  contextPrompt: '',
  aiRole: 'Coach',
  userRole: 'Learner',
  targetKeywords: ['  ', '', 'fluency', 'Fluency'],
});
assert(cleanTopic.targetKeywords.length === 1 && cleanTopic.targetKeywords[0] === 'fluency', 'CustomTopic filtered empty keywords');

let keywordCapCaught = false;
try {
  CustomTopic.create({
    id: 'top-cap',
    userId: 'user-456',
    title: 'Cap Topic',
    description: 'Testing keyword cap enforcement.',
    contextPrompt: '',
    aiRole: 'Coach',
    userRole: 'Learner',
    targetKeywords: Array.from({ length: 51 }, (_, idx) => `kw${idx}`),
  });
} catch {
  keywordCapCaught = true;
}
assert(keywordCapCaught, 'CustomTopic.create enforced 50-keyword cap');

const cleanVocab = VocabularyItem.create({
  id: 'v-clean',
  userId: 'user-456',
  word: 'articulate',
  definitionEn: 'Having or showing the ability to speak fluently and coherently.',
  collocations: ['', '   ', 'articulate speaker'],
  synonyms: ['', 'eloquent'],
});
assert(cleanVocab.collocations.length === 1 && cleanVocab.synonyms.length === 1, 'VocabularyItem filtered blank collocations/synonyms');

// PracticeSession non-finite duration
const sessionNaNTest = PracticeSession.create({ id: 'sess-nan', userId: 'u-1', mode: 'ielts_part1' });
sessionNaNTest.startRecording();
let nanDurationCaught = false;
try {
  sessionNaNTest.completeRecording(NaN);
} catch {
  nanDurationCaught = true;
}
assert(nanDurationCaught, 'PracticeSession.completeRecording rejected NaN duration');

// User out-of-order past session & local calendar day streak
const localUser = User.create({
  id: 'u-local',
  email: EmailAddress.create('local@tamspeak.ai'),
  displayName: 'Local Learner',
});
localUser.recordPracticeSession(120, new Date(2026, 9, 27, 23, 30));
assert(localUser.streakDays === 1, 'Day 1 local streak is 1');
localUser.recordPracticeSession(120, new Date(2026, 9, 28, 6, 30));
assert(localUser.streakDays === 2, 'Local next morning increments streak to 2');
// Out-of-order past session must not decrement or rewind lastPracticeDate
localUser.recordPracticeSession(60, new Date(2026, 9, 26, 12, 0));
assert(localUser.streakDays === 2, 'Out-of-order past session preserved streakDays');
assert(localUser.lastPracticeDate === '2026-10-28', `Out-of-order past session preserved lastPracticeDate (got ${localUser.lastPracticeDate})`);

let badDurationCaught = false;
try {
  localUser.recordPracticeSession(NaN);
} catch {
  badDurationCaught = true;
}
assert(badDurationCaught, 'User.recordPracticeSession rejected NaN duration');

// Additional Domain Audit Regression Tests
let badUserDisplayNameCaught = false;
try {
  User.create({
    id: 'u-bad-name',
    email: EmailAddress.create('badname@tamspeak.ai'),
    displayName: undefined as unknown as string,
  });
} catch (e) {
  if (e instanceof Error && e.name === 'InvalidUserError') badUserDisplayNameCaught = true;
}
assert(badUserDisplayNameCaught, 'User.create threw InvalidUserError on non-string displayName');

const blankVocabMeta = VocabularyItem.create({
  id: 'v-blank-meta',
  userId: 'u-1',
  word: 'lucid',
  definitionEn: 'Expressed clearly; easy to understand.',
  definitionVi: '   ',
  exampleSentence: '',
});
assert(
  blankVocabMeta.definitionVi === null && blankVocabMeta.exampleSentence === null,
  'VocabularyItem.create normalized blank optional fields to null'
);

let invalidVocabDateCaught = false;
try {
  blankVocabMeta.recordReviewSuccess(new Date('invalid-date'));
} catch (e) {
  if (e instanceof Error && e.name === 'InvalidVocabularyError') invalidVocabDateCaught = true;
}
assert(invalidVocabDateCaught, 'VocabularyItem.recordReviewSuccess rejected invalid Date');

const hyphenated = IPAPhonetic.create('/ˈmʌð-ər/');
const unhyphenated = IPAPhonetic.create('/ˈmʌðər/');
assert(
  hyphenated.calculateSimilarity(unhyphenated) === 1.0,
  `IPAPhonetic similarity ignored hyphen syllable separator (got ${hyphenated.calculateSimilarity(unhyphenated)})`
);

const floatSilenceMetrics = SpeechMetrics.create({
  wpm: 120,
  hesitationCount: 3,
  silenceDurations: [0.8, 0.9, 1.1],
  totalDurationSeconds: 30,
});
assert(
  floatSilenceMetrics.getTotalSilenceSeconds() === 2.8,
  `SpeechMetrics.getTotalSilenceSeconds avoided float drift (got ${floatSilenceMetrics.getTotalSilenceSeconds()})`
);

console.log('[SUCCESS] ALL PHASE 1 DOMAIN TESTS PASSED WITH 100% SUCCESS!');
