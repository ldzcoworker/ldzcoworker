// =============================================================================
// Filesystem Sandbox — OS-level Isolation via Docker
// =============================================================================
// Two implementations share one interface:
//   • LocalFileSystemSandbox  — in-process path validation (development only)
//   • DockerFileSystemSandbox — real isolation: read-only rootfs, no network,
//     dropped capabilities, non-root user, memory/CPU/PID limits.
//
// The Docker sandbox FAILS CLOSED: if the engine or image is unavailable, every
// operation throws SandboxUnavailableError instead of falling back to the host.

import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { WorkspaceFilesystem, FilesystemSecurityError } from './environments/filesystem.js';

export interface SandboxEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink';
  size?: number;
}

export interface SandboxListResult {
  entries: SandboxEntry[];
  truncated: boolean;
  total: number;
}

export interface SandboxReadResult {
  content: string;
  bytes: number;
  truncated: boolean;
}

export interface IFileSystemSandbox {
  readonly kind: 'local' | 'docker';
  list(relativeDir?: string, options?: { maxEntries?: number }): Promise<SandboxListResult>;
  read(relativePath: string, options?: { maxBytes?: number }): Promise<SandboxReadResult>;
  write(relativePath: string, content: string): Promise<{ bytes: number }>;
  /** Liveness/self-check. Docker implementations verify engine + image. */
  healthCheck(): Promise<{ ok: boolean; detail?: string }>;
}

export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxUnavailableError';
  }
}

// -----------------------------------------------------------------------------
// Path validation (shared)
// -----------------------------------------------------------------------------

export function assertSafeRelativePath(relativePath: string): string {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw new FilesystemSecurityError('Path is required', 'INVALID_PATH');
  }
  if (relativePath.includes('\0')) {
    throw new FilesystemSecurityError('Path contains NUL byte', 'INVALID_PATH');
  }
  if (path.isAbsolute(relativePath) || /^[a-zA-Z]:[\\/]/.test(relativePath)) {
    throw new FilesystemSecurityError('Absolute paths are not allowed', 'ABSOLUTE_PATH');
  }

  const normalized = relativePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.some((s) => s === '..')) {
    throw new FilesystemSecurityError('Path traversal is not allowed', 'PATH_TRAVERSAL');
  }

  return segments.join('/') || '.';
}

// -----------------------------------------------------------------------------
// Local (development) sandbox
// -----------------------------------------------------------------------------

/**
 * In-process confinement. NOT an OS sandbox — suitable only for local
 * development; production must use the Docker sandbox.
 */
export class LocalFileSystemSandbox implements IFileSystemSandbox {
  readonly kind = 'local' as const;
  private readonly fs: WorkspaceFilesystem;

  constructor(options: { root: string; maxReadBytes?: number; maxEntries?: number }) {
    this.fs = new WorkspaceFilesystem({
      root: options.root,
      ...(options.maxReadBytes !== undefined ? { maxReadBytes: options.maxReadBytes } : {}),
      ...(options.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}),
    });
  }

  async list(relativeDir = '.', options: { maxEntries?: number } = {}): Promise<SandboxListResult> {
    const result = await this.fs.list(relativeDir, options);
    return {
      entries: result.entries as SandboxEntry[],
      truncated: result.truncated,
      total: result.total,
    };
  }

  read(relativePath: string, options: { maxBytes?: number } = {}): Promise<SandboxReadResult> {
    return this.fs.read(relativePath, options);
  }

  write(relativePath: string, content: string): Promise<{ bytes: number }> {
    return this.fs.write(relativePath, content);
  }

  async healthCheck(): Promise<{ ok: boolean }> {
    return { ok: true };
  }
}

// -----------------------------------------------------------------------------
// Docker sandbox
// -----------------------------------------------------------------------------

export interface DockerSandboxOptions {
  /** Absolute host directory mounted at /workspace (read-write). */
  workspaceHostPath: string;
  image?: string;
  dockerPath?: string;
  /** Per-command wall clock. */
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Container user. Defaults to nobody (65534). */
  user?: string;
}

export const DEFAULT_SANDBOX_IMAGE = 'alpine:3.20';

/**
 * Build the hardened `docker run` argument vector. Exported for tests so the
 * isolation flags are verifiable.
 */
export function buildDockerRunArgs(options: DockerSandboxOptions, shellCommand: string): string[] {
  const image = options.image ?? DEFAULT_SANDBOX_IMAGE;
  const mount = `${path.resolve(options.workspaceHostPath)}:/workspace:rw`;

  return [
    'run',
    '--rm',
    '--interactive',
    '--network',
    'none',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,size=16m,noexec,nosuid',
    '--user',
    options.user ?? '65534:65534',
    '--workdir',
    '/workspace',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    '64m',
    '--memory-swap',
    '64m',
    '--cpus',
    '0.5',
    '--pids-limit',
    '64',
    '-v',
    mount,
    image,
    'sh',
    '-c',
    shellCommand,
  ];
}

function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export class DockerFileSystemSandbox implements IFileSystemSandbox {
  readonly kind = 'docker' as const;
  private readonly options: DockerSandboxOptions;
  private readonly dockerPath: string;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(options: DockerSandboxOptions) {
    if (!options.workspaceHostPath || !path.isAbsolute(options.workspaceHostPath)) {
      throw new SandboxUnavailableError('Sandbox workspace path must be absolute');
    }
    this.options = options;
    this.dockerPath = options.dockerPath ?? 'docker';
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxOutputBytes = options.maxOutputBytes ?? 256 * 1024;
  }

  /** Verify the engine answers and the sandbox image exists. */
  async healthCheck(): Promise<{ ok: boolean; detail?: string }> {
    try {
      await this.runDocker(['version', '--format', '{{.Server.Version}}'], 10_000);
    } catch (error) {
      return { ok: false, detail: `docker engine unavailable: ${(error as Error).message}` };
    }

    const image = this.options.image ?? DEFAULT_SANDBOX_IMAGE;
    try {
      await this.runDocker(['image', 'inspect', image], 10_000);
    } catch {
      return { ok: false, detail: `sandbox image '${image}' is not available locally` };
    }

    return { ok: true };
  }

  async list(
    relativeDir = '.',
    options: { maxEntries?: number } = {}
  ): Promise<SandboxListResult> {
    const safeDir = assertSafeRelativePath(relativeDir);
    const limit = Math.min(options.maxEntries ?? 200, 1000);

    // -1 one-per-line, -p append '/' to directories, -A include dotfiles
    const stdout = await this.runInSandbox(`ls -1pA -- ${quoteShell(safeDir)}`);
    const lines = stdout.split('\n').filter((l) => l.trim().length > 0).slice(0, limit);

    return {
      entries: lines.map((line) =>
        line.endsWith('/')
          ? { name: line.slice(0, -1), type: 'directory' as const }
          : { name: line, type: 'file' as const }
      ),
      truncated: lines.length >= limit,
      total: lines.length,
    };
  }

  async read(relativePath: string, options: { maxBytes?: number } = {}): Promise<SandboxReadResult> {
    const safePath = assertSafeRelativePath(relativePath);
    const limit = Math.min(options.maxBytes ?? this.maxOutputBytes, this.maxOutputBytes);

    const stdout = await this.runInSandbox(
      `head -c ${limit + 1} -- ${quoteShell(safePath)}`
    );

    const buffer = Buffer.from(stdout, 'utf8');
    const truncated = buffer.byteLength > limit;
    const content = truncated ? buffer.subarray(0, limit).toString('utf8') : stdout;

    return { content, bytes: Buffer.byteLength(content, 'utf8'), truncated };
  }

  async write(relativePath: string, content: string): Promise<{ bytes: number }> {
    const safePath = assertSafeRelativePath(relativePath);

    await this.runInSandbox(`cat > ${quoteShell(safePath)}`, content);

    // Verify the write landed (a silent failure would corrupt agent output).
    const check = await this.runInSandbox(
      `test -f ${quoteShell(safePath)} && wc -c < ${quoteShell(safePath)}`
    );
    const written = Number.parseInt(check.trim(), 10);
    if (!Number.isFinite(written)) {
      throw new SandboxUnavailableError(`Sandbox write verification failed for '${safePath}'`);
    }

    return { bytes: written };
  }

  // ---------------------------------------------------------------------------

  private runInSandbox(shellCommand: string, stdin?: string): Promise<string> {
    const args = buildDockerRunArgs(this.options, shellCommand);
    return this.runDocker(args, this.timeoutMs, stdin);
  }

  private runDocker(args: string[], timeoutMs: number, stdin?: string): Promise<string> {
    if (stdin === undefined) {
      return new Promise((resolve, reject) => {
        execFile(
          this.dockerPath,
          args,
          { timeout: timeoutMs, maxBuffer: this.maxOutputBytes * 2, windowsHide: true },
          (error, stdout, stderr) => {
            if (error) {
              reject(
                new SandboxUnavailableError(
                  `Sandbox command failed: ${(stderr || error.message).toString().slice(0, 500)}`
                )
              );
              return;
            }
            resolve(stdout.toString());
          }
        );
      });
    }

    return new Promise((resolve, reject) => {
      const child = spawn(this.dockerPath, args, { windowsHide: true });
      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(new SandboxUnavailableError(`Sandbox command timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < this.maxOutputBytes * 2) stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new SandboxUnavailableError(`Docker spawn failed: ${error.message}`));
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          reject(
            new SandboxUnavailableError(
              `Sandbox command exited with ${code}: ${stderr.slice(0, 500)}`
            )
          );
          return;
        }
        resolve(stdout);
      });

      child.stdin.write(stdin);
      child.stdin.end();
    });
  }
}

/**
 * Resolve the sandbox for an organization.
 *
 * `mode = 'docker'` fails closed: a broken engine/image raises
 * SandboxUnavailableError rather than degrading to host filesystem access.
 */
export async function createFileSystemSandbox(params: {
  mode: 'local' | 'docker';
  workspaceRoot: string;
  image?: string;
  dockerPath?: string;
}): Promise<IFileSystemSandbox> {
  if (params.mode === 'local') {
    return new LocalFileSystemSandbox({ root: params.workspaceRoot });
  }

  const sandbox = new DockerFileSystemSandbox({
    workspaceHostPath: params.workspaceRoot,
    ...(params.image ? { image: params.image } : {}),
    ...(params.dockerPath ? { dockerPath: params.dockerPath } : {}),
  });

  const health = await sandbox.healthCheck();
  if (!health.ok) {
    throw new SandboxUnavailableError(
      health.detail ?? 'Docker sandbox is unavailable; refusing to run filesystem tools'
    );
  }

  return sandbox;
}
