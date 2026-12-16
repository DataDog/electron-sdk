import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { basename, join, sep } from 'node:path';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as fs from 'node:fs/promises';
import { copyRuntimeDependencies } from './copyRuntimeDependencies';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, cp: vi.fn(actual.cp), rename: vi.fn(actual.rename) };
});

const ONE_HOUR = 60 * 60 * 1000;
const roots = ['dd-trace-electron', '@datadog/electron-sdk'];

describe('copyRuntimeDependencies', () => {
  let temporary: string;
  let installation: string;
  let output: string;
  let resolveFrom: NodeRequire;
  let tracer: string;
  let sdk: string;

  beforeEach(async () => {
    vi.resetAllMocks();

    temporary = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'datadog-runtime-test-')));
    installation = join(temporary, 'installation');
    output = join(temporary, 'output');

    tracer = await writePackage(installation, 'dd-trace-electron', 'new tracer', { child: '1' });
    sdk = await writePackage(installation, '@datadog/electron-sdk', 'new SDK', { 'dd-trace-electron': '1' });

    const child = await writePackage(join(temporary, 'store'), 'child', 'child');
    const dependencies = join(installation, 'node_modules/dd-trace-electron/node_modules');
    await fs.mkdir(dependencies, { recursive: true });
    await fs.symlink(child, join(dependencies, 'child'), 'junction');

    resolveFrom = createRequire(join(installation, 'plugin.cjs'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.resetAllMocks();

    // Failed assertions may leave the read-only fixtures in place.
    const entries = await fs.readdir(temporary, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) await fs.chmod(join(entry.parentPath, entry.name), 0o755);
    }

    await fs.rm(temporary, { recursive: true, force: true });
  });

  it.each(['same directory', 'symlinked directory'])('preserves the installation in the %s', async (layout) => {
    const destination = layout === 'same directory' ? installation : output;
    if (layout === 'symlinked directory') {
      await fs.mkdir(output);
      await fs.symlink(join(installation, 'node_modules'), join(output, 'node_modules'), 'junction');
    }

    const before = await fs.readdir(installation, { recursive: true });

    await copyRuntimeDependencies(destination, resolveFrom);

    expect(await fs.readdir(installation, { recursive: true })).toEqual(before);
    expect((await fs.lstat(join(tracer, 'node_modules/child'))).isSymbolicLink()).toBe(true);
    expect(createRequire(join(installation, 'main.cjs'))('dd-trace-electron')).toBe('new tracer');
  });

  it('preserves an installation where only the SDK is a root dependency', async () => {
    await fs.rm(tracer, { recursive: true });
    await writePackage(sdk, 'dd-trace-electron', 'nested tracer');
    const pluginRequire = createRequire(join(sdk, 'dist/plugin.cjs'));
    const before = await fs.readdir(installation, { recursive: true });

    await copyRuntimeDependencies(installation, pluginRequire);

    expect(await fs.readdir(installation, { recursive: true })).toEqual(before);
    expect(pluginRequire('dd-trace-electron')).toBe('nested tracer');
    await expect(fs.stat(tracer)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves distinct versions resolved from different parents', async () => {
    await writePackage(installation, 'dd-trace-electron', 'new tracer', { shared: '1' });
    await writePackage(installation, '@datadog/electron-sdk', 'new SDK', { shared: '2' });
    await writePackage(tracer, 'shared', 'version 1');
    await writePackage(sdk, 'shared', 'version 2');

    await copyRuntimeDependencies(output, resolveFrom);

    const tracerRequire = createRequire(join(output, 'node_modules/dd-trace-electron/package.json'));
    const sdkRequire = createRequire(join(output, 'node_modules/@datadog/electron-sdk/package.json'));
    expect(tracerRequire('shared')).toBe('version 1');
    expect(sdkRequire('shared')).toBe('version 2');
  });

  it('terminates dependency cycles by reusing the matching ancestor', async () => {
    await writePackage(installation, 'dd-trace-electron', 'new tracer', { 'cycle-child': '1' });
    await writePackage(tracer, 'cycle-child', 'child', { 'dd-trace-electron': '1' });

    await copyRuntimeDependencies(output, resolveFrom);

    const runtime = createRequire(join(output, 'main.cjs'));
    const tracerRequire = createRequire(runtime.resolve('dd-trace-electron'));
    const childRequire = createRequire(tracerRequire.resolve('cycle-child'));
    expect(childRequire.resolve('dd-trace-electron')).toBe(runtime.resolve('dd-trace-electron'));
    expect(childRequire('dd-trace-electron')).toBe('new tracer');
  });

  it('walks up from the entry when exports hide the manifest', async () => {
    await fs.mkdir(join(tracer, 'dist'));
    await fs.rename(join(tracer, 'index.js'), join(tracer, 'dist/index.js'));
    await fs.writeFile(join(tracer, 'package.json'), JSON.stringify({ exports: { '.': './dist/index.js' } }));

    await copyRuntimeDependencies(output, resolveFrom);

    const runtime = createRequire(join(output, 'main.cjs'));
    expect(runtime('dd-trace-electron')).toBe('new tracer');
  });

  it('rejects an entry with no manifest in its ancestors', async () => {
    await fs.unlink(join(tracer, 'package.json'));

    await expect(copyRuntimeDependencies(output, resolveFrom)).rejects.toHaveProperty(
      'cause.message',
      "Cannot find package.json for 'dd-trace-electron'"
    );

    await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refreshes package contents and removes obsolete files on rebuild', async () => {
    await copyRuntimeDependencies(output, resolveFrom);
    await fs.writeFile(join(output, 'node_modules/dd-trace-electron/obsolete'), 'old content');
    await writePackage(installation, 'dd-trace-electron', 'updated tracer');

    await copyRuntimeDependencies(output, resolveFrom);

    const runtime = createRequire(join(output, 'main.cjs'));
    expect(runtime('dd-trace-electron')).toBe('updated tracer');
    await expect(fs.stat(join(output, 'node_modules/dd-trace-electron/obsolete'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expectNoTemporaryDirectories(output);
  });

  it('excludes installed optional dependencies', async () => {
    await fs.writeFile(join(tracer, 'package.json'), JSON.stringify({ optionalDependencies: { optional: '1' } }));
    await writePackage(tracer, 'optional', 'optional dependency');

    await copyRuntimeDependencies(output, resolveFrom);

    expect(createRequire(join(output, 'main.cjs'))('dd-trace-electron')).toBe('new tracer');
    await expect(fs.stat(join(output, 'node_modules/dd-trace-electron/node_modules/optional'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.skipIf(process.platform === 'win32')(
    'makes copied directories writable without changing source permissions',
    async () => {
      const vendor = join(tracer, 'vendor');
      await fs.mkdir(vendor);
      await fs.writeFile(join(vendor, 'asset'), 'asset contents');
      await fs.chmod(vendor, 0o555);
      await fs.chmod(tracer, 0o555);

      await copyRuntimeDependencies(output, resolveFrom);

      for (const suffix of ['', 'vendor']) {
        expect((await fs.stat(join(tracer, suffix))).mode & 0o200).toBe(0);
        expect((await fs.stat(join(output, 'node_modules/dd-trace-electron', suffix))).mode & 0o200).toBe(0o200);
      }
      expect(await fs.readFile(join(output, 'node_modules/dd-trace-electron/vendor/asset'), 'utf8')).toBe(
        'asset contents'
      );
    }
  );

  it.each(roots)('leaves both previous roots intact when copying %s fails', async (name) => {
    await writePackage(output, roots[0], 'previous tracer');
    await writePackage(output, roots[1], 'previous SDK');

    const { cp } = await vi.importActual<typeof fs>('node:fs/promises');
    const cause = new Error('Disk full');
    const source = name === roots[0] ? tracer : sdk;
    vi.mocked(fs.cp).mockImplementation((from, to, options) => {
      if (from === source) return Promise.reject(cause);
      return cp(from, to, options);
    });

    const copying = copyRuntimeDependencies(output, resolveFrom);
    await expect(copying).rejects.toThrow(`Failed to copy runtime package '${name}'`);
    await expect(copying).rejects.toHaveProperty('cause', cause);

    const runtime = createRequire(join(output, 'main.cjs'));
    expect(runtime(roots[0])).toBe('previous tracer');
    expect(runtime(roots[1])).toBe('previous SDK');
    await expectNoTemporaryDirectories(output);
  });

  it('rejects an unusable destination without changing it', async () => {
    await fs.mkdir(output);
    await fs.writeFile(join(output, 'node_modules'), 'application file');

    await expect(copyRuntimeDependencies(output, resolveFrom)).rejects.toThrow();

    expect(await fs.readFile(join(output, 'node_modules'), 'utf8')).toBe('application file');
    expect(await fs.readdir(output)).toEqual(['node_modules']);
  });

  it('rejects a missing runtime root before creating output', async () => {
    await fs.rm(sdk, { recursive: true });

    await expect(copyRuntimeDependencies(output, resolveFrom)).rejects.toThrow(
      "Failed to resolve runtime package '@datadog/electron-sdk'"
    );

    await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('dates retained backups from when old packages are set aside and expires them after an hour', async () => {
    await writePackage(output, roots[0], 'previous tracer');
    await writePackage(output, roots[1], 'previous SDK');

    const now = Math.floor(Date.now() / 1000) * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const old = new Date(now - 2 * ONE_HOUR);
    for (const name of roots) {
      await fs.utimes(join(output, 'node_modules', name), old, old);
    }

    const { rename } = await vi.importActual<typeof fs>('node:fs/promises');
    const copyError = new Error('SDK replacement failed');
    const restoreError = new Error('SDK restoration failed');
    let backup!: string;
    vi.mocked(fs.rename).mockImplementation((from, to) => {
      const source = String(from);
      if (source.includes('.datadog-runtime-') && source.endsWith(join(roots[1]))) {
        return Promise.reject(copyError);
      }
      if (basename(source).endsWith('-electron-sdk-previous')) {
        backup = source;
        return Promise.reject(restoreError);
      }
      return rename(from, to);
    });

    await expect(copyRuntimeDependencies(output, resolveFrom)).rejects.toMatchObject({
      cause: copyError,
      restoreErrors: [expect.objectContaining({ cause: restoreError })],
    });

    expect(createRequire(join(output, 'main.cjs'))(roots[0])).toBe('previous tracer');
    expect(createRequire(join(backup, 'package.json'))('./index.js')).toBe('previous SDK');
    expect((await fs.stat(backup)).mtimeMs).toBe(now);
    await expect(fs.stat(join(output, 'node_modules', roots[1]))).rejects.toMatchObject({ code: 'ENOENT' });
    const entries = await fs.readdir(join(output, 'node_modules'), { recursive: true });
    expect(entries.filter((entry) => basename(entry).startsWith('.datadog-runtime-'))).toEqual([
      join('@datadog', basename(backup)),
    ]);

    vi.mocked(fs.rename).mockReset();
    clock.mockReturnValue(now + ONE_HOUR);

    await copyRuntimeDependencies(output, resolveFrom);

    expect(await fs.readFile(join(backup, 'index.js'), 'utf8')).toBe('module.exports = "previous SDK";');
    expect((await fs.stat(backup)).mtimeMs).toBe(now);

    clock.mockReturnValue(now + ONE_HOUR + 1000);

    await copyRuntimeDependencies(output, resolveFrom);

    await expect(fs.stat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
    await expectNoTemporaryDirectories(output);
  });

  it.each([true, false])(
    'serializes aliased rebuilds without blocking other outputs (first copy succeeds: %s)',
    async (success) => {
      const alias = join(temporary, 'output-alias');
      const other = join(temporary, 'other-output');
      await fs.mkdir(output);
      await fs.symlink(output, alias, 'junction');

      const { cp } = await vi.importActual<typeof fs>('node:fs/promises');
      const firstStarted = deferred();
      const secondStarted = deferred();
      const releaseFirst = deferred();
      const releaseSecond = deferred();
      const cause = new Error('First copy failed');

      let copies = 0;
      vi.mocked(fs.cp).mockImplementation(async (from, to, options) => {
        if (from === tracer && String(to).startsWith(join(output, 'node_modules') + sep)) {
          copies++;
          if (copies === 1) {
            firstStarted.resolve();
            await releaseFirst.promise;
            if (!success) throw cause;
          } else if (copies === 2) {
            secondStarted.resolve();
            await releaseSecond.promise;
          }
        }
        return cp(from, to, options);
      });

      const first = copyRuntimeDependencies(output, resolveFrom).catch((error: unknown) => error);
      await firstStarted.promise;
      const second = copyRuntimeDependencies(alias, resolveFrom);
      let third: Promise<void> | undefined;
      try {
        await copyRuntimeDependencies(other, resolveFrom);
        expect(copies).toBe(1);

        releaseFirst.resolve();
        const result = await first;
        if (success) expect(result).toBeUndefined();
        else expect(result).toHaveProperty('cause', cause);

        await secondStarted.promise;
        third = copyRuntimeDependencies(output, resolveFrom);
        await copyRuntimeDependencies(other, resolveFrom);
        expect(copies).toBe(2);
      } finally {
        releaseFirst.resolve();
        releaseSecond.resolve();
        await Promise.all([first, second, third]);
      }

      expect(copies).toBe(3);
      const runtime = createRequire(join(output, 'main.cjs'));
      expect(runtime(roots[0])).toBe('new tracer');
      expect(runtime(roots[1])).toBe('new SDK');
      await expectNoTemporaryDirectories(output);
    }
  );

  it('rebuilds read-only output with a runtime that works outside its installation', async () => {
    await writePackage(join(tracer, 'vendor'), 'embedded', 'bundled dependency');

    for (const [index, name] of roots.entries()) {
      const directory = await writePackage(output, name, `old ${index}`);
      const vendor = join(directory, 'vendor');
      await fs.mkdir(vendor);
      await fs.writeFile(join(vendor, 'asset'), 'previous contents');
      await fs.chmod(vendor, 0o555);
      await fs.chmod(directory, 0o555);
    }

    await copyRuntimeDependencies(output, resolveFrom);
    await fs.rm(installation, { recursive: true });
    await fs.rm(join(temporary, 'store'), { recursive: true });

    const runtime = createRequire(join(output, 'main.cjs'));
    expect(runtime('dd-trace-electron')).toBe('new tracer');
    expect(runtime('@datadog/electron-sdk')).toBe('new SDK');
    const tracerRequire = createRequire(runtime.resolve('dd-trace-electron'));
    expect(tracerRequire('child')).toBe('child');
    const vendor = createRequire(join(output, 'node_modules/dd-trace-electron/vendor/main.cjs'));
    expect(vendor('embedded')).toBe('bundled dependency');
    expect((await fs.lstat(join(output, 'node_modules/dd-trace-electron/node_modules/child'))).isSymbolicLink()).toBe(
      false
    );
    await expectNoTemporaryDirectories(output);
  });

  it.each([
    { name: roots[0], hasPreviousOutput: true, failBackup: false },
    { name: roots[0], hasPreviousOutput: true, failBackup: true },
    { name: roots[1], hasPreviousOutput: true, failBackup: false },
    { name: roots[1], hasPreviousOutput: false, failBackup: false },
    { name: roots[1], hasPreviousOutput: true, failBackup: true },
  ])(
    'restores both roots on $name replacement failure ($hasPreviousOutput previous output, $failBackup backup failure)',
    async ({ name, hasPreviousOutput, failBackup }) => {
      if (hasPreviousOutput) {
        await writePackage(output, roots[0], 'previous tracer');
        await writePackage(output, roots[1], 'previous SDK');
      }

      const { rename } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      const cause = new Error('Replacement failed');
      vi.mocked(fs.rename).mockImplementation((from, to) => {
        const source = String(from);
        const fails = failBackup
          ? source === join(output, 'node_modules', name)
          : source.includes('.datadog-runtime-') && source.endsWith(join(name));
        if (fails) {
          return Promise.reject(cause);
        }

        return rename(from, to);
      });

      await expect(copyRuntimeDependencies(output, resolveFrom)).rejects.toMatchObject({ cause, restoreErrors: [] });

      for (const [index, name] of roots.entries()) {
        const directory = join(output, 'node_modules', name);
        if (hasPreviousOutput) {
          const runtime = createRequire(join(output, 'main.cjs'));
          expect(runtime(name)).toBe(index === 0 ? 'previous tracer' : 'previous SDK');
        } else {
          await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
        }
      }

      await expectNoTemporaryDirectories(output);
    }
  );

  it.each([true, false])(
    'cleans only old staging and discards old recovery backups only after success (copy succeeds: %s)',
    async (success) => {
      const modules = join(output, 'node_modules');
      const abandoned = join(modules, '.datadog-runtime-Abc123');
      const recent = join(modules, '.datadog-runtime-New123');
      const oldBackups = [
        join(modules, '.datadog-runtime-Old123-dd-trace-electron-previous'),
        join(modules, '@datadog/.datadog-runtime-Old123-electron-sdk-previous'),
      ];
      const recentBackup = join(modules, '.datadog-runtime-New123-dd-trace-electron-previous');
      const unrelated = join(modules, '.datadog-runtime-unrelated');
      const now = Math.floor(Date.now() / 1000) * 1000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const old = new Date(now - ONE_HOUR - 1000);
      const recentTime = new Date(now - ONE_HOUR);
      for (const directory of [abandoned, recent, ...oldBackups, recentBackup, unrelated]) {
        await fs.mkdir(join(directory, 'vendor'), { recursive: true });
        await fs.writeFile(join(directory, 'vendor/asset'), 'retained contents');
      }

      const matchingFile = join(modules, '.datadog-runtime-Fil123');
      await fs.writeFile(matchingFile, 'not a directory');
      await fs.utimes(matchingFile, old, old);

      for (const directory of [abandoned, ...oldBackups, unrelated]) await fs.utimes(directory, old, old);
      for (const directory of [recent, recentBackup]) await fs.utimes(directory, recentTime, recentTime);
      await fs.chmod(join(abandoned, 'vendor'), 0o555);
      await fs.chmod(abandoned, 0o555);

      if (!success) {
        await fs.writeFile(
          join(installation, 'node_modules/dd-trace-electron/package.json'),
          JSON.stringify({ dependencies: { 'missing-runtime-dependency': '1' } })
        );
      }

      const copying = copyRuntimeDependencies(output, resolveFrom);
      if (success) await copying;
      else await expect(copying).rejects.toThrow("Failed to resolve runtime package 'missing-runtime-dependency'");

      await expect(fs.stat(abandoned)).rejects.toMatchObject({ code: 'ENOENT' });

      for (const directory of oldBackups) {
        if (success) await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
        else expect(await fs.readFile(join(directory, 'vendor/asset'), 'utf8')).toBe('retained contents');
      }

      for (const directory of [recent, recentBackup, unrelated]) {
        expect(await fs.readFile(join(directory, 'vendor/asset'), 'utf8')).toBe('retained contents');
      }

      expect(await fs.readFile(matchingFile, 'utf8')).toBe('not a directory');
    }
  );
});

async function writePackage(base: string, name: string, value: string, dependencies?: Record<string, string>) {
  const directory = join(base, 'node_modules', name);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(join(directory, 'package.json'), JSON.stringify({ name, main: 'index.js', dependencies }));
  await fs.writeFile(join(directory, 'index.js'), `module.exports = ${JSON.stringify(value)};`);

  return directory;
}

async function expectNoTemporaryDirectories(output: string) {
  const entries = await fs.readdir(join(output, 'node_modules'), { recursive: true });
  expect(entries.filter((entry) => basename(entry).startsWith('.datadog-runtime-'))).toEqual([]);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });

  return { promise, resolve };
}
