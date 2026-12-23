import * as fs from 'node:fs';
import * as path from 'node:path';
import { printLog, printError, runMain } from './lib/executionUtils.ts';
import { extractVersion, readDockerNodeVersion, readWindowsNodeVersion } from './lib/nodeVersion.ts';

const root = path.join(import.meta.dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf-8');

runMain(() => {
  printLog('Check that node versions across configurations are matching...\n');

  const versions = {
    docker: readDockerNodeVersion(read('Dockerfile')),
    volta: (JSON.parse(read('package.json')) as { volta: { node: string } }).volta.node,
    windows: readWindowsNodeVersion(read('ci/windows/install-tools.ps1')),
    process: extractVersion(process.version, 'process.version'),
  };
  for (const [source, version] of Object.entries(versions)) {
    printLog(`${source}: ${version}`);
  }

  if (new Set(Object.values(versions)).size > 1) {
    printError('Different node versions detected!\n');
    printError('Ensure to:');
    printError(`- run 'volta pin node@${versions.docker}'`);
    printError("- update '$nodeVersion' and '$expectedHash' in 'ci/windows/install-tools.ps1'");
    printError("- bump 'CI_IMAGE' and run the 'build-container-image' gitlab job\n");
    process.exit(1);
  }
});
