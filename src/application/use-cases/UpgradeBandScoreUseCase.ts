import { IAIGateway, UpgradedExpressionResult } from '../../domain/interfaces/IAIGateway';
import { BandScore } from '../../domain/value-objects/BandScore';
import { InvalidRawDataError } from '../../domain/errors/DomainErrors';
import { PromptSecurityGuard } from '../../infrastructure/security/PromptSecurityGuard';
import { TokenBucketRateLimiter } from '../../infrastructure/security/TokenBucketRateLimiter';

export interface UpgradeBandScoreRequest {
  sentence: string;
  currentBand?: number;
  targetBand?: number;
  userId?: string;
}

/**
 * UpgradeBandScoreUseCase
 * Transforms everyday or basic learner English sentences into Band 7.5+ / 8.5+ native phrasing
 * with idiomatic vocabulary, collocations, and natural cadence.
 */
export class UpgradeBandScoreUseCase {
  constructor(
    private readonly aiGateway: IAIGateway,
    private readonly rateLimiter?: TokenBucketRateLimiter
  ) {}

  public async execute(request: UpgradeBandScoreRequest): Promise<UpgradedExpressionResult> {
    const trimmedSentence = request.sentence?.trim();
    if (!trimmedSentence) {
      throw new InvalidRawDataError('Sentence to upgrade cannot be empty.');
    }

    PromptSecurityGuard.validateUserInput(trimmedSentence);
    this.rateLimiter?.checkAndConsumeRequest(request.userId || 'guest-user');

    const currentBandVo = BandScore.fromRawAverage(request.currentBand ?? 5.5);
    const targetBandVo = BandScore.fromRawAverage(request.targetBand ?? 8.0);

    return await this.aiGateway.upgradeExpression({
      sentence: trimmedSentence,
      currentBand: currentBandVo,
      targetBand: targetBandVo,
    });
  }
}
