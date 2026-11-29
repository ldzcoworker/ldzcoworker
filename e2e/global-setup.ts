import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { BACKEND_ENV } from './env';

const STATE_DIR = path.resolve('.e2e');
const STATE_FILE = path.join(STATE_DIR, 'worker.json');

export default async function globalSetup(): Promise<void> {
  mkdirSync(STATE_DIR, { recursive: true });
  mkdirSync(path.resolve('.e2e/workspace'), { recursive: true });

  const child = spawn('pnpm', ['--filter', '@ai-coworker/worker', 'dev'], {
    env: {
      ...process.env,
      ...BACKEND_ENV,
      TOOL_WORKSPACE_ROOT: path.resolve('.e2e/workspace'),
    },
    shell: true,
    stdio: 'ignore',
  });

  writeFileSync(
    STATE_FILE,
    JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }),
    'utf8'
  );

  // Allow the worker to connect and register its heartbeat.
  await new Promise((resolve) => setTimeout(resolve, 7_000));
}
