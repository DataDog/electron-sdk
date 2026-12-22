/**
 * Integration test scenarios run against each realistic Electron app setup.
 *
 * Each test runs once per Playwright project (app × mode, including configured variants).
 */
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  test,
  expect,
  launchApp,
  getIntegrationAppDirectory,
  findDevMainScript,
  findPackagedBinary,
} from '../lib/integrationFixture';
import { getElectronBuilderViteArchivePath } from '../lib/electronBuilderVite';
import { getCompatibilityRun } from '../../lib/compatibility';
import {
  isMainProcessEvent,
  type Intake,
  type EventBodyByType,
  type EventType,
  type ReceivedEvent,
  type Span,
} from '../../lib/intake';
import type { ElectronApplication, Page } from '@playwright/test';
import { ONE_SECOND } from '@datadog/js-core/time';

// Renderer window global helpers exposed by each integration app's renderer code
interface IntegrationTestWindow {
  electronAPI?: {
    flushTransport: () => Promise<void>;
    crash: () => Promise<void>;
    mainFetch: (url: string) => Promise<number>;
    openCustomSessionWindow: () => Promise<void>;
  };
  __integrationTest?: {
    triggerRendererError: (message: string) => void;
  };
}

test.describe('electron-builder runtime dependency packaging @integration', () => {
  test('resolves the non-hoisted runtime entirely inside the isolated plugin output', async ({
    appDirectory,
    variant,
  }) => {
    test.skip(variant !== 'pnpm-plugin-copy', 'isolated pnpm variant only');
    const installation = getIntegrationAppDirectory('electron-builder-vite', variant);
    const installedSdk = createRequire(
      createRequire(join(installation, 'package.json')).resolve('@datadog/electron-sdk/vite-plugin')
    );
    expect(installedSdk.resolve('dd-trace-electron')).toBeTruthy();
    // This is the lookup the old copier incorrectly used for every dependency.
    expect(() => installedSdk.resolve('dc-polyfill')).toThrow();
    expect(existsSync(join(appDirectory, 'node_modules'))).toBe(false);

    const isolatedRoot = await realpath(appDirectory);
    const main = findDevMainScript(isolatedRoot, variant);
    const sdkEntry = createRequire(main).resolve('@datadog/electron-sdk');
    const sdk = createRequire(sdkEntry);
    const tracer = createRequire(sdk.resolve('dd-trace-electron'));
    const hook = createRequire(tracer.resolve('import-in-the-middle'));
    for (const path of [
      sdkEntry,
      sdk.resolve('dd-trace-electron'),
      tracer.resolve('dc-polyfill'),
      tracer.resolve('opentracing'),
      tracer.resolve('import-in-the-middle'),
      ...['cjs-module-lexer', 'es-module-lexer', 'module-details-from-path'].map((name) => hook.resolve(name)),
    ]) {
      const local = relative(isolatedRoot, await realpath(path));
      expect(isAbsolute(local)).toBe(false);
      expect(local.split(sep)).not.toContain('..');
    }
    for (const entry of await readdir(dirname(main), { recursive: true, withFileTypes: true })) {
      expect(entry.isSymbolicLink()).toBe(false);
    }
  });

  test('stages Datadog dependencies according to the plugin option', ({ app, mode, variant }) => {
    test.skip(
      mode !== 'packaged' || (!getCompatibilityRun() && app !== 'electron-builder-vite'),
      'packaged compatibility apps or electron-builder-vite only'
    );

    const appDir = getIntegrationAppDirectory(app, variant);
    const workflow = variant === 'plugin-copy' ? 'plugin-copy' : 'default-copy';
    const expectsPluginCopy = variant === 'plugin-copy';
    const buildOutput = dirname(findDevMainScript(appDir, variant));
    expect(existsSync(join(buildOutput, 'node_modules'))).toBe(expectsPluginCopy);

    const binary = findPackagedBinary(appDir, variant);
    const archivePath =
      app === 'electron-builder-vite'
        ? getElectronBuilderViteArchivePath(appDir, variant)
        : process.platform === 'darwin'
          ? join(dirname(dirname(binary)), 'Resources', 'app.asar')
          : join(dirname(binary), 'resources', 'app.asar');
    expect(existsSync(archivePath)).toBe(true);

    const requireFromApp = createRequire(join(appDir, 'package.json'));
    const { listPackage } = requireFromApp('@electron/asar') as {
      listPackage: (archivePath: string, options: { isPack: boolean }) => string[];
    };
    const archiveEntries = listPackage(archivePath, { isPack: false }).map((entry) => entry.split(sep).join(posix.sep));

    if (app === 'electron-builder-vite') {
      expect(archiveEntries).toContain('/node_modules/@datadog/electron-sdk/package.json');
      expect(archiveEntries).toContain('/node_modules/dd-trace-electron/package.json');
      expect(archiveEntries).toContain(`/dist/${workflow}/main.js`);
      expect(archiveEntries.includes(`/dist/${workflow}/node_modules/@datadog/electron-sdk/package.json`)).toBe(
        expectsPluginCopy
      );
      expect(archiveEntries.includes(`/dist/${workflow}/node_modules/dd-trace-electron/package.json`)).toBe(
        expectsPluginCopy
      );
    } else {
      const hasNestedDependencies = archiveEntries.some(
        (entry) => entry.endsWith('/node_modules/dd-trace-electron/package.json') && !entry.startsWith('/node_modules/')
      );
      expect(hasNestedDependencies).toBe(expectsPluginCopy);
      if (!expectsPluginCopy) {
        expect(archiveEntries).toContain('/node_modules/@datadog/electron-sdk/package.json');
        expect(archiveEntries).toContain('/node_modules/dd-trace-electron/package.json');
      }
    }
  });
});

test.describe('main execution context on startup @integration', () => {
  test('sends a main-process execution context event with a session id on startup', async ({ window, intake }) => {
    const [{ body: mainContext }] = await flushUntilMainContextArrives(window, intake);

    expect(mainContext.type).toBe('execution_context');
    expect(mainContext.session.id).toBeDefined();
    expect(mainContext.application.id).toBe('integration-test-app-id');
  });
});

test.describe('renderer error propagation @integration', () => {
  test('propagates a renderer error to the intake', async ({ window, intake }) => {
    // Trigger a manual error via the renderer's exposed test helper
    await window.evaluate(() => {
      (globalThis as unknown as IntegrationTestWindow).__integrationTest?.triggerRendererError(
        'integration test error'
      );
    });

    // Wait for browser-rum to capture and send the error via the bridge IPC
    await window.waitForTimeout(ONE_SECOND);
    await flushTransport(window);

    const errorEvents = await intake.waitForEventCount('error', 1, { timeout: 10 * ONE_SECOND });
    expect(errorEvents).toHaveLength(1);

    const error = errorEvents[0].body;
    expect(error.type).toBe('error');
    expect(error.error.message).toBe('integration test error');
    expect(error.session.id).toBeDefined();
  });
});

test.describe('main-process fetch resource @integration', () => {
  test('emits a resource event and a matching trace span for a main-process fetch', async ({
    window,
    intake,
    testServer,
  }) => {
    const [{ body: mainContext }] = await flushUntilMainContextArrives(window, intake);

    const url = testServer.urlFor(200);
    await window.evaluate((u) => (globalThis as unknown as IntegrationTestWindow).electronAPI?.mainFetch(u), url);
    await flushTransport(window);

    const resourceEvents = await intake.waitForEventCount('resource', 1, { timeout: 10 * ONE_SECOND });
    const resource = resourceEvents[0].body;
    expect(resource.resource.method).toBe('GET');
    expect(resource.resource.status_code).toBe(200);
    expect(resource.resource.url).toBe(url);
    expect(resource.application.id).toBe(mainContext.application.id);
    expect(resource.session.id).toBe(mainContext.session.id);
    expect(resource.execution_context).toMatchObject({
      id: mainContext.execution_context.id,
      type: 'main-process',
    });
    expect(resource._dd.trace_id).toBeDefined();
    expect(resource._dd.span_id).toBeDefined();

    const span = await intake.waitForSpan((s: Span) => BigInt(`0x${s.trace_id}`) === BigInt(resource._dd.trace_id!));
    expect(span.meta['_dd.application.id']).toBe(mainContext.application.id);
    expect(span.meta['_dd.session.id']).toBe(mainContext.session.id);
    expect(span.meta['_dd.execution_context.id']).toBe(mainContext.execution_context.id);
    expect(span.service).toBe('integration-test-app');

    // Regression guard for double-instrumentation. Each app follows the setup instructions
    // (`import '@datadog/electron-sdk/instrument'`) while also using a bundler plugin that injects
    // the instrumentation banner, so the instrumentation entry is evaluated twice (CJS banner +
    // ESM import). Without the idempotency guard, net.fetch is wrapped twice and emits duplicate
    // nested http.request spans. Assert exactly one span was recorded for this request.
    const requestSpans = intake.getSpans(
      (s) => s.name === 'http.request' && BigInt(`0x${s.trace_id}`) === BigInt(resource._dd.trace_id!)
    );
    expect(requestSpans).toHaveLength(1);
  });
});

test.describe('custom-session window instrumentation @integration', () => {
  test('injects the bridge preload into a window on a non-default session', async ({ window, electronApp, intake }) => {
    // Open a second window on a custom (persisted partition) session and grab its renderer page.
    const newWindow = electronApp.waitForEvent('window');
    await window.evaluate(() =>
      (globalThis as unknown as IntegrationTestWindow).electronAPI?.openCustomSessionWindow()
    );
    const customWindow = await newWindow;
    await customWindow.waitForLoadState('load');
    await customWindow.waitForTimeout(ONE_SECOND);

    // Trigger a renderer error in the custom-session window. It only reaches the intake if the SDK
    // registered the bridge preload on that custom session (via app 'session-created'), not just on
    // the default session.
    const message = 'custom-session renderer error';
    await customWindow.evaluate(
      (m) => (globalThis as unknown as IntegrationTestWindow).__integrationTest?.triggerRendererError(m),
      message
    );
    await customWindow.waitForTimeout(ONE_SECOND);

    const errors = await flushUntilEventArrives(window, intake, 'error', 1);
    expect(errors.some((e) => e.body.error.message === message)).toBe(true);
  });
});

test.describe('crash reporting across restart @integration', () => {
  test('processes a crash dump and sends an error event on restart', async ({
    appDirectory,
    mode,
    variant,
    intake,
  }) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'electron-sdk-integration-'));
    let activeApp: ElectronApplication | undefined;

    try {
      // Phase 1: Launch, confirm SDK is running, then crash
      const firstApp = await launchApp(appDirectory, mode, intake, userDataDir, variant);
      activeApp = firstApp;
      const firstWindow = await firstApp.firstWindow();
      await firstWindow.waitForLoadState('load');
      await firstWindow.waitForTimeout(500);
      await flushUntilMainContextArrives(firstWindow, intake);

      const appClosed = firstApp.waitForEvent('close');
      void firstWindow
        .evaluate(() => {
          void (globalThis as unknown as IntegrationTestWindow).electronAPI?.crash();
        })
        .catch(() => {
          // expected: window disappears when the app crashes
        });
      await appClosed;
      activeApp = undefined;
      intake.clear();

      // Phase 2: Relaunch — crash dump is processed on startup, error event sent to intake
      const secondApp = await launchApp(appDirectory, mode, intake, userDataDir, variant);
      activeApp = secondApp;
      const secondWindow = await secondApp.firstWindow();
      await secondWindow.waitForLoadState('load');

      const errorEvents = await flushUntilEventArrives(
        secondWindow,
        intake,
        'error',
        1,
        undefined,
        (event) => event.body.error.is_crash === true
      );
      expect(errorEvents).toHaveLength(1);

      const error = errorEvents[0].body;
      expect(error.error.is_crash).toBe(true);
      expect(error.error.source).toBe('source');
      expect(error.error.handling).toBe('unhandled');
      expect(error.error.stack).toBeTruthy();
    } finally {
      try {
        await activeApp?.close();
      } finally {
        await rm(userDataDir, { recursive: true, force: true });
      }
    }
  });
});

async function flushTransport(window: Page): Promise<void> {
  await window.evaluate(() => {
    return (globalThis as unknown as IntegrationTestWindow).electronAPI?.flushTransport();
  });
}

/**
 * Periodically flushes the transport and checks for events until `count` events of `type`
 * arrive or `timeout` ms elapses. Handles variable crash processing time across toolchains
 * and modes (e.g. slower when reading from an asar archive in packaged mode).
 */
function flushUntilMainContextArrives(window: Page, intake: Intake) {
  return flushUntilEventArrives(window, intake, 'execution_context', 1, undefined, isMainProcessEvent);
}

async function flushUntilEventArrives<T extends EventType>(
  window: Page,
  intake: Intake,
  type: T,
  count: number,
  timeout = 30 * ONE_SECOND,
  predicate?: (event: ReceivedEvent<EventBodyByType[T]>) => boolean
): Promise<ReceivedEvent<EventBodyByType[T]>[]> {
  const pollInterval = 500;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await flushTransport(window).catch(() => {
      /* empty */
    });
    const received = await intake
      .waitForEventCount(type, count, { timeout: Math.min(pollInterval, deadline - Date.now()), predicate })
      .catch(() => null);
    if (received) return received;
  }
  throw new Error(`Timed out waiting for ${count} "${type}" event(s) after ${timeout}ms`);
}
