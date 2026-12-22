import fs from 'node:fs';
import path from 'node:path';

/**
 * Integration apps commit no lockfile and live inside the repository, so Yarn would treat them as part of
 * the root project. An empty lockfile makes each app its own project and resolves its dependencies fresh.
 */
export function resetYarnLockfile(appDir: string): void {
  fs.writeFileSync(path.join(appDir, 'yarn.lock'), '');
}
