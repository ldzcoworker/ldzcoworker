import { execSync } from 'node:child_process';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';

const STATE_FILE = path.resolve('.e2e/worker.json');

export default async function globalTeardown(): Promise<void> {
  if (existsSync(STATE_FILE)) {
    try {
      const state = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as { pid?: number };
      if (state.pid) {
        // Kill the whole process tree so `tsx watch` children exit too.
        execSync(`taskkill /PID ${state.pid} /T /F`, { stdio: 'ignore' });
      }
    } catch {
      /* already gone */
    }
    rmSync(STATE_FILE, { force: true });
  }

  // Remove the workspace written by the filesystem tool.
  rmSync(path.resolve('.e2e/workspace'), { recursive: true, force: true });
}
