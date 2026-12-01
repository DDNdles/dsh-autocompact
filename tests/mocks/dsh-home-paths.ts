import os from 'node:os';
import path from 'node:path';

export function resolveDshHome(): string {
  return path.join(os.tmpdir(), 'dsh-autocompact-test-home');
}
