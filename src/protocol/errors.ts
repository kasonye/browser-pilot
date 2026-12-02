export type BpErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'BROWSER_NOT_CONNECTED'
  | 'BROWSER_LAUNCH_FAILED'
  | 'ATTACH_FAILED'
  | 'REF_NOT_FOUND'
  | 'REF_STALE'
  | 'ELEMENT_OCCLUDED'
  | 'ELEMENT_DISABLED'
  | 'ELEMENT_DETACHED'
  | 'HIT_TEST_MISMATCH'
  | 'NO_EFFECT'
  | 'BATCH_CIRCUIT_BROKEN'
  | 'ASSERTION_FAILED'
  | 'CDP_TIMEOUT'
  | 'CDP_ERROR'
  | 'INVALID_PARAMS';

export class BpError extends Error {
  public readonly code: BpErrorCode;
  public readonly details?: Record<string, unknown>;
  public readonly suggestion?: string;

  constructor(
    code: BpErrorCode,
    message: string,
    options?: { details?: Record<string, unknown>; suggestion?: string; cause?: unknown }
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'BpError';
    this.code = code;
    this.details = options?.details;
    this.suggestion = options?.suggestion;
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      ...(this.suggestion ? { suggestion: this.suggestion } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}
