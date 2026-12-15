import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';

vi.mock('node:fs/promises', () => ({
  access: vi.fn(),
  chmod: vi.fn(),
  cp: vi.fn(),
  mkdir: vi.fn(),
  mkdtemp: vi.fn(),
  readFile: vi.fn(),
  readdir: vi.fn(),
  realpath: vi.fn(),
  rename: vi.fn(),
  rm: vi.fn(),
  stat: vi.fn(),
  unlink: vi.fn(),
  writeFile: vi.fn(),
}));
vi.mock('node:module', () => ({ createRequire: vi.fn() }));

import { copyRuntimeDependencies } from './copyRuntimeDependencies';

const source = resolve('packages');
const output = resolve('output');
const staging = join(output, 'node_modules/.datadog-runtime-test');
const tracerBackup = join(output, 'node_modules/.datadog-runtime-test-dd-trace-electron-previous');
const tracer = join(source, 'tracer');
const sdk = join(source, 'sdk');
const plugin = join(sdk, 'dist/plugin.cjs');
const manifests = new Map<
  string,
  { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }
>();
const resolutions = new Map<string, Record<string, string>>();

describe('copyRuntimeDependencies', () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    vi.resetAllMocks();
    manifests.clear();
    resolutions.clear();
    vi.mocked(fs.readdir).mockResolvedValue([]);
    vi.mocked(fs.stat).mockResolvedValue({ mode: 0o755 } as Stats);
    vi.mocked(fs.mkdtemp).mockResolvedValue(staging);
    vi.mocked(fs.realpath).mockImplementation((file) => Promise.resolve(resolve(String(file))));
    manifests.set(tracer, {});
    manifests.set(sdk, { dependencies: { 'dd-trace-electron': '1' } });
    resolutions.set(plugin, { 'dd-trace-electron': tracer, '@datadog/electron-sdk': sdk });
    resolutions.set(join(sdk, 'package.json'), { 'dd-trace-electron': tracer });
    vi.mocked(createRequire).mockImplementation((file) => {
      const resolver = vi.fn() as unknown as NodeRequire;
      resolver.resolve = vi.fn((request: string) => {
        const name = request.replace(/\/package.json$/, '');
        const directory = resolutions.get(String(file))?.[name];
        if (!directory) throw new Error(`Cannot find '${request}' from '${String(file)}'`);
        return join(directory, request.endsWith('/package.json') ? 'package.json' : 'index.js');
      }) as unknown as NodeRequire['resolve'];
      return resolver;
    });
    vi.mocked(fs.readFile).mockImplementation((file) => {
      const manifest = manifests.get(dirname(file as string));
      if (!manifest) return Promise.reject(new Error(`Missing manifest: ${file as string}`));
      return Promise.resolve(JSON.stringify(manifest));
    });
  });

  it.each(['same directory', 'symlinked directory'])('preserves the installed packages in the %s', async (layout) => {
    const installedTracer = layout === 'same directory' ? join(output, 'node_modules/dd-trace-electron') : tracer;
    const installedSdk = layout === 'same directory' ? join(output, 'node_modules/@datadog/electron-sdk') : sdk;
    manifests.set(installedTracer, {});
    manifests.set(installedSdk, {});
    resolutions.set(plugin, { 'dd-trace-electron': installedTracer, '@datadog/electron-sdk': installedSdk });
    vi.mocked(fs.realpath).mockImplementation((file) => {
      if (file === join(output, 'node_modules/dd-trace-electron')) return Promise.resolve(installedTracer);
      if (file === join(output, 'node_modules/@datadog/electron-sdk')) return Promise.resolve(installedSdk);
      return Promise.resolve(resolve(String(file)));
    });

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect(fs.rm).not.toHaveBeenCalled();
    expect(fs.cp).not.toHaveBeenCalled();
    expect(fs.chmod).not.toHaveBeenCalled();
  });

  it('leaves an isolated installation untouched when only the SDK is a root dependency', async () => {
    vi.mocked(fs.realpath).mockImplementation((file) => {
      if (file === join(output, 'node_modules/dd-trace-electron')) {
        return Promise.reject(Object.assign(new Error('Transitive dependency is not hoisted'), { code: 'ENOENT' }));
      }
      if (file === join(output, 'node_modules/@datadog/electron-sdk')) return Promise.resolve(sdk);
      return Promise.resolve(resolve(String(file)));
    });

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.mkdtemp).not.toHaveBeenCalled();
    expect(fs.cp).not.toHaveBeenCalled();
    expect(fs.rename).not.toHaveBeenCalled();
    expect(fs.rm).not.toHaveBeenCalled();
  });

  it('resolves each dependency from its parent and stages a self-contained nested tree', async () => {
    const child = join(source, 'child');
    manifests.set(tracer, { dependencies: { child: '1' } });
    manifests.set(child, {});
    resolutions.set(join(tracer, 'package.json'), { child });

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect(fs.cp).toHaveBeenCalledWith(child, join(staging, 'dd-trace-electron/node_modules/child'), expect.anything());
    const options = vi.mocked(fs.cp).mock.calls[0][2]!;
    expect(options.recursive).toBe(true);
    expect(options.dereference).toBe(true);
    expect(options.filter!(join(tracer, 'node_modules'), '')).toBe(false);
    expect(options.filter!(join(tracer, 'vendor/node_modules'), '')).toBe(true);
    expect(fs.cp).toHaveBeenCalledTimes(3);
  });

  it('preserves distinct versions of a dependency required by different parents', async () => {
    const sharedV1 = join(source, 'shared-v1');
    const sharedV2 = join(source, 'shared-v2');
    manifests.set(tracer, { dependencies: { shared: '1' } });
    manifests.set(sdk, { dependencies: { shared: '2' } });
    manifests.set(sharedV1, {});
    manifests.set(sharedV2, {});
    resolutions.set(join(tracer, 'package.json'), { shared: sharedV1 });
    resolutions.set(join(sdk, 'package.json'), { shared: sharedV2 });

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect(fs.cp).toHaveBeenCalledWith(
      sharedV1,
      join(staging, 'dd-trace-electron/node_modules/shared'),
      expect.anything()
    );
    expect(fs.cp).toHaveBeenCalledWith(
      sharedV2,
      join(staging, '@datadog/electron-sdk/node_modules/shared'),
      expect.anything()
    );
  });

  it('makes copied read-only directories writable without changing source permissions', async () => {
    const destination = join(staging, 'dd-trace-electron');
    const entries = [
      { parentPath: destination, name: 'vendor', isDirectory: () => true },
      { parentPath: destination, name: 'index.js', isDirectory: () => false },
    ] as unknown as Awaited<ReturnType<typeof fs.readdir>>;
    vi.mocked(fs.readdir).mockImplementation((directory) => Promise.resolve(directory === destination ? entries : []));
    vi.mocked(fs.stat)
      .mockResolvedValueOnce({ mode: 0o555 } as Stats)
      .mockResolvedValueOnce({ mode: 0o555 } as Stats);

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect(vi.mocked(fs.chmod).mock.calls).toEqual([
      [destination, 0o755],
      [join(destination, 'vendor'), 0o755],
    ]);
  });

  it.each([true, false])(
    'cleans interrupted copies and keeps recovery backups until a successful rebuild (success: %s)',
    async (success) => {
      const modules = join(output, 'node_modules');
      const tracerDestination = join(modules, 'dd-trace-electron');
      const sdkDestination = join(modules, '@datadog/electron-sdk');
      const abandoned = join(modules, '.datadog-runtime-Abc123');
      const previousTracerBackup = join(modules, '.datadog-runtime-Def456-dd-trace-electron-previous');
      const previousSdkBackup = join(modules, '@datadog/.datadog-runtime-Def456-electron-sdk-previous');
      const unrelated = join(modules, 'application-dependency');
      const directories = new Map([
        [tracerDestination, 'old tracer'],
        [sdkDestination, 'old SDK'],
        [join(staging, 'dd-trace-electron'), 'new tracer'],
        [join(staging, '@datadog/electron-sdk'), 'new SDK'],
        [abandoned, 'interrupted staging'],
        [previousTracerBackup, 'recovery tracer'],
        [previousSdkBackup, 'recovery SDK'],
        [unrelated, 'application dependency'],
      ]);
      mockDirectories(directories, () => undefined);
      const readOnlyChild = join(abandoned, 'vendor');
      directories.set(readOnlyChild, 'read-only package content');
      const modes = new Map([
        [abandoned, 0o555],
        [readOnlyChild, 0o555],
      ]);
      vi.mocked(fs.stat).mockImplementation((directory) =>
        Promise.resolve({ mode: modes.get(String(directory)) ?? 0o755 } as Stats)
      );
      vi.mocked(fs.chmod).mockImplementation((directory, mode) => {
        modes.set(String(directory), Number(mode));
        return Promise.resolve();
      });
      const removeDirectory = vi.mocked(fs.rm).getMockImplementation()!;
      vi.mocked(fs.rm).mockImplementation((directory, options) => {
        if (directory === abandoned && [...modes.values()].some((mode) => (mode & 0o200) === 0)) {
          return Promise.reject(Object.assign(new Error('Read-only staging tree'), { code: 'EACCES' }));
        }
        return removeDirectory(directory, options);
      });
      vi.mocked(fs.readdir).mockImplementation((directory) =>
        Promise.resolve(
          [...directories.keys()]
            .filter((entry) => dirname(entry) === directory)
            .map((entry) => ({
              parentPath: directory,
              name: basename(entry),
              isDirectory: () => true,
            })) as unknown as Awaited<ReturnType<typeof fs.readdir>>
        )
      );
      if (!success) vi.mocked(fs.cp).mockRejectedValueOnce(new Error('Copy failed'));

      const copying = copyRuntimeDependencies(output, createRequire(plugin));
      if (success) await copying;
      else await expect(copying).rejects.toThrow('Failed to copy runtime package');

      expect(vi.mocked(fs.chmod).mock.calls).toEqual([
        [abandoned, 0o755],
        [readOnlyChild, 0o755],
      ]);
      const removal = vi.mocked(fs.rm).mock.calls.findIndex(([directory]) => directory === abandoned);
      expect(vi.mocked(fs.chmod).mock.invocationCallOrder[1]).toBeLessThan(
        vi.mocked(fs.rm).mock.invocationCallOrder[removal]
      );

      const expected = new Map([
        [tracerDestination, success ? 'new tracer' : 'old tracer'],
        [sdkDestination, success ? 'new SDK' : 'old SDK'],
        [unrelated, 'application dependency'],
      ]);
      if (!success) {
        expected.set(previousTracerBackup, 'recovery tracer');
        expected.set(previousSdkBackup, 'recovery SDK');
      }
      expect([...directories].sort()).toEqual([...expected].sort());
    }
  );

  it.each([true, false])(
    'serializes output aliases without blocking other outputs (first copy succeeds: %s)',
    async (success) => {
      const alias = resolve('output-alias');
      const other = resolve('other-output');
      vi.mocked(fs.realpath).mockImplementation((file) =>
        Promise.resolve(file === join(alias, 'node_modules') ? join(output, 'node_modules') : resolve(String(file)))
      );
      let release!: () => void;
      let started!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const copyingStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const cause = new Error('First copy failed');
      vi.mocked(fs.cp).mockImplementationOnce(async () => {
        started();
        await blocked;
        if (!success) throw cause;
      });

      const first = copyRuntimeDependencies(output, createRequire(plugin)).catch((error: unknown) => error);
      await copyingStarted;
      const second = copyRuntimeDependencies(alias, createRequire(plugin));
      try {
        await copyRuntimeDependencies(other, createRequire(plugin));
        // The unrelated output completes while the first copy is blocked; its alias must still be waiting.
        expect(fs.cp).toHaveBeenCalledTimes(3);
      } finally {
        release();
        await second;
      }
      const result = await first;
      if (success) expect(result).toBeUndefined();
      else expect(result).toHaveProperty('cause', cause);
      expect(fs.cp).toHaveBeenCalledTimes(success ? 6 : 5);
    }
  );

  it.each(['running', 'permission denied'])(
    'leaves another process staging untouched when its owner is %s',
    async (state) => {
      const owner = process.pid + 1;
      const claim = join(output, `node_modules/.datadog-runtime-${owner}-00000000-0000-0000-0000-000000000000.lock`);
      vi.mocked(fs.readdir).mockResolvedValue([
        { name: basename(claim), isDirectory: () => false },
      ] as unknown as Awaited<ReturnType<typeof fs.readdir>>);
      vi.spyOn(process, 'kill').mockImplementation(() => {
        if (state === 'permission denied') throw Object.assign(new Error('Not permitted'), { code: 'EPERM' });
        return true;
      });

      await expect(copyRuntimeDependencies(output, createRequire(plugin))).rejects.toThrow(
        'Another process is copying runtime dependencies'
      );

      expect(fs.mkdtemp).not.toHaveBeenCalled();
      expect(fs.cp).not.toHaveBeenCalled();
      expect(fs.rm).not.toHaveBeenCalled();
      expect(fs.unlink).not.toHaveBeenCalledWith(claim);
    }
  );

  it('keeps a queued successor when a third copy starts after the first settles', async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let firstStarted!: () => void;
    let secondStarted!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondBlocked = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const firstCopying = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const secondCopying = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    // Independent outputs have separate staging paths and serve as an async barrier.
    vi.mocked(fs.mkdtemp).mockImplementation((prefix) => Promise.resolve(String(prefix) + 'Abc123'));
    const queuedStaging = join(output, 'node_modules/.datadog-runtime-Abc123/dd-trace-electron');
    let copies = 0;
    vi.mocked(fs.cp).mockImplementation(async (_source, destination) => {
      if (destination !== queuedStaging) return;
      copies++;
      if (copies === 1) {
        firstStarted();
        await firstBlocked;
      }
      if (copies === 2) {
        secondStarted();
        await secondBlocked;
      }
    });

    const first = copyRuntimeDependencies(output, createRequire(plugin));
    await firstCopying;
    const second = copyRuntimeDependencies(output, createRequire(plugin));
    let third: Promise<void> | undefined;
    try {
      await copyRuntimeDependencies(resolve('other-output'), createRequire(plugin));
      releaseFirst();
      await first;
      await secondCopying;
      third = copyRuntimeDependencies(output, createRequire(plugin));
      await copyRuntimeDependencies(resolve('other-output'), createRequire(plugin));

      expect(copies).toBe(2);
    } finally {
      releaseFirst();
      releaseSecond();
      await Promise.all([first, second, third]);
    }
    expect(copies).toBe(3);
  });

  it.each([true, false])(
    'preserves the copy result and rebuilds after failed claim cleanup (copy succeeds: %s)',
    async (success) => {
      const modules = join(output, 'node_modules');
      const claims = new Set<string>();
      const cleanupError = Object.assign(new Error('Claim is busy'), { code: 'EACCES' });
      const copyError = new Error('Copy failed');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const kill = vi.spyOn(process, 'kill');
      vi.mocked(fs.writeFile).mockImplementation((file) => {
        claims.add(file as string);
        return Promise.resolve();
      });
      vi.mocked(fs.unlink).mockImplementation((file) => {
        claims.delete(String(file));
        return Promise.resolve();
      });
      vi.mocked(fs.unlink).mockRejectedValueOnce(cleanupError);
      vi.mocked(fs.readdir).mockImplementation(
        (directory) =>
          Promise.resolve(
            directory === modules
              ? [...claims].map((claim) => ({ name: basename(claim), isDirectory: () => false }))
              : []
          ) as unknown as ReturnType<typeof fs.readdir>
      );
      if (!success) vi.mocked(fs.cp).mockRejectedValueOnce(copyError);

      const result = await copyRuntimeDependencies(output, createRequire(plugin)).catch((error: unknown) => error);

      const previousClaim = [...claims][0];
      expect(previousClaim).toBeDefined();
      if (success) {
        expect(result).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({ cause: cleanupError }));
      } else {
        expect(result).toHaveProperty('cause', copyError);
        expect(result).toHaveProperty('cleanupErrors.0.cause', cleanupError);
        expect(result).toHaveProperty('cleanupErrors.0.message', expect.stringContaining(previousClaim));
        expect(warn).not.toHaveBeenCalled();
      }

      await copyRuntimeDependencies(output, createRequire(plugin));

      expect(claims.size).toBe(0);
      expect(fs.unlink).toHaveBeenCalledWith(previousClaim);
      expect(kill).not.toHaveBeenCalled();
      expect(fs.cp).toHaveBeenCalledTimes(success ? 4 : 3);
    }
  );

  it('rebuilds even when an abandoned claim from this process still cannot be removed', async () => {
    const claim = join(
      output,
      `node_modules/.datadog-runtime-${process.pid}-00000000-0000-0000-0000-000000000000.lock`
    );
    const cause = new Error('Abandoned claim is busy');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const kill = vi.spyOn(process, 'kill');
    vi.mocked(fs.readdir).mockResolvedValue([{ name: basename(claim), isDirectory: () => false }] as unknown as Awaited<
      ReturnType<typeof fs.readdir>
    >);
    vi.mocked(fs.unlink).mockImplementation((file) => (file === claim ? Promise.reject(cause) : Promise.resolve()));

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect(fs.cp).toHaveBeenCalledTimes(2);
    expect(kill).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ cause }));
    expect(warn.mock.calls[0][0]).toHaveProperty('message', expect.stringContaining(claim));
  });

  it('ignores its own claim and removes it when copying finishes', async () => {
    vi.mocked(fs.readdir).mockImplementation(() =>
      Promise.resolve(
        vi.mocked(fs.writeFile).mock.calls.map(([file]) => ({
          name: basename(file as string),
          isDirectory: () => false,
        })) as unknown as Awaited<ReturnType<typeof fs.readdir>>
      )
    );
    const kill = vi.spyOn(process, 'kill');

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect(fs.cp).toHaveBeenCalledTimes(2);
    expect(kill).not.toHaveBeenCalled();
    expect(fs.unlink).toHaveBeenCalledTimes(1);
    expect(fs.unlink).toHaveBeenCalledWith(vi.mocked(fs.writeFile).mock.calls[0][0]);
  });

  it('removes a claim left by an exited process before rebuilding', async () => {
    const owner = process.pid + 1;
    const claim = join(output, `node_modules/.datadog-runtime-${owner}-00000000-0000-0000-0000-000000000000.lock`);
    vi.mocked(fs.readdir).mockResolvedValue([{ name: basename(claim), isDirectory: () => false }] as unknown as Awaited<
      ReturnType<typeof fs.readdir>
    >);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('No process'), { code: 'ESRCH' });
    });

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect(fs.unlink).toHaveBeenCalledWith(claim);
    expect(fs.cp).toHaveBeenCalledTimes(2);
  });

  it('reuses the same ancestor package to terminate a dependency cycle', async () => {
    const child = join(source, 'child');
    manifests.set(tracer, { dependencies: { child: '1' } });
    manifests.set(child, { dependencies: { 'dd-trace-electron': '1' } });
    resolutions.set(join(tracer, 'package.json'), { child });
    resolutions.set(join(child, 'package.json'), { 'dd-trace-electron': tracer });

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect(fs.cp).toHaveBeenCalledTimes(3);
  });

  it('walks up from the entry when exports hide the manifest', async () => {
    const rootResolve = createRequire(plugin);
    const resolveRequest = rootResolve.resolve;
    rootResolve.resolve = vi.fn((request: string) => {
      if (request === 'dd-trace-electron/package.json') throw new Error('Not exported');
      if (request === 'dd-trace-electron') return join(tracer, 'dist/index.cjs');
      return resolveRequest(request);
    }) as unknown as NodeRequire['resolve'];
    vi.mocked(fs.access).mockImplementation((file) => {
      return manifests.has(dirname(file as string)) ? Promise.resolve() : Promise.reject(new Error('Missing manifest'));
    });

    await copyRuntimeDependencies(output, rootResolve);

    expect(fs.cp).toHaveBeenCalledWith(tracer, join(staging, 'dd-trace-electron'), expect.anything());
  });

  it('rejects an entry with no package manifest in its ancestors', async () => {
    const rootResolve = createRequire(plugin);
    rootResolve.resolve = vi.fn((request: string) => {
      if (request.endsWith('/package.json')) throw new Error('Not exported');
      return join(tracer, 'index.cjs');
    }) as unknown as NodeRequire['resolve'];
    vi.mocked(fs.access).mockRejectedValue(new Error('No manifest'));

    await expect(copyRuntimeDependencies(output, rootResolve)).rejects.toHaveProperty(
      'cause.message',
      "Cannot find package.json for 'dd-trace-electron'"
    );
  });

  it('refreshes owned directories on rebuild', async () => {
    await copyRuntimeDependencies(output, createRequire(plugin));
    await copyRuntimeDependencies(output, createRequire(plugin));

    expect(fs.rm).toHaveBeenNthCalledWith(4, tracerBackup, {
      recursive: true,
      force: true,
    });
    expect(fs.rename).toHaveBeenCalledWith(
      join(staging, 'dd-trace-electron'),
      join(output, 'node_modules/dd-trace-electron')
    );
    expect(fs.cp).toHaveBeenCalledTimes(4);
  });

  it('keeps optional dependencies excluded', async () => {
    manifests.set(tracer, { optionalDependencies: { absent: '1' } });
    await copyRuntimeDependencies(output, createRequire(plugin));
    expect(fs.cp).toHaveBeenCalledTimes(2);
  });

  it('rejects a missing transitive dependency with its original cause', async () => {
    manifests.set(tracer, { dependencies: { absent: '1' } });
    const copying = copyRuntimeDependencies(output, createRequire(plugin));
    await expect(copying).rejects.toThrow("[datadog] Failed to resolve runtime package 'absent'");
    await expect(copying).rejects.toHaveProperty('cause.message', expect.stringContaining("Cannot find 'absent'"));
  });

  it('rejects a failed copy with its original cause', async () => {
    const cause = new Error('Disk full');
    vi.mocked(fs.cp).mockRejectedValueOnce(cause);
    const copying = copyRuntimeDependencies(output, createRequire(plugin));
    await expect(copying).rejects.toThrow("Failed to copy runtime package 'dd-trace-electron'");
    await expect(copying).rejects.toHaveProperty('cause', cause);
    expect(fs.rename).not.toHaveBeenCalled();
    expect(vi.mocked(fs.rm).mock.calls).toEqual([[staging, { recursive: true, force: true }]]);
  });

  it('leaves all existing output intact when a later package cannot be staged', async () => {
    vi.mocked(fs.cp).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Disk full'));

    await expect(copyRuntimeDependencies(output, createRequire(plugin))).rejects.toThrow(
      "Failed to copy runtime package '@datadog/electron-sdk'"
    );

    expect(fs.rename).not.toHaveBeenCalled();
    expect(vi.mocked(fs.rm).mock.calls).toEqual([[staging, { recursive: true, force: true }]]);
  });

  it('copies into an output directory without existing packages', async () => {
    let created = false;
    vi.mocked(fs.mkdir).mockImplementation(() => {
      created = true;
      return Promise.resolve(undefined);
    });
    vi.mocked(fs.realpath).mockImplementation((file) => {
      const directory = resolve(String(file));
      return directory.startsWith(output) && !created
        ? Promise.reject(Object.assign(new Error('Missing output'), { code: 'ENOENT' }))
        : Promise.resolve(directory);
    });
    vi.mocked(fs.rename).mockImplementation((from) => {
      return String(from).startsWith(staging + sep)
        ? Promise.resolve()
        : Promise.reject(Object.assign(new Error('No previous output'), { code: 'ENOENT' }));
    });

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect(fs.rename).toHaveBeenCalledTimes(4);
    expect(vi.mocked(fs.rm).mock.calls).toEqual([[staging, { recursive: true, force: true }]]);
  });

  it('rejects an inaccessible destination without changing it', async () => {
    const cause = Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    vi.mocked(fs.realpath).mockImplementation((file) => {
      const directory = resolve(String(file));
      return directory.startsWith(output) ? Promise.reject(cause) : Promise.resolve(directory);
    });

    await expect(copyRuntimeDependencies(output, createRequire(plugin))).rejects.toBe(cause);

    expect(fs.rm).not.toHaveBeenCalled();
    expect(fs.cp).not.toHaveBeenCalled();
  });

  it('restores the previous package when moving its replacement fails', async () => {
    const cause = new Error('Rename failed');
    const destination = join(output, 'node_modules/dd-trace-electron');
    const staged = join(staging, 'dd-trace-electron');
    const directories = new Map([
      [destination, 'previous contents'],
      [staged, 'replacement contents'],
    ]);
    vi.mocked(fs.rename).mockImplementation((from, to) => {
      if (from === staged) return Promise.reject(cause);
      directories.set(String(to), directories.get(String(from))!);
      directories.delete(String(from));
      return Promise.resolve();
    });
    vi.mocked(fs.rm).mockImplementation((directory) => {
      for (const path of directories.keys()) {
        if (path === directory || path.startsWith(String(directory) + sep)) directories.delete(path);
      }
      return Promise.resolve();
    });

    const copying = copyRuntimeDependencies(output, createRequire(plugin));
    await expect(copying).rejects.toThrow("Failed to replace runtime package 'dd-trace-electron'");
    await expect(copying).rejects.toHaveProperty('cause', cause);

    expect([...directories]).toEqual([[destination, 'previous contents']]);
    expect(fs.rm).toHaveBeenLastCalledWith(staging, { recursive: true, force: true });
  });

  it('leaves the previous package alone if moving it aside fails', async () => {
    const cause = Object.assign(new Error('Package is busy'), { code: 'EACCES' });
    vi.mocked(fs.rename).mockRejectedValueOnce(cause);

    await expect(copyRuntimeDependencies(output, createRequire(plugin))).rejects.toHaveProperty('cause', cause);

    expect(vi.mocked(fs.rename).mock.calls).toEqual([[join(output, 'node_modules/dd-trace-electron'), tracerBackup]]);
    expect(vi.mocked(fs.rm).mock.calls).toEqual([[staging, { recursive: true, force: true }]]);
  });

  it.each([true, false])(
    'rolls back both roots when installing the SDK fails (previous output: %s)',
    async (hasPreviousOutput) => {
      const cause = new Error('SDK replacement failed');
      const tracerDestination = join(output, 'node_modules/dd-trace-electron');
      const sdkDestination = join(output, 'node_modules/@datadog/electron-sdk');
      const stagedSdk = join(staging, '@datadog/electron-sdk');
      const previous = hasPreviousOutput
        ? ([
            [tracerDestination, 'previous tracer'],
            [sdkDestination, 'previous SDK'],
          ] as const)
        : [];
      const directories = new Map<string, string>([
        ...previous,
        [join(staging, 'dd-trace-electron'), 'new tracer'],
        [stagedSdk, 'new SDK'],
      ]);
      mockDirectories(directories, (from) => (from === stagedSdk ? cause : undefined));

      await expect(copyRuntimeDependencies(output, createRequire(plugin))).rejects.toHaveProperty('cause', cause);

      expect([...directories].sort()).toEqual([...previous].sort());
    }
  );

  it('restores the tracer if moving the previous SDK aside fails', async () => {
    const cause = new Error('SDK is busy');
    const tracerDestination = join(output, 'node_modules/dd-trace-electron');
    const sdkDestination = join(output, 'node_modules/@datadog/electron-sdk');
    const previous = [
      [tracerDestination, 'previous tracer'],
      [sdkDestination, 'previous SDK'],
    ] as const;
    const directories = new Map<string, string>([
      ...previous,
      [join(staging, 'dd-trace-electron'), 'new tracer'],
      [join(staging, '@datadog/electron-sdk'), 'new SDK'],
    ]);
    mockDirectories(directories, (from) => (from === sdkDestination ? cause : undefined));

    await expect(copyRuntimeDependencies(output, createRequire(plugin))).rejects.toHaveProperty('cause', cause);

    expect([...directories].sort()).toEqual([...previous].sort());
  });

  it('continues restoring the tracer if restoring the SDK fails', async () => {
    const copyError = new Error('SDK replacement failed');
    const restoreError = new Error('SDK restoration failed');
    const tracerDestination = join(output, 'node_modules/dd-trace-electron');
    const sdkDestination = join(output, 'node_modules/@datadog/electron-sdk');
    const sdkBackup = join(output, 'node_modules/@datadog/.datadog-runtime-test-electron-sdk-previous');
    const stagedSdk = join(staging, '@datadog/electron-sdk');
    const directories = new Map([
      [tracerDestination, 'previous tracer'],
      [sdkDestination, 'previous SDK'],
      [join(staging, 'dd-trace-electron'), 'new tracer'],
      [stagedSdk, 'new SDK'],
    ]);
    mockDirectories(directories, (from) => {
      if (from === stagedSdk) return copyError;
      if (from === sdkBackup) return restoreError;
      return undefined;
    });

    const copying = copyRuntimeDependencies(output, createRequire(plugin));
    await expect(copying).rejects.toHaveProperty('cause', copyError);
    await expect(copying).rejects.toHaveProperty('restoreErrors.0.cause', restoreError);
    await expect(copying).rejects.toHaveProperty('restoreErrors.0.message', expect.stringContaining(sdkBackup));

    expect([...directories].sort()).toEqual(
      [
        [tracerDestination, 'previous tracer'],
        [sdkBackup, 'previous SDK'],
      ].sort()
    );
  });

  it('replaces both roots and removes their backups after a successful copy', async () => {
    const tracerDestination = join(output, 'node_modules/dd-trace-electron');
    const sdkDestination = join(output, 'node_modules/@datadog/electron-sdk');
    const directories = new Map([
      [tracerDestination, 'previous tracer'],
      [sdkDestination, 'previous SDK'],
      [join(staging, 'dd-trace-electron'), 'new tracer'],
      [join(staging, '@datadog/electron-sdk'), 'new SDK'],
    ]);
    mockDirectories(directories, () => undefined);

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect([...directories].sort()).toEqual(
      [
        [tracerDestination, 'new tracer'],
        [sdkDestination, 'new SDK'],
      ].sort()
    );
  });

  it('makes read-only previous package trees writable before deleting their backups', async () => {
    const tracerDestination = join(output, 'node_modules/dd-trace-electron');
    const sdkDestination = join(output, 'node_modules/@datadog/electron-sdk');
    const sdkBackup = join(output, 'node_modules/@datadog/.datadog-runtime-test-electron-sdk-previous');
    const backups = [tracerBackup, sdkBackup];
    const directories = new Map([
      [tracerDestination, 'old tracer'],
      [sdkDestination, 'old SDK'],
      [join(staging, 'dd-trace-electron'), 'new tracer'],
      [join(staging, '@datadog/electron-sdk'), 'new SDK'],
    ]);
    mockDirectories(directories, () => undefined);
    const modes = new Map<string, number>(
      backups.flatMap(
        (backup) =>
          [
            [backup, 0o555],
            [join(backup, 'vendor'), 0o555],
          ] as const
      )
    );
    vi.mocked(fs.readdir).mockImplementation(
      (directory) =>
        Promise.resolve(
          backups.includes(String(directory))
            ? [{ parentPath: directory, name: 'vendor', isDirectory: () => true }]
            : []
        ) as unknown as ReturnType<typeof fs.readdir>
    );
    vi.mocked(fs.stat).mockImplementation((directory) =>
      Promise.resolve({ mode: modes.get(String(directory)) ?? 0o755 } as Stats)
    );
    vi.mocked(fs.chmod).mockImplementation((directory, mode) => {
      modes.set(String(directory), Number(mode));
      return Promise.resolve();
    });
    const removeDirectory = vi.mocked(fs.rm).getMockImplementation()!;
    vi.mocked(fs.rm).mockImplementation((directory, options) => {
      if (
        backups.includes(String(directory)) &&
        [String(directory), join(String(directory), 'vendor')].some((path) => (modes.get(path)! & 0o200) === 0)
      ) {
        return Promise.reject(Object.assign(new Error('Read-only backup'), { code: 'EACCES' }));
      }
      return removeDirectory(directory, options);
    });

    await copyRuntimeDependencies(output, createRequire(plugin));

    expect([...directories].sort()).toEqual(
      [
        [tracerDestination, 'new tracer'],
        [sdkDestination, 'new SDK'],
      ].sort()
    );
    expect(vi.mocked(fs.chmod).mock.calls).toEqual(
      backups.flatMap((backup) => [
        [backup, 0o755],
        [join(backup, 'vendor'), 0o755],
      ])
    );
    for (const backup of backups) {
      const chmod = vi.mocked(fs.chmod).mock.calls.findIndex(([path]) => path === join(backup, 'vendor'));
      const removal = vi.mocked(fs.rm).mock.calls.findIndex(([path]) => path === backup);
      expect(vi.mocked(fs.chmod).mock.invocationCallOrder[chmod]).toBeLessThan(
        vi.mocked(fs.rm).mock.invocationCallOrder[removal]
      );
    }
  });

  it.each([true, false])('retains restoration errors when claim cleanup succeeds: %s', async (cleanupSucceeds) => {
    const copyError = new Error('Replacement failed');
    const restoreError = new Error('Restoration failed');
    const cleanupError = new Error('Claim removal failed');
    if (!cleanupSucceeds) vi.mocked(fs.unlink).mockRejectedValueOnce(cleanupError);
    vi.mocked(fs.rename)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(copyError)
      .mockRejectedValueOnce(restoreError);

    const copying = copyRuntimeDependencies(output, createRequire(plugin));
    await expect(copying).rejects.toHaveProperty('cause', copyError);
    await expect(copying).rejects.toHaveProperty('restoreErrors.0.cause', restoreError);
    await expect(copying).rejects.toHaveProperty('restoreErrors.0.message', expect.stringContaining(tracerBackup));
    if (!cleanupSucceeds) await expect(copying).rejects.toHaveProperty('cleanupErrors.0.cause', cleanupError);

    expect(fs.rename).toHaveBeenLastCalledWith(tracerBackup, join(output, 'node_modules/dd-trace-electron'));
    expect(vi.mocked(fs.rm).mock.calls).toEqual([[staging, { recursive: true, force: true }]]);
  });

  it('rejects a missing runtime root before modifying output', async () => {
    resolutions.get(plugin)!['dd-trace-electron'] = '';

    await expect(copyRuntimeDependencies(output, createRequire(plugin))).rejects.toThrow(
      "Failed to resolve runtime package 'dd-trace-electron'"
    );

    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.rename).not.toHaveBeenCalled();
    expect(fs.rm).not.toHaveBeenCalled();
  });
});

function mockDirectories(
  directories: Map<string, string>,
  renameFailure: (from: string, to: string) => Error | undefined
) {
  vi.mocked(fs.rename).mockImplementation((from, to) => {
    const source = String(from);
    const destination = String(to);
    const failure = renameFailure(source, destination);
    if (failure) return Promise.reject(failure);
    const contents = directories.get(source);
    if (contents === undefined)
      return Promise.reject(Object.assign(new Error('Missing directory'), { code: 'ENOENT' }));
    if (directories.has(destination)) {
      return Promise.reject(Object.assign(new Error('Destination is not empty'), { code: 'ENOTEMPTY' }));
    }
    directories.delete(source);
    directories.set(destination, contents);
    return Promise.resolve();
  });
  vi.mocked(fs.rm).mockImplementation((directory) => {
    for (const path of directories.keys()) {
      if (path === directory || path.startsWith(String(directory) + sep)) directories.delete(path);
    }
    return Promise.resolve();
  });
}
