import { logger } from './logger.js';

/** One call to the logger, as a test sees it. */
type LogLine = {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  fields: Record<string, unknown>;
};

/** For tests: runs `fn` with the logger replaced, and returns what it logged. */
export async function captureLogs<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; lines: LogLine[] }> {
  const lines: LogLine[] = [];
  const original = { ...logger };
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    logger[level] = (fields, message) => {
      lines.push({ level, message, fields });
    };
  }
  try {
    return { result: await fn(), lines };
  } finally {
    Object.assign(logger, original);
  }
}
