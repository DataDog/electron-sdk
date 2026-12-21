import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { command } from './command.ts';
import { printLog } from './executionUtils.ts';
import { getGeneratedTargetRoot, type CompatibilityTarget } from './compatibility.ts';

/** Builds the maintained Vite app in a separate, non-hoisted pnpm installation. */
export async function preparePnpmIntegration(target?: CompatibilityTarget): Promise<void> {
  const root = join(import.meta.dirname, '../..');
  const source = join(root, 'e2e/integration/apps/electron-builder-vite');
  const destination = target
    ? join(getGeneratedTargetRoot(target.id), 'integration-apps/electron-builder-vite/pnpm-plugin-copy')
    : join(root, 'e2e/integration/generated/electron-builder-vite/pnpm');

  // Node must not find the checkout's hoisted dependencies above the installed packages.
  const virtualStore = join(
    tmpdir(),
    `electron-sdk-pnpm-${createHash('sha256').update(destination).digest('hex').slice(0, 12)}`
  );

  const pnpmManifest = createRequire(import.meta.url).resolve('pnpm/package.json');
  // pnpm keeps this Node.js launcher for Corepack; its package bin is a native binary.
  const pnpm = join(dirname(pnpmManifest), 'bin/pnpm.mjs');

  printLog('\n=== Preparing isolated pnpm plugin-copy integration app ===');

  await fs.rm(destination, { recursive: true, force: true });
  await fs.rm(virtualStore, { recursive: true, force: true });
  await fs.mkdir(destination, { recursive: true });

  for (const file of [
    'src',
    'vite.main.config.ts',
    'vite.preload.config.ts',
    'vite.renderer.config.ts',
    'workflow.ts',
  ]) {
    await fs.cp(join(source, file), join(destination, file), { recursive: true });
  }

  for (const file of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
    await fs.copyFile(join(source, 'pnpm', file), join(destination, file));
  }

  if (target) {
    const manifest = join(destination, 'package.json');
    const pkg = JSON.parse(await fs.readFile(manifest, 'utf8'));

    pkg.dependencies['@datadog/electron-sdk'] = 'file:../../../compatibility-sdk.tgz';
    pkg.devDependencies.electron =
      target.dependency === 'electron' ? target.version : `npm:${target.dependency}@${target.version}`;

    await fs.writeFile(manifest, `${JSON.stringify(pkg, null, 2)}\n`);
  }

  // The SDK tarball is rebuilt for each run, so refresh its lockfile integrity in the disposable installation.
  command`node ${pnpm} install --no-frozen-lockfile --virtual-store-dir ${virtualStore}`
    .withCurrentWorkingDirectory(destination)
    .withLogs()
    .run();

  command`node ${pnpm} run build`.withCurrentWorkingDirectory(destination).withLogs().run();
}
