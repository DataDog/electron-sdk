import * as fs from 'node:fs';
import * as path from 'node:path';
import { printLog, printError, runMain } from './lib/executionUtils.ts';
import {
  extractVersion,
  readDockerNodeVersion,
  readWindowsNodeChecksum,
  readWindowsNodeVersion,
  verifyWindowsChecksum,
} from './lib/nodeVersion.ts';

const root = path.join(import.meta.dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf-8');

runMain(async () => {
  printLog('Check that node versions across configurations are matching...\n');

  const windowsScript = read('ci/windows/install-tools.ps1');
  const versions = {
    docker: readDockerNodeVersion(read('Dockerfile')),
    volta: (JSON.parse(read('package.json')) as { volta: { node: string } }).volta.node,
    windows: readWindowsNodeVersion(windowsScript),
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

  const windowsChecksum = readWindowsNodeChecksum(windowsScript);
  printLog(`windows checksum: ${windowsChecksum}`);
  const checksumResult = await verifyWindowsChecksum({ version: versions.windows, expectedHash: windowsChecksum });
  if (!checksumResult.ok) {
    printError(`${checksumResult.message}\n`);
    process.exit(1);
  }
});
