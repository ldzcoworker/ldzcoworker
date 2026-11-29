// =============================================================================
// Sandbox Tests — Filesystem Confinement & SSRF Guard
// =============================================================================

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceFilesystem, FilesystemSecurityError } from './environments/filesystem.js';
import { assertSafeUrl, isPrivateAddress, SsrfError } from './security/url-guard.js';

// ---------------------------------------------------------------------------
// Filesystem confinement
// ---------------------------------------------------------------------------

describe('WorkspaceFilesystem', () => {
  let tmpRoot: string;
  let outsideDir: string;
  let workspace: WorkspaceFilesystem;
  let symlinkWorks = false;

  beforeAll(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ac-ws-'));
    tmpRoot = path.join(base, 'workspace');
    outsideDir = path.join(base, 'outside');
    await fs.mkdir(tmpRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    await fs.writeFile(path.join(tmpRoot, 'notes.txt'), 'hello workspace');
    await fs.writeFile(path.join(tmpRoot, 'data.json'), '{"a":1}');
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'TOP SECRET');
    await fs.mkdir(path.join(tmpRoot, 'sub'), { recursive: true });

    workspace = new WorkspaceFilesystem({ root: tmpRoot, allowedExtensions: ['.txt', '.json'] });

    // Symlink creation may require elevated privileges on Windows.
    try {
      await fs.symlink(outsideDir, path.join(tmpRoot, 'escape'));
      symlinkWorks = true;
    } catch {
      symlinkWorks = false;
    }
  });

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    await fs.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
  });

  it('reads a file inside the workspace', async () => {
    const result = await workspace.read('notes.txt');
    expect(result.content).toBe('hello workspace');
  });

  it('lists a directory', async () => {
    const result = await workspace.list('.');
    expect(result.entries.some((e) => e.name === 'notes.txt')).toBe(true);
  });

  it('rejects parent-directory traversal', async () => {
    await expect(workspace.read('../outside/secret.txt')).rejects.toBeInstanceOf(
      FilesystemSecurityError
    );
    await expect(workspace.read('../outside/secret.txt')).rejects.toMatchObject({
      code: 'PATH_TRAVERSAL',
    });
  });

  it('rejects nested traversal attempts', async () => {
    await expect(workspace.read('sub/../../outside/secret.txt')).rejects.toBeInstanceOf(
      FilesystemSecurityError
    );
  });

  it('rejects absolute paths', async () => {
    const absolute = path.join(outsideDir, 'secret.txt');
    await expect(workspace.read(absolute)).rejects.toMatchObject({ code: 'ABSOLUTE_PATH' });
  });

  it('rejects NUL bytes in paths', async () => {
    await expect(workspace.read('notes\0.txt')).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });

  it('rejects disallowed extensions', async () => {
    await fs.writeFile(path.join(tmpRoot, 'script.exe'), 'bin');
    await expect(workspace.read('script.exe')).rejects.toMatchObject({
      code: 'EXTENSION_NOT_ALLOWED',
    });
  });

  it('rejects symlinks that escape the root', async () => {
    if (!symlinkWorks) {
      // Environment cannot create symlinks; assertion is not applicable.
      expect(true).toBe(true);
      return;
    }
    await expect(workspace.read('escape/secret.txt')).rejects.toMatchObject({
      code: 'SYMLINK_ESCAPE',
    });
  });

  it('writes inside the workspace', async () => {
    const result = await workspace.write('out.txt', 'written');
    expect(result.bytes).toBe(7);
    const readBack = await workspace.read('out.txt');
    expect(readBack.content).toBe('written');
  });

  it('rejects writes outside the workspace', async () => {
    await expect(workspace.write('../outside/pwned.txt', 'x')).rejects.toBeInstanceOf(
      FilesystemSecurityError
    );
  });

  it('rejects a filesystem root that is not absolute', () => {
    expect(() => new WorkspaceFilesystem({ root: 'relative/path' })).toThrow(
      FilesystemSecurityError
    );
  });
});

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

describe('SSRF guard', () => {
  const publicResolver = async () => [{ address: '93.184.216.34' }];

  it('classifies private and reserved addresses', () => {
    expect(isPrivateAddress('127.0.0.1')).toBe(true);
    expect(isPrivateAddress('10.1.2.3')).toBe(true);
    expect(isPrivateAddress('192.168.0.5')).toBe(true);
    expect(isPrivateAddress('172.16.0.1')).toBe(true);
    expect(isPrivateAddress('169.254.169.254')).toBe(true);
    expect(isPrivateAddress('::1')).toBe(true);
    expect(isPrivateAddress('fd00::1')).toBe(true);
    expect(isPrivateAddress('93.184.216.34')).toBe(false);
  });

  it('allows a public URL on an allowed domain', async () => {
    const url = await assertSafeUrl('https://example.com/path', {
      allowedDomains: ['example.com'],
      resolve: publicResolver,
    });
    expect(url.hostname).toBe('example.com');
  });

  it('denies when the allowlist is empty (default deny)', async () => {
    await expect(
      assertSafeUrl('https://example.com', { resolve: publicResolver })
    ).rejects.toBeInstanceOf(SsrfError);
  });

  it('denies a domain outside the allowlist', async () => {
    await expect(
      assertSafeUrl('https://evil.com', { allowedDomains: ['example.com'], resolve: publicResolver })
    ).rejects.toMatchObject({ code: 'DOMAIN_NOT_ALLOWED' });
  });

  it('denies loopback by literal IP', async () => {
    await expect(
      assertSafeUrl('http://127.0.0.1/admin', {
        allowedDomains: ['127.0.0.1'],
        resolve: publicResolver,
      })
    ).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
  });

  it('denies cloud metadata endpoints', async () => {
    await expect(
      assertSafeUrl('http://169.254.169.254/latest/meta-data', {
        allowedDomains: ['169.254.169.254'],
        resolve: publicResolver,
      })
    ).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
  });

  it('denies hostnames that resolve to private addresses', async () => {
    await expect(
      assertSafeUrl('https://example.com', {
        allowedDomains: ['example.com'],
        resolve: async () => [{ address: '10.0.0.5' }],
      })
    ).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
  });

  it('denies localhost and .internal hostnames', async () => {
    await expect(
      assertSafeUrl('http://localhost:8080', { allowedDomains: ['localhost'], resolve: publicResolver })
    ).rejects.toMatchObject({ code: 'BLOCKED_HOST' });

    await expect(
      assertSafeUrl('http://metadata.google.internal', {
        allowedDomains: ['google.internal'],
        resolve: publicResolver,
      })
    ).rejects.toMatchObject({ code: 'BLOCKED_HOST' });
  });

  it('denies non-HTTP protocols', async () => {
    await expect(
      assertSafeUrl('file:///etc/passwd', { allowedDomains: ['etc'], resolve: publicResolver })
    ).rejects.toMatchObject({ code: 'PROTOCOL_NOT_ALLOWED' });
  });

  it('denies URL credentials', async () => {
    await expect(
      assertSafeUrl('https://user:pass@example.com', {
        allowedDomains: ['example.com'],
        resolve: publicResolver,
      })
    ).rejects.toMatchObject({ code: 'URL_CREDENTIALS' });
  });

  it('denies when DNS resolution fails', async () => {
    await expect(
      assertSafeUrl('https://example.com', {
        allowedDomains: ['example.com'],
        resolve: async () => {
          throw new Error('ENOTFOUND');
        },
      })
    ).rejects.toMatchObject({ code: 'DNS_RESOLUTION_FAILED' });
  });
});
