// =============================================================================
// Workspace Filesystem — Root-Confined File Access
// =============================================================================
// All paths are resolved and verified against an absolute workspace root.
// Traversal, absolute paths, and symlink escapes are rejected.
//
// LIMITATION: this is an in-process confinement layer, not OS-level sandboxing.

import fs from 'node:fs/promises';
import path from 'node:path';

export class FilesystemSecurityError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = 'FilesystemSecurityError';
  }
}

export interface WorkspaceOptions {
  root: string;
  maxReadBytes?: number;
  maxEntries?: number;
  allowedExtensions?: string[];
}

const DEFAULT_MAX_READ_BYTES = 256 * 1024;
const DEFAULT_MAX_ENTRIES = 200;

export class WorkspaceFilesystem {
  private readonly root: string;
  private readonly maxReadBytes: number;
  private readonly maxEntries: number;
  private readonly allowedExtensions?: string[];

  constructor(options: WorkspaceOptions) {
    if (!options.root || !path.isAbsolute(options.root)) {
      throw new FilesystemSecurityError(
        'Workspace root must be an absolute path',
        'INVALID_WORKSPACE_ROOT'
      );
    }
    this.root = path.resolve(options.root);
    this.maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.allowedExtensions = options.allowedExtensions;
  }

  get workspaceRoot(): string {
    return this.root;
  }

  /**
   * Resolve a relative path inside the workspace.
   * Rejects absolute paths, traversal, NUL bytes, and symlink escapes.
   */
  async resolveSafePath(relativePath: string): Promise<string> {
    if (typeof relativePath !== 'string' || relativePath.length === 0) {
      throw new FilesystemSecurityError('Path is required', 'INVALID_PATH');
    }
    if (relativePath.includes('\0')) {
      throw new FilesystemSecurityError('Path contains NUL byte', 'INVALID_PATH');
    }
    if (path.isAbsolute(relativePath) || /^[a-zA-Z]:[\\/]/.test(relativePath)) {
      throw new FilesystemSecurityError('Absolute paths are not allowed', 'ABSOLUTE_PATH');
    }

    const resolved = path.resolve(this.root, relativePath);

    // Lexical containment check
    if (!this.isInsideRoot(resolved)) {
      throw new FilesystemSecurityError(
        `Path escapes the workspace root: ${relativePath}`,
        'PATH_TRAVERSAL'
      );
    }

    // Symlink-safe containment check (real path of the deepest existing ancestor)
    const realTarget = await this.realpathWithinRoot(resolved);
    if (!this.isInsideRoot(realTarget)) {
      throw new FilesystemSecurityError(
        `Path resolves outside the workspace root: ${relativePath}`,
        'SYMLINK_ESCAPE'
      );
    }

    return realTarget;
  }

  private isInsideRoot(candidate: string): boolean {
    const rel = path.relative(this.root, candidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  /**
   * Resolve the real path of the closest existing ancestor and re-append the
   * remaining segments, so non-existent files can still be checked safely.
   */
  private async realpathWithinRoot(candidate: string): Promise<string> {
    let current = candidate;
    const tail: string[] = [];

    for (;;) {
      try {
        const real = await fs.realpath(current);
        return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return candidate; // reached filesystem root
        tail.push(path.basename(current));
        current = parent;
      }
    }
  }

  async list(relativeDir = '.', options: { maxEntries?: number } = {}) {
    const dir = await this.resolveSafePath(relativeDir);
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) {
      throw new FilesystemSecurityError('Not a directory', 'NOT_A_DIRECTORY');
    }

    const limit = Math.min(options.maxEntries ?? this.maxEntries, this.maxEntries);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const sliced = entries.slice(0, limit);

    return {
      entries: await Promise.all(
        sliced.map(async (entry) => {
          const full = path.join(dir, entry.name);
          let size: number | undefined;
          try {
            const s = await fs.lstat(full);
            size = s.size;
          } catch {
            size = undefined;
          }
          return {
            name: entry.name,
            type: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'file',
            ...(size !== undefined ? { size } : {}),
          };
        })
      ),
      truncated: entries.length > limit,
      total: entries.length,
    };
  }

  async read(relativePath: string, options: { maxBytes?: number } = {}) {
    const file = await this.resolveSafePath(relativePath);

    const stat = await fs.stat(file);
    if (!stat.isFile()) {
      throw new FilesystemSecurityError('Not a regular file', 'NOT_A_FILE');
    }

    if (this.allowedExtensions && this.allowedExtensions.length > 0) {
      const ext = path.extname(file).toLowerCase();
      if (!this.allowedExtensions.includes(ext)) {
        throw new FilesystemSecurityError(
          `File extension '${ext}' is not allowed`,
          'EXTENSION_NOT_ALLOWED'
        );
      }
    }

    const limit = Math.min(options.maxBytes ?? this.maxReadBytes, this.maxReadBytes);
    const size = Math.min(stat.size, limit);
    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(size);
      await handle.read(buffer, 0, size, 0);
      return { content: buffer.toString('utf8'), bytes: size, truncated: stat.size > limit };
    } finally {
      await handle.close();
    }
  }

  async write(relativePath: string, content: string): Promise<{ bytes: number }> {
    const file = await this.resolveSafePath(relativePath);
    const data = Buffer.from(content, 'utf8');
    if (data.byteLength > this.maxReadBytes) {
      throw new FilesystemSecurityError(
        `Content exceeds maximum size of ${this.maxReadBytes} bytes`,
        'CONTENT_TOO_LARGE'
      );
    }
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
    return { bytes: data.byteLength };
  }
}
