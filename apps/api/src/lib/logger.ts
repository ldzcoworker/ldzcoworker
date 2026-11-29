// =============================================================================
// Structured Logging with Pino
// =============================================================================

import pino from 'pino';
import { getEnvConfig } from '@ai-coworker/config';
import { logContextFields } from '../observability/context.js';

let rootLogger: pino.Logger | null = null;

/**
 * Get or create the root logger instance
 */
function getRootLogger(): pino.Logger {
  if (rootLogger) return rootLogger;

  const config = getEnvConfig();

  rootLogger = pino({
    level: config.LOG_LEVEL,
    // Correlation fields are attached to every record from AsyncLocalStorage.
    mixin: () => logContextFields(),
    base: {
      service: 'ai-coworker-api',
      version: '0.1.0',
    },
    // Pretty printing only in local development. Production, test and CI emit
    // JSON without requiring pino-pretty to be installed.
    transport:
      config.NODE_ENV === 'development'
        ? {
            target: 'pino-pretty',
            options: {
              colorize: true,
              translateTime: 'SYS:standard',
              ignore: 'pid,hostname',
            },
          }
        : undefined,
    redact: {
      paths: [
        '*.password',
        '*.passwordHash',
        '*.secret',
        '*.token',
        '*.apiKey',
        '*.apiKeyEncrypted',
        '*.accessKey',
        '*.secretKey',
        '*.authorization',
        '*.encryptionKey',
        '*.toolArguments',
        '*.arguments',
        '*.prompt',
        '*.messages',
      ],
      censor: '[REDACTED]',
    },
  });

  return rootLogger;
}

/**
 * Create a child logger with context
 */
export function createLogger(module: string, context?: Record<string, unknown>): pino.Logger {
  return getRootLogger().child({ module, ...context });
}

/**
 * Get the root logger
 */
export function getLogger(): pino.Logger {
  return getRootLogger();
}
