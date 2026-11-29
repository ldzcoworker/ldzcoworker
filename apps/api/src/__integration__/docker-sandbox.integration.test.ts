// =============================================================================
// INTEGRATION — Docker Filesystem Sandbox (real engine)
// =============================================================================
// These tests fail loudly when Docker is unavailable: they never silently skip.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  DockerFileSystemSandbox,
  buildDockerRunArgs,
  createFileSystemSandbox,
  SandboxUnavailableError,
  assertSafeRelativePath,
} from '@ai-coworker/agent-runtime';

function runDocker(args: string[], timeout = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('docker', args, { timeout, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.toString() || error.message));
      else resolve(stdout.toString());
    });
  });
}

describe('INTEGRATION: Docker filesystem sandbox', () => {
  let workspace: string;
  let sandbox: DockerFileSystemSandbox;

  beforeAll(async () => {
    try {
      await runDocker(['version', '--format', '{{.Server.Version}}'], 15_000);
      await runDocker(['image', 'inspect', 'alpine:3.20'], 15_000);
    } catch (error) {
      throw new Error(
        'The Docker sandbox integration suite requires a running Docker engine and the ' +
          `alpine:3.20 image. ${error instanceof Error ? error.message : String(error)}`
      );
    }

    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'ac-sandbox-'));
    sandbox = new DockerFileSystemSandbox({ workspaceHostPath: workspace, image: 'alpine:3.20' });

    const health = await sandbox.healthCheck();
    expect(health.ok).toBe(true);
  });

  afterAll(async () => {
    await fs.rm(workspace, { recursive: true, force: true }).catch(() => {});
  });

  it('reports healthy only when engine and image are available', async () => {
    await expect(sandbox.healthCheck()).resolves.toMatchObject({ ok: true });
  });

  it('writes and reads a file inside an isolated container', async () => {
    const result = await sandbox.write('hello.txt', 'sandboxed content');
    expect(result.bytes).toBeGreaterThan(0);

    // The file is visible on the host bind mount.
    const hostContent = await fs.readFile(path.join(workspace, 'hello.txt'), 'utf8');
    expect(hostContent).toBe('sandboxed content');

    const read = await sandbox.read('hello.txt');
    expect(read.content).toBe('sandboxed content');
    expect(read.truncated).toBe(false);
  });

  it('lists directory entries', async () => {
    await sandbox.write('a.txt', 'a');
    await fs.mkdir(path.join(workspace, 'sub'), { recursive: true });

    const listing = await sandbox.list('.');
    const names = listing.entries.map((e) => e.name);
    expect(names).toContain('hello.txt');
    expect(listing.entries.find((e) => e.name === 'sub')?.type).toBe('directory');
  });

  it('rejects path traversal before touching the container', async () => {
    await expect(sandbox.read('../../etc/passwd')).rejects.toThrow(/traversal/i);
  });

  it('rejects absolute paths', async () => {
    await expect(sandbox.read('/etc/passwd')).rejects.toThrow(/absolute/i);
  });

  it('truncates oversized reads', async () => {
    await sandbox.write('big.txt', 'x'.repeat(5_000));
    const read = await sandbox.read('big.txt', { maxBytes: 100 });
    expect(read.truncated).toBe(true);
    expect(read.content.length).toBeLessThanOrEqual(100);
  });

  it('runs with network disabled (no egress from the sandbox)', async () => {
    const args = buildDockerRunArgs(
      { workspaceHostPath: workspace },
      'wget -T 3 -q -O- http://example.com >/dev/null 2>&1; echo "exit:$?"'
    );

    const stdout = await runDocker(args);
    // Non-zero exit proves the network namespace has no route/DNS.
    expect(stdout.trim()).not.toBe('exit:0');
  });

  it('uses a read-only root filesystem and non-root user', async () => {
    const args = buildDockerRunArgs(
      { workspaceHostPath: workspace },
      'id -u; touch /not-allowed 2>/dev/null && echo WRITABLE || echo READONLY'
    );
    const stdout = await runDocker(args);
    expect(stdout).toContain('65534');
    expect(stdout).toContain('READONLY');
  });

  it('fails closed when the sandbox image is missing', async () => {
    const broken = new DockerFileSystemSandbox({
      workspaceHostPath: workspace,
      image: 'definitely-not-a-real-image:0.0.1',
    });

    const health = await broken.healthCheck();
    expect(health.ok).toBe(false);

    await expect(
      createFileSystemSandbox({
        mode: 'docker',
        workspaceRoot: workspace,
        image: 'definitely-not-a-real-image:0.0.1',
      })
    ).rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  it('validates relative paths with the shared guard', () => {
    expect(assertSafeRelativePath('./a/b.txt')).toBe('a/b.txt');
    expect(() => assertSafeRelativePath('../x')).toThrow();
    expect(() => assertSafeRelativePath('C:\\x')).toThrow();
  });
});
