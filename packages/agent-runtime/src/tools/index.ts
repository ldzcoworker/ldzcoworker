// =============================================================================
// Tool Infrastructure — Public Surface
// =============================================================================

export type {
  IToolDefinition,
  ToolPermissionSpec,
  ToolEnvironment,
  ToolRuntimeContext,
  ToolHandlerResult,
  LlmToolDescriptor,
} from './types.js';

export { ToolRegistry, ToolRegistryError } from './registry.js';

export type { ToolPolicy, PermissionDecision, PermissionRequest } from './permissions.js';
export { PermissionEngine } from './permissions.js';

export type { ApprovalStatus, ApprovalRequestInput, ApprovalGrant, ApprovalPort } from './approval.js';

export type {
  ReceiptStatus,
  ReceiptInput,
  ReceiptBeginResult,
  ReceiptCompletion,
  ReceiptPort,
} from './receipts.js';
export { computeArgumentsHash, buildIdempotencyKey, stableStringify } from './receipts.js';

export type { ToolExecutorDeps } from './executor.js';
export { ToolExecutor } from './executor.js';

export { WorkspaceFilesystem, FilesystemSecurityError } from './environments/filesystem.js';
export type { WorkspaceOptions } from './environments/filesystem.js';

export type {
  IFileSystemSandbox,
  SandboxEntry,
  SandboxListResult,
  SandboxReadResult,
  DockerSandboxOptions,
} from './sandbox.js';
export {
  LocalFileSystemSandbox,
  DockerFileSystemSandbox,
  SandboxUnavailableError,
  createFileSystemSandbox,
  buildDockerRunArgs,
  assertSafeRelativePath,
  DEFAULT_SANDBOX_IMAGE,
} from './sandbox.js';

export { assertSafeUrl, isPrivateAddress, assertSameOrAllowedHost, SsrfError } from './security/url-guard.js';
export type { UrlGuardOptions } from './security/url-guard.js';

export { BUILTIN_TOOLS } from './builtins.js';
