// =============================================================================
// MongoDB Connection Layer (Worker)
// =============================================================================

import mongoose from 'mongoose';
import { getMongoConfig } from '@ai-coworker/config';
import { createLogger } from './logger.js';

const logger = createLogger('database');

let isConnected = false;

/**
 * Connect to MongoDB
 */
export async function connectDatabase(): Promise<void> {
  if (isConnected) {
    logger.debug('Already connected to MongoDB');
    return;
  }

  const config = getMongoConfig();

  try {
    await mongoose.connect(config.uri, {
      dbName: config.dbName,
      maxPoolSize: 10,
      minPoolSize: 2,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
      family: 4,
    });

    isConnected = true;
    logger.info({ dbName: config.dbName }, 'MongoDB connection established');

    mongoose.connection.on('error', (err) => {
      logger.error({ err }, 'MongoDB connection error');
    });

    mongoose.connection.on('disconnected', () => {
      logger.warn('MongoDB disconnected');
      isConnected = false;
    });

    mongoose.connection.on('reconnected', () => {
      logger.info('MongoDB reconnected');
      isConnected = true;
    });
  } catch (error) {
    logger.error({ err: error }, 'Failed to connect to MongoDB');
    throw error;
  }
}

/**
 * Disconnect from MongoDB
 */
export function isDatabaseConnected(): boolean {
  return isConnected && mongoose.connection.readyState === 1;
}

export async function disconnectDatabase(): Promise<void> {
  if (!isConnected) return;

  try {
    await mongoose.disconnect();
    isConnected = false;
    logger.info('MongoDB disconnected');
  } catch (error) {
    logger.error({ err: error }, 'Error disconnecting from MongoDB');
    throw error;
  }
}
