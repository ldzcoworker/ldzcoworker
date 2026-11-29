// =============================================================================
// Provider Errors — Normalized Error Types
// =============================================================================

/**
 * Base error for all provider-related failures
 */
export class ProviderError extends Error {
  public readonly providerId: string;
  public readonly statusCode?: number;
  public readonly retryable: boolean;

  constructor(
    message: string,
    options: {
      providerId: string;
      statusCode?: number;
      retryable?: boolean;
      cause?: unknown;
    }
  ) {
    super(message, { cause: options.cause });
    this.name = 'ProviderError';
    this.providerId = options.providerId;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable ?? false;
  }
}

/**
 * Authentication failure (invalid API key, expired token)
 */
export class ProviderAuthError extends ProviderError {
  constructor(providerId: string, message: string, cause?: unknown) {
    super(message, { providerId, statusCode: 401, retryable: false, cause });
    this.name = 'ProviderAuthError';
  }
}

/**
 * Rate limit exceeded
 */
export class ProviderRateLimitError extends ProviderError {
  public readonly retryAfterMs?: number;
  /** Present only for an explicit usage statement on this exact rejected request. */
  public readonly reportedUsage?: import('../interfaces/llm-response.interface.js').CompletionUsage;

  constructor(providerId: string, message: string, retryAfterMs?: number, cause?: unknown,
    reportedUsage?: import('../interfaces/llm-response.interface.js').CompletionUsage) {
    super(message, { providerId, statusCode: 429, retryable: true, cause });
    this.name = 'ProviderRateLimitError';
    this.retryAfterMs = retryAfterMs;
    if (reportedUsage) this.reportedUsage = reportedUsage;
  }
}

/**
 * Request timeout
 */
export class ProviderTimeoutError extends ProviderError {
  constructor(providerId: string, timeoutMs: number, cause?: unknown) {
    super(`Request timed out after ${timeoutMs}ms`, {
      providerId,
      statusCode: 408,
      retryable: true,
      cause,
    });
    this.name = 'ProviderTimeoutError';
  }
}

/**
 * Model not found or unavailable
 */
export class ProviderModelError extends ProviderError {
  public readonly model: string;

  constructor(providerId: string, model: string, message?: string, cause?: unknown) {
    super(message || `Model '${model}' not available`, {
      providerId,
      statusCode: 404,
      retryable: false,
      cause,
    });
    this.name = 'ProviderModelError';
    this.model = model;
  }
}

/**
 * Context length exceeded
 */
export class ProviderContextLengthError extends ProviderError {
  constructor(providerId: string, message: string, cause?: unknown) {
    super(message, { providerId, statusCode: 400, retryable: false, cause });
    this.name = 'ProviderContextLengthError';
  }
}
