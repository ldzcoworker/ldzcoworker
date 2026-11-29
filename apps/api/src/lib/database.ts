// =============================================================================
// MongoDB Connection Layer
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
      family: 4, // Use IPv4
    });

    isConnected = true;
    logger.info({ dbName: config.dbName }, 'MongoDB connection established');

    // Handle connection events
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

/**
 * Check if database is connected
 */
export function isDatabaseConnected(): boolean {
  return isConnected && mongoose.connection.readyState === 1;
}

/**
 * Get database health status
 */
export async function getDatabaseHealth(): Promise<{
  status: 'connected' | 'disconnected' | 'error';
  latencyMs?: number;
  error?: string;
}> {
  if (mongoose.connection.readyState !== 1) {
    return { status: 'disconnected' };
  }

  try {
    const start = Date.now();
    await mongoose.connection.db?.admin().ping();
    const latencyMs = Date.now() - start;
    return { status: 'connected', latencyMs };
  } catch (error) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}
