import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import {
  LLMProviderConfigModel,
  isProviderConfigRevision,
} from './models/llm-provider-config.model.js';

/** One bounded page. Invalid persisted values require operator review. No credentials are projected. */
export async function backfillProviderConfigRevisions(limit: number, after?: Types.ObjectId) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new RangeError('Invalid batch size');
  const collection = LLMProviderConfigModel.collection;
  const page = await collection
    .find(after ? { _id: { $gt: after } } : {}, {
      projection: { _id: 1, organizationId: 1, configRevision: 1 },
    })
    .sort({ _id: 1 })
    .limit(limit)
    .toArray();
  const result = {
    scanned: page.length,
    matched: 0,
    modified: 0,
    skipped: 0,
    invalid: 0,
    failed: 0,
    next: page.length === limit ? page[page.length - 1]?._id : undefined,
  };
  for (const row of page) {
    if (Object.hasOwn(row, 'configRevision')) {
      if (!isProviderConfigRevision(row.configRevision)) result.invalid++;
      result.skipped++;
      continue;
    }
    result.matched++;
    try {
      const write = await collection.updateOne(
        { _id: row._id, organizationId: row.organizationId, configRevision: { $exists: false } },
        { $set: { configRevision: randomUUID() } }
      );
      if (write.modifiedCount === 1) result.modified++;
      else result.skipped++;
    } catch {
      result.failed++;
    }
  }
  return result;
}
