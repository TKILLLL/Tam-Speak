import { RateLimitExceededError } from '../../domain/errors/DomainErrors';
import { UserStorageService } from './UserStorageService';

export interface RateLimiterOptions {
  capacity: number; // Max burst tokens
  refillRatePerSecond: number; // Tokens refilled per second
  dailyTokenQuota: number; // Max AI tokens consumed per day
}

interface UserBucket {
  tokens: number;
  lastRefillTime: number;
  dailyTokensUsed: number;
  lastResetDay: string; // YYYY-MM-DD
  recentClicks: number[]; // Timestamps of accepted rapid click interactions
}

/**
 * TokenBucketRateLimiter
 * Protects against endpoint saturation, runaway costs on Shared Key Pools,
 * and rapid-fire microphone button spam.
 */
export class TokenBucketRateLimiter {
  private static readonly ANTI_SPAM_WINDOW_MS = 2_000;
  private static readonly ANTI_SPAM_MAX_CLICKS = 10;
  private readonly buckets: Map<string, UserBucket> = new Map();

  constructor(
    private readonly defaultOptions: RateLimiterOptions = {
      capacity: 50, // 50 requests burst max
      refillRatePerSecond: 1.0, // 1 token every second (approx 60 RPM sustained)
      dailyTokenQuota: 200_000, // 200k tokens/day for shared pool users
    }
  ) {}

  private getTodayString(): string {
    return new Date().toISOString().split('T')[0]!;
  }

  private getOrCreateBucket(userId: string): UserBucket {
    const normalizedId = UserStorageService.normalizeUserId(userId);
    let bucket = this.buckets.get(normalizedId);
    const today = this.getTodayString();

    if (!bucket) {
      bucket = {
        tokens: this.defaultOptions.capacity,
        lastRefillTime: Date.now(),
        dailyTokensUsed: 0,
        lastResetDay: today,
        recentClicks: [],
      };
      this.buckets.set(normalizedId, bucket);
    } else if (bucket.lastResetDay !== today) {
      // New day: reset daily quota
      bucket.dailyTokensUsed = 0;
      bucket.lastResetDay = today;
    }

    // Refill tokens based on non-negative elapsed time (immune to backward clock jumps)
    const now = Date.now();
    const elapsedSeconds = Math.max(0, (now - bucket.lastRefillTime) / 1000);
    const tokensToAdd = elapsedSeconds * this.defaultOptions.refillRatePerSecond;

    bucket.tokens = Math.min(this.defaultOptions.capacity, bucket.tokens + tokensToAdd);
    bucket.lastRefillTime = Math.max(now, bucket.lastRefillTime);

    return bucket;
  }

  /**
   * Checks if user has exceeded rate limit. Consumes 1 request token if available.
   * Rapid-click anti-spam applies to all users (including BYOK); shared pool bucket limits apply to non-BYOK users.
   * Throws RateLimitExceededError if rate limit is exceeded.
   */
  public checkAndConsumeRequest(userId: string): void {
    const bucket = this.getOrCreateBucket(userId);

    // 1. Detect rapid-fire click spam (> 10 clicks in 2 seconds) BEFORE BYOK bypass.
    // Rejected clicks are NOT appended so spam attempts do not indefinitely extend the lockout window.
    const now = Date.now();
    bucket.recentClicks = bucket.recentClicks.filter(
      (t) => now - t < TokenBucketRateLimiter.ANTI_SPAM_WINDOW_MS
    );

    if (bucket.recentClicks.length >= TokenBucketRateLimiter.ANTI_SPAM_MAX_CLICKS) {
      throw new RateLimitExceededError('TamSpeak Anti-Spam', 3);
    }

    // 2. BYOK personal key check: users using their own API key are not throttled by shared pool token bucket
    const personal = UserStorageService.getUserPersonalApiKey(userId);
    if (personal && personal.trim().length > 0) {
      bucket.recentClicks.push(now);
      return;
    }

    // 3. Daily Token Quota check for shared pool users
    if (bucket.dailyTokensUsed >= this.defaultOptions.dailyTokenQuota) {
      throw new RateLimitExceededError('Daily AI Quota Exceeded', 86400);
    }

    // 4. Token Bucket check
    if (bucket.tokens < 1.0) {
      const refillRate = this.defaultOptions.refillRatePerSecond;
      const waitSeconds =
        refillRate > 0 ? Math.ceil((1.0 - bucket.tokens) / refillRate) : 60;
      throw new RateLimitExceededError('AI Request Pipeline', waitSeconds);
    }

    bucket.recentClicks.push(now);
    bucket.tokens -= 1.0;
  }

  /**
   * Tracks token expenditure against daily quota limit for Shared Key Pools.
   */
  public recordTokenUsage(userId: string, tokensConsumed: number): void {
    if (typeof tokensConsumed !== 'number' || !Number.isFinite(tokensConsumed) || tokensConsumed < 0) {
      throw new Error('tokensConsumed must be a non-negative finite number.');
    }

    const bucket = this.getOrCreateBucket(userId);
    bucket.dailyTokensUsed += tokensConsumed;

    if (bucket.dailyTokensUsed >= this.defaultOptions.dailyTokenQuota) {
      throw new RateLimitExceededError(
        'Daily AI Quota Exceeded',
        86400 // Retry next day
      );
    }
  }

  public getRemainingDailyTokens(userId: string): number {
    const bucket = this.getOrCreateBucket(userId);
    return Math.max(0, this.defaultOptions.dailyTokenQuota - bucket.dailyTokensUsed);
  }
}
