import { isProviderConfigRevision } from '@ai-coworker/database';
import type { LLMProviderType, ProviderConfigBinding } from '@ai-coworker/shared';

interface SnapshotIdentity {
  _id: { toString(): string };
  organizationId: { toString(): string };
  providerType: LLMProviderType;
  configRevision?: unknown;
}

/** Accept only a lean image from the same query that supplied the adapter credentials. */
export function bindProviderSnapshot(
  image: SnapshotIdentity,
  modelId?: string
): ProviderConfigBinding {
  if (!Object.hasOwn(image, 'configRevision'))
    return { status: 'unavailable', reason: 'missing_revision' };
  if (!isProviderConfigRevision(image.configRevision))
    return { status: 'unavailable', reason: 'invalid_revision' };
  if (!modelId) return { status: 'unavailable', reason: 'unspecified_model' };
  return Object.freeze({
    status: 'verified',
    organizationId: image.organizationId.toString(),
    providerType: image.providerType,
    providerConfigId: image._id.toString(),
    configRevision: image.configRevision,
    modelId,
  });
}
