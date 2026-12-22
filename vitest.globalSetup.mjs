import { createRequire } from 'node:module';

// Since Electron 42, the binary downloads on the first `require('electron')`. Loading it once before the
// workers start keeps parallel test files from racing on that download.
export default function setup() {
  createRequire(import.meta.url)('electron');
}
