// =============================================================================
// S3 Storage Abstraction Layer
// =============================================================================

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getS3Config } from '@ai-coworker/config';
import { createLogger } from './logger.js';
import { generateId } from '@ai-coworker/shared';

const logger = createLogger('storage');

let s3Client: S3Client | null = null;

/**
 * Get or create S3 client
 */
export function getS3Client(): S3Client {
  if (s3Client) return s3Client;

  const config = getS3Config();

  s3Client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    forcePathStyle: config.forcePathStyle,
  });

  return s3Client;
}

/**
 * Upload a file to S3
 */
export async function uploadFile(params: {
  key: string;
  body: Buffer | string;
  contentType?: string;
  metadata?: Record<string, string>;
}): Promise<{ key: string; etag?: string }> {
  const config = getS3Config();
  const client = getS3Client();

  try {
    const command = new PutObjectCommand({
      Bucket: config.bucket,
      Key: params.key,
      Body: params.body,
      ContentType: params.contentType,
      Metadata: params.metadata,
    });

    const response = await client.send(command);
    logger.debug({ key: params.key }, 'File uploaded to S3');

    return {
      key: params.key,
      etag: response.ETag,
    };
  } catch (error) {
    logger.error({ err: error, key: params.key }, 'Failed to upload file to S3');
    throw error;
  }
}

/**
 * Download a file from S3
 */
export async function downloadFile(key: string): Promise<Buffer> {
  const config = getS3Config();
  const client = getS3Client();

  try {
    const command = new GetObjectCommand({
      Bucket: config.bucket,
      Key: key,
    });

    const response = await client.send(command);
    const chunks: Uint8Array[] = [];

    for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
    }

    logger.debug({ key }, 'File downloaded from S3');
    return Buffer.concat(chunks);
  } catch (error) {
    logger.error({ err: error, key }, 'Failed to download file from S3');
    throw error;
  }
}

/**
 * Generate a presigned URL for temporary access
 */
export async function getPresignedUrl(
  key: string,
  expiresIn: number = 3600
): Promise<string> {
  const config = getS3Config();
  const client = getS3Client();

  try {
    const command = new GetObjectCommand({
      Bucket: config.bucket,
      Key: key,
    });

    const url = await getSignedUrl(client, command, { expiresIn });
    logger.debug({ key, expiresIn }, 'Generated pres URL');
    return url;
  } catch (error) {
    logger.error({ err: error, key }, 'Failed to generate presigned URL');
    throw error;
  }
}

/**
 * Delete a file from S3
 */
export async function deleteFile(key: string): Promise<void> {
  const config = getS3Config();
  const client = getS3Client();

  try {
    const command = new DeleteObjectCommand({
      Bucket: config.bucket,
      Key: key,
    });

    await client.send(command);
    logger.debug({ key }, 'File deleted from S3');
  } catch (error) {
    logger.error({ err: error, key }, 'Failed to delete file from S3');
    throw error;
  }
}

/**
 * Check S3 bucket health
 */
export async function getS3Health(): Promise<{
  status: 'connected' | 'disconnected' | 'error';
  latencyMs?: number;
  error?: string;
}> {
  const config = getS3Config();
  const client = getS3Client();

  try {
    const start = Date.now();
    await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
    const latencyMs = Date.now() - start;
    return { status: 'connected', latencyMs };
  } catch (error) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

/**
 * Generate a unique artifact key
 */
export function generateArtifactKey(prefix: string, extension: string = ''): string {
  const id = generateId();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const ext = extension ? `.${extension}` : '';
  return `${prefix}/${timestamp}-${id}${ext}`;
}
