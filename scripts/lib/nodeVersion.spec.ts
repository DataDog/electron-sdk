import { describe, expect, it } from 'vitest';
import { extractVersion, readDockerNodeVersion, readWindowsNodeVersion } from './nodeVersion.ts';

describe('readDockerNodeVersion', () => {
  it('reads the version from the node base image', () => {
    expect(readDockerNodeVersion('# comment\nFROM node:24.24.0-bookworm-slim\nRUN true\n')).toBe('24.24.0');
  });

  it('reads the version from a mirrored node base image', () => {
    expect(readDockerNodeVersion('FROM registry.ddbuild.io/images/mirror/node:24.24.0-bookworm-slim\n')).toBe(
      '24.24.0'
    );
  });

  it('fails without a node base image', () => {
    expect(() => readDockerNodeVersion('FROM debian:bookworm\n')).toThrow('Dockerfile');
  });
});

describe('readWindowsNodeVersion', () => {
  it('reads the version installed by the Windows script', () => {
    expect(readWindowsNodeVersion('$nodeVersion = \'24.24.0\'\n$nodeArchive = "node-v$nodeVersion-win-x64"\n')).toBe(
      '24.24.0'
    );
  });

  it('fails without a node version assignment', () => {
    expect(() => readWindowsNodeVersion('$other = 1\n')).toThrow('install-tools.ps1');
  });
});

describe('extractVersion', () => {
  it('drops the v prefix of process.version', () => {
    expect(extractVersion('v24.24.0', 'process')).toBe('24.24.0');
  });
});
