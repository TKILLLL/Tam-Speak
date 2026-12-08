import { ISessionRepository } from '../../domain/interfaces/ISessionRepository';
import { IAIGateway, RoleplayReplyResult } from '../../domain/interfaces/IAIGateway';
import { DialogueTurn, InvalidSessionStateError } from '../../domain/entities/PracticeSession';
import { TokenBucketRateLimiter } from '../../infrastructure/security/TokenBucketRateLimiter';
import { EntityNotFoundError, UnauthorizedAccessError } from '../../domain/errors/DomainErrors';

export interface ChatRoleplayRequest {
  sessionId: string;
  userId: string;
  systemInstruction: string;
  userMessage: string;
  timestampSeconds: number;
}

/**
 * ChatRoleplayUseCase
 * Coordinates interactive voice-to-voice turn taking.
 * - Rate limits user calls
 * - Verifies session ownership
 * - Defers session mutation until AI reply succeeds
 * - Appends user and AI turns to session state and persists to database
 */
export class ChatRoleplayUseCase {
  private static turnCounter = 0;

  constructor(
    private readonly sessionRepository: ISessionRepository,
    private readonly aiGateway: IAIGateway,
    private readonly rateLimiter: TokenBucketRateLimiter
  ) {}

  private nextTurnId(prefix: string): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`;
    }
    ChatRoleplayUseCase.turnCounter += 1;
    return `${prefix}-${Date.now()}-${ChatRoleplayUseCase.turnCounter}`;
  }

  public async execute(request: ChatRoleplayRequest): Promise<RoleplayReplyResult> {
    if (!request.userMessage || request.userMessage.trim().length === 0) {
      throw new InvalidSessionStateError('Dialogue text cannot be empty.');
    }

    // 1. Rate Limiting Check
    this.rateLimiter.checkAndConsumeRequest(request.userId);

    // 2. Fetch Active Session & verify ownership and writable status before calling AI
    const session = await this.sessionRepository.findById(request.sessionId);
    if (!session) {
      throw new EntityNotFoundError('PracticeSession', request.sessionId);
    }
    if (session.userId !== request.userId) {
      throw new UnauthorizedAccessError(`PracticeSession:${request.sessionId}`);
    }
    if (session.status !== 'created' && session.status !== 'recording') {
      throw new InvalidSessionStateError(
        `Cannot append dialogue turn when session is in "${session.status}" status.`
      );
    }

    const userTurn: DialogueTurn = {
      id: this.nextTurnId('turn-user'),
      speaker: 'user',
      text: request.userMessage,
      timestampSeconds: request.timestampSeconds,
    };

    // 3. Generate AI Reply before mutating persisted session state
    const replyResult = await this.aiGateway.generateRoleplayReply({
      systemInstruction: request.systemInstruction,
      conversationHistory: [...session.transcriptDialogue, userTurn],
      userLatestMessage: request.userMessage,
    });

    // 4. Append User & AI Dialogue Turns atomically on success
    session.appendDialogueTurn(userTurn);
    session.appendDialogueTurn({
      id: this.nextTurnId('turn-ai'),
      speaker: 'ai',
      text: replyResult.replyText,
      timestampSeconds: request.timestampSeconds + 2,
      ipaCorrections: replyResult.ipaCorrections,
    });

    // 5. Update Session in Repository
    await this.sessionRepository.update(session);

    return replyResult;
  }
}
