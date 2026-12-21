import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { resetYarnLockfile } from './yarnProject.ts';

let appDir: string;

beforeEach(() => {
  appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yarn-project-'));
});

afterEach(() => {
  fs.rmSync(appDir, { recursive: true, force: true });
});

it('creates an empty lockfile so Yarn treats the app as its own project', () => {
  resetYarnLockfile(appDir);

  expect(fs.readFileSync(path.join(appDir, 'yarn.lock'), 'utf8')).toBe('');
});

it('discards a lockfile left by a previous install', () => {
  fs.writeFileSync(path.join(appDir, 'yarn.lock'), '"electron@npm:41.1.0":\n  version: 41.1.0\n');

  resetYarnLockfile(appDir);

  expect(fs.readFileSync(path.join(appDir, 'yarn.lock'), 'utf8')).toBe('');
});
