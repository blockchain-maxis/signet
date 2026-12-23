import { PrismaClient } from '@signet/db';
import { logger } from './logger.js';
import { singleConnectionUrl } from './run-once.js';

export const prisma = new PrismaClient({ log: ['error'] });

/** A client of its own for the tick's session-level advisory lock. */
export function createLockClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({
    datasources: { db: { url: singleConnectionUrl(databaseUrl) } },
    log: ['error'],
  });
}

export async function connectDb(): Promise<void> {
  await prisma.$connect();
  logger.info({}, 'db.connected');
}

export async function disconnectDb(): Promise<void> {
  await prisma.$disconnect();
  logger.info({}, 'db.disconnected');
}
