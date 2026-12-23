import { describe, expect, it, vi } from 'vitest';
import {
  extractVersion,
  findPublishedChecksum,
  readDockerNodeVersion,
  readWindowsNodeChecksum,
  readWindowsNodeVersion,
  verifyWindowsChecksum,
} from './nodeVersion.ts';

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

describe('readWindowsNodeChecksum', () => {
  it('reads the expected archive checksum', () => {
    const hash = 'a'.repeat(64);
    expect(readWindowsNodeChecksum(`$nodeVersion = '24.24.0'\n$expectedHash = '${hash}'\n`)).toBe(hash);
  });

  it('reads a checksum that is not lowercase hex, so the comparison can report it', () => {
    expect(readWindowsNodeChecksum("$expectedHash = 'ABC'\n")).toBe('ABC');
  });

  it('fails without a checksum assignment', () => {
    expect(() => readWindowsNodeChecksum("$nodeVersion = '24.24.0'\n")).toThrow('checksum');
  });
});

describe('findPublishedChecksum', () => {
  const shasums = [
    `${'1'.repeat(64)}  node-v24.24.0-linux-x64.tar.xz`,
    `${'2'.repeat(64)}  node-v24.24.0-win-x64.zip`,
    `${'3'.repeat(64)}  node-v24.24.0-win-x64.7z`,
  ].join('\n');

  it('returns the checksum published for the file', () => {
    expect(findPublishedChecksum(shasums, 'node-v24.24.0-win-x64.zip')).toBe('2'.repeat(64));
  });

  it('returns undefined when the file is not listed', () => {
    expect(findPublishedChecksum(shasums, 'node-v24.25.0-win-x64.zip')).toBeUndefined();
  });
});

describe('extractVersion', () => {
  it('drops the v prefix of process.version', () => {
    expect(extractVersion('v24.24.0', 'process')).toBe('24.24.0');
  });
});

describe('verifyWindowsChecksum', () => {
  const published = '9'.repeat(64);
  const shasums = `${'1'.repeat(64)}  node-v24.24.0-linux-x64.tar.xz\n${published}  node-v24.24.0-win-x64.zip\n`;
  const respondWith = (response: Response) => vi.fn<typeof fetch>().mockResolvedValue(response);

  it('passes when the expected checksum matches the published one', async () => {
    const fetchImplementation = respondWith(new Response(shasums));

    await expect(
      verifyWindowsChecksum({ version: '24.24.0', expectedHash: published, fetchImplementation })
    ).resolves.toEqual({ ok: true });
    expect(fetchImplementation).toHaveBeenCalledWith('https://nodejs.org/dist/v24.24.0/SHASUMS256.txt');
  });

  it('reports the published checksum on a mismatch', async () => {
    const result = await verifyWindowsChecksum({
      version: '24.24.0',
      expectedHash: 'a'.repeat(64),
      fetchImplementation: respondWith(new Response(shasums)),
    });

    expect(result).toEqual({ ok: false, message: expect.stringContaining(`to '${published}'`) });
  });

  it('reports an archive missing from the published list without suggesting a value', async () => {
    const result = await verifyWindowsChecksum({
      version: '24.25.0',
      expectedHash: published,
      fetchImplementation: respondWith(new Response(shasums)),
    });

    expect(result).toEqual({
      ok: false,
      message: 'node-v24.25.0-win-x64.zip is not listed in https://nodejs.org/dist/v24.25.0/SHASUMS256.txt.',
    });
  });

  it('fails with the URL when the download is rejected', async () => {
    await expect(
      verifyWindowsChecksum({
        version: '24.24.0',
        expectedHash: published,
        fetchImplementation: respondWith(new Response('Not Found', { status: 404 })),
      })
    ).rejects.toThrow('Could not download https://nodejs.org/dist/v24.24.0/SHASUMS256.txt');
  });
});
