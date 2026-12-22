/**
 * Installs dependencies for all integration test apps and prepares them for testing.
 *
 * For each app under e2e/integration/apps/:
 *   - Runs `yarn install`
 *   - Runs `yarn package`
 * Then builds a separate isolated pnpm variant of the maintained Vite app.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { command } from './lib/command.ts';
import { printLog, runMain } from './lib/executionUtils.ts';
import { preparePnpmIntegration } from './lib/pnpmIntegration.ts';
import { resetYarnLockfile } from './lib/yarnProject.ts';

const appsDir = path.join(import.meta.dirname, '../e2e/integration/apps');
const packageOutputDirectories = ['dist', 'out', '.vite', '.webpack'];

runMain(async () => {
  const apps = fs
    .readdirSync(appsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  for (const app of apps) {
    const appDir = path.join(appsDir, app);
    const yarnConfigPath = path.join(appDir, '.yarnrc.yml');
    const yarnConfig = fs.existsSync(yarnConfigPath) ? fs.readFileSync(yarnConfigPath) : undefined;

    try {
      printLog(`\n=== Installing ${app} ===`);
      // Integration apps commit no lockfile, and Yarn enables immutable installs on CI by default.
      resetYarnLockfile(appDir);
      command`yarn install --no-immutable`.withCurrentWorkingDirectory(appDir).withLogs().run();

      printLog(`\n=== Packaging ${app} ===`);
      for (const outputDirectory of packageOutputDirectories) {
        fs.rmSync(path.join(appDir, outputDirectory), { recursive: true, force: true });
      }
      command`yarn package`.withCurrentWorkingDirectory(appDir).withLogs().run();
    } finally {
      // Yarn may update compatibility settings while installing. Preserve the developer's original
      // configuration after packaging.
      if (yarnConfig) {
        fs.writeFileSync(yarnConfigPath, yarnConfig);
      }
    }
  }

  await preparePnpmIntegration();
  printLog('\nAll integration apps ready.');
});
