import { join } from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { test, expect, e2eAppDirectory } from '../lib/helpers';
import type { RumResourceEvent } from '@datadog/electron-sdk';
import { byMessageResource, isBridgeView, isMainProcessEvent, Span, type Intake } from '../lib/intake';
import { MainPage } from '../lib/mainPage';
import { SLOW_RESPONSE_DELAY_MS } from '../lib/testServer';

function matchResourceTraceId(resource: RumResourceEvent) {
  return (span: Span) => BigInt(`0x${span.trace_id}`) === BigInt(resource._dd.trace_id!);
}

test('emits a resource event for a main-process fetch', async ({ mainPage, intake, testServer }) => {
  await mainPage.flushTransport();
  const [{ body: mainContext }] = await intake.getEventsByType('execution_context', { predicate: isMainProcessEvent });

  const url = testServer.urlFor(200);
  await mainPage.mainFetch(url);
  await mainPage.flushTransport();

  const resourceEvents = await intake.getEventsByType('resource');
  expect(resourceEvents).toHaveLength(1);

  const resource = resourceEvents[0].body;
  expect(resource.resource.method).toBe('GET');
  expect(resource.resource.status_code).toBe(200);
  expect(resource.resource.url).toBe(url);
  expect(resource.application.id).toBe(mainContext.application.id);
  expect(resource.session.id).toBe(mainContext.session.id);
  expect(resource.execution_context).toMatchObject({ id: mainContext.execution_context.id, type: 'main-process' });
  expect(resource._dd.trace_id).toBeDefined();
  expect(resource._dd.span_id).toBeDefined();

  const span = await intake.waitForSpan(matchResourceTraceId(resource));
  expect(span.meta['_dd.application.id']).toBe(mainContext.application.id);
  expect(span.meta['_dd.session.id']).toBe(mainContext.session.id);
  expect(span.meta['_dd.execution_context.id']).toBe(mainContext.execution_context.id);
  expect(span.service).toBe('e2e-test-app');
});

test('emits a resource event for a main-process http.request', async ({ mainPage, intake, testServer }) => {
  await mainPage.flushTransport();
  const [{ body: mainContext }] = await intake.getEventsByType('execution_context', { predicate: isMainProcessEvent });

  const url = testServer.urlFor(404);
  await mainPage.mainHttpRequest(url);
  await mainPage.flushTransport();

  const resourceEvents = await intake.getEventsByType('resource');
  expect(resourceEvents).toHaveLength(1);

  const resource = resourceEvents[0].body;
  expect(resource.resource.method).toBe('GET');
  expect(resource.resource.status_code).toBe(404);
  expect(resource.resource.url).toBe(url);
  expect(resource.application.id).toBe(mainContext.application.id);
  expect(resource.session.id).toBe(mainContext.session.id);
  expect(resource.execution_context).toMatchObject({ id: mainContext.execution_context.id, type: 'main-process' });
  expect(resource._dd.trace_id).toBeDefined();
  expect(resource._dd.span_id).toBeDefined();

  const span = await intake.waitForSpan(matchResourceTraceId(resource));
  expect(span.meta['_dd.application.id']).toBe(mainContext.application.id);
  expect(span.meta['_dd.session.id']).toBe(mainContext.session.id);
  expect(span.meta['_dd.execution_context.id']).toBe(mainContext.execution_context.id);
  expect(span.service).toBe('e2e-test-app');
});

test('emits a resource event for a main-process net.request', async ({ mainPage, intake, testServer }) => {
  await mainPage.flushTransport();
  const [{ body: mainContext }] = await intake.getEventsByType('execution_context', { predicate: isMainProcessEvent });

  const url = testServer.urlFor(500);
  await mainPage.mainNetRequest(url);
  await mainPage.flushTransport();

  const resourceEvents = await intake.getEventsByType('resource');
  expect(resourceEvents).toHaveLength(1);

  const resource = resourceEvents[0].body;
  expect(resource.resource.method).toBe('GET');
  expect(resource.resource.status_code).toBe(500);
  expect(resource.resource.url).toBe(url);
  expect(resource.application.id).toBe(mainContext.application.id);
  expect(resource.session.id).toBe(mainContext.session.id);
  expect(resource.execution_context).toMatchObject({ id: mainContext.execution_context.id, type: 'main-process' });
  expect(resource._dd.trace_id).toBeDefined();
  expect(resource._dd.span_id).toBeDefined();

  const span = await intake.waitForSpan(matchResourceTraceId(resource));
  expect(span.meta['_dd.application.id']).toBe(mainContext.application.id);
  expect(span.meta['_dd.session.id']).toBe(mainContext.session.id);
  expect(span.meta['_dd.execution_context.id']).toBe(mainContext.execution_context.id);
  expect(span.service).toBe('e2e-test-app');
});

test('times a main-process net.request until its response headers', async ({ mainPage, intake, testServer }) => {
  await mainPage.flushTransport();
  await intake.getEventsByType('execution_context', { predicate: isMainProcessEvent });

  await mainPage.mainNetRequest(testServer.slowUrlFor(201));
  await mainPage.flushTransport();

  const resourceEvents = await intake.getEventsByType('resource');
  expect(resourceEvents).toHaveLength(1);

  const resource = resourceEvents[0].body;
  expect(resource.resource.status_code).toBe(201);
  expect(resource.resource.duration).toBeGreaterThanOrEqual(SLOW_RESPONSE_DELAY_MS * 1e6);

  const span = await intake.waitForSpan((span) => BigInt(`0x${span.span_id}`) === BigInt(resource._dd.span_id!));
  expect(span.meta['http.status_code']).toBe('201');
});

test('does not emit a resource event for SDK intake traffic', async ({ mainPage, intake }) => {
  await mainPage.flushTransport();
  await intake.getEventsByType('execution_context', { predicate: isMainProcessEvent });

  const intakeUrl = `http://localhost:${intake.getPort()}/api/v2/rum`;
  await mainPage.mainHttpRequest(intakeUrl);
  await mainPage.flushTransport();

  await intake.assertNoNewEvents('resource');
});

const UUID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HANDLER_DELAY_MS = 100;
const CONCURRENT_CALLS = 50;
// Pages that aren't cross-origin isolated round `performance.now()` to 100 µs: 1 ms covers it at both ends of a call.
const RENDERER_CLOCK_TOLERANCE_NS = 1e6;

test.describe('IPC resources', () => {
  test.use({ ipcResourcesEnabled: true });

  test('reports an ipcMain handler call as a message resource', async ({ electronApp, mainPage, intake }) => {
    await mainPage.flushTransport();
    const [{ body: mainContext }] = await intake.getEventsByType('execution_context', {
      predicate: isMainProcessEvent,
    });
    await electronApp.evaluate(({ ipcMain }, delay) => {
      ipcMain.handle('e2e:settings', () => new Promise((resolve) => setTimeout(() => resolve('value'), delay)));
    }, HANDLER_DELAY_MS);

    expect(await mainPage.invoke('e2e:settings')).toEqual({ result: 'value' });
    await mainPage.flushTransport();

    const resourceEvents = await intake.getSettledEventsByType('resource', {
      predicate: byMessageResource('e2e:settings'),
    });
    expect(resourceEvents).toHaveLength(1);

    const resource = resourceEvents[0].body;
    expect(resource.resource.message).toEqual({
      id: expect.stringMatching(UUID_REGEX),
      role: 'destination',
      api: 'handle',
      is_error: false,
    });
    // Node timers can fire slightly before their delay, as measured on the SDK's finer clock.
    expect(resource.resource.duration).toBeGreaterThanOrEqual((HANDLER_DELAY_MS - 10) * 1e6);
    expect(resource.application.id).toBe(mainContext.application.id);
    expect(resource.session.id).toBe(mainContext.session.id);
    expect(resource.execution_context).toMatchObject({ id: mainContext.execution_context.id, type: 'main-process' });
  });

  for (const target of ['webContents.ipc', 'webFrameMain.ipc'] as const) {
    test(`reports a call to a handler registered on ${target}, after a reload`, async ({
      electronApp,
      window: page,
      mainPage,
      intake,
    }) => {
      // Electron keeps both objects across a reload, and doesn't report the main frame again with frame-created.
      await page.reload();
      await electronApp.evaluate(({ BrowserWindow }, ipcTarget) => {
        const { webContents } = BrowserWindow.getAllWindows()[0];
        const ipc = ipcTarget === 'webContents.ipc' ? webContents.ipc : webContents.mainFrame.ipc;
        ipc.handle('e2e:settings', () => 'value');
      }, target);

      expect(await mainPage.invoke('e2e:settings')).toEqual({ result: 'value' });
      await mainPage.flushTransport();

      const resourceEvents = await intake.getSettledEventsByType('resource', {
        predicate: byMessageResource('e2e:settings'),
      });
      expect(resourceEvents).toHaveLength(1);
    });
  }

  test('reports a call to a handler registered on the webFrameMain.ipc of a window.open popup', async ({
    electronApp,
    window: page,
    intake,
  }) => {
    await electronApp.evaluate(
      ({ BrowserWindow }, preload) => {
        BrowserWindow.getAllWindows()[0].webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: { show: process.env.PWDEBUG === '1', webPreferences: { preload } },
        }));
      },
      join(e2eAppDirectory, 'dist/preload.js')
    );
    const [popup] = await Promise.all([
      electronApp.waitForEvent('window'),
      page.evaluate(() => {
        (globalThis as unknown as { open: (url: string) => void }).open('main-window.html');
      }),
    ]);
    await popup.waitForLoadState('load');
    await electronApp.evaluate(({ webContents }) => {
      const popupContents = webContents.getAllWebContents().find((contents) => contents.opener);
      popupContents!.mainFrame.ipc.handle('e2e:settings', () => 'value');
    });

    const popupPage = new MainPage(popup);
    expect(await popupPage.invoke('e2e:settings')).toEqual({ result: 'value' });
    await popupPage.flushTransport();

    const resourceEvents = await intake.getSettledEventsByType('resource', {
      predicate: byMessageResource('e2e:settings'),
    });
    expect(resourceEvents).toHaveLength(1);
  });

  test('flags a handler that rejects, whose error still reaches the renderer', async ({
    electronApp,
    mainPage,
    intake,
  }) => {
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.handle('e2e:failing', () => Promise.reject(new Error('handler failed')));
    });

    expect(await mainPage.invoke('e2e:failing')).toEqual({ error: expect.stringContaining('handler failed') });
    await mainPage.flushTransport();

    const [{ body: resource }] = await intake.getEventsByType('resource', {
      predicate: byMessageResource('e2e:failing'),
    });
    expect(resource.resource.message?.is_error).toBe(true);
  });

  test('reports the single call a handleOnce handler answers', async ({ electronApp, mainPage, intake }) => {
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.handleOnce('e2e:once', () => 'value');
    });

    expect(await mainPage.invoke('e2e:once')).toEqual({ result: 'value' });
    expect(await mainPage.invoke('e2e:once')).toEqual({ error: expect.stringContaining('No handler registered') });
    await mainPage.flushTransport();

    const resourceEvents = await intake.getSettledEventsByType('resource', {
      predicate: byMessageResource('e2e:once'),
    });
    expect(resourceEvents).toHaveLength(1);
  });

  test.describe('with the Electron plugin', () => {
    test.use({ rumBrowserSdk: {}, electronPluginEnabled: true });

    for (const target of ['the main window', 'a window without sandbox and context isolation'] as const) {
      test(`pairs a renderer invoke with the handler call it triggers, in ${target}`, async ({
        electronApp,
        mainPage,
        intake,
      }) => {
        await electronApp.evaluate(({ ipcMain }, delay) => {
          ipcMain.handle('e2e:settings', () => new Promise((resolve) => setTimeout(() => resolve('value'), delay)));
        }, HANDLER_DELAY_MS);
        const page = target === 'the main window' ? mainPage : await openMainPageWithoutIsolation(electronApp);

        expect(await page.invoke('e2e:settings')).toEqual({ result: 'value' });
        await page.flushTransport();

        const { sources, destinations } = await readCallSides(intake, 'e2e:settings');
        expect(sources).toHaveLength(1);
        expect(destinations).toHaveLength(1);
        const [{ body: source }] = sources;
        const [{ body: destination }] = destinations;
        expect(source.resource.message).toEqual({
          id: destination.resource.message!.id,
          role: 'source',
          api: 'invoke',
          is_error: false,
        });
        expect(source.resource.duration).toBeGreaterThanOrEqual(
          destination.resource.duration! - RENDERER_CLOCK_TOLERANCE_NS
        );
        expect(isMainProcessEvent(sources[0])).toBe(false);
      });
    }

    test('pairs overlapping invokes on a channel with their own handler calls', async ({
      electronApp,
      mainPage,
      intake,
    }) => {
      await electronApp.evaluate(({ ipcMain }) => {
        ipcMain.handle('e2e:delayed', (_event, delay: number) => new Promise((resolve) => setTimeout(resolve, delay)));
      });
      // Handler delays 20 ms apart: in any wrong pairing, some source would be shorter than the handler call it got.
      const delays = Array.from({ length: CONCURRENT_CALLS }, (_, index) => index * 20);

      await mainPage.invokeConcurrently('e2e:delayed', delays);
      await mainPage.flushTransport();

      const { sources, destinations } = await readCallSides(intake, 'e2e:delayed');
      expect(sources).toHaveLength(CONCURRENT_CALLS);
      expect(destinations).toHaveLength(CONCURRENT_CALLS);
      const durationById = new Map(
        destinations.map(({ body }) => [body.resource.message!.id, body.resource.duration!])
      );
      expect(durationById.size).toBe(CONCURRENT_CALLS);
      expect(new Set(sources.map(({ body }) => body.resource.message!.id))).toEqual(new Set(durationById.keys()));
      for (const { body } of sources) {
        expect(body.resource.duration).toBeGreaterThanOrEqual(
          durationById.get(body.resource.message!.id)! - RENDERER_CLOCK_TOLERANCE_NS
        );
      }
    });

    test('flags the renderer side of a call whose handler rejects', async ({ electronApp, mainPage, intake }) => {
      await electronApp.evaluate(({ ipcMain }) => {
        ipcMain.handle('e2e:failing', () => Promise.reject(new Error('handler failed')));
      });

      expect(await mainPage.invoke('e2e:failing')).toEqual({ error: expect.stringContaining('handler failed') });
      await mainPage.flushTransport();

      const { sources, destinations } = await readCallSides(intake, 'e2e:failing');
      expect(sources.map(({ body }) => body.resource.message)).toEqual([
        { id: destinations[0].body.resource.message!.id, role: 'source', api: 'invoke', is_error: true },
      ]);
    });
  });
});

test.describe('by default, with the Electron plugin', () => {
  test.use({ rumBrowserSdk: {}, electronPluginEnabled: true });

  test('reports no IPC resource', async ({ electronApp, mainPage, intake }) => {
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.handle('e2e:settings', () => 'value');
    });

    expect(await mainPage.invoke('e2e:settings')).toEqual({ result: 'value' });
    await mainPage.flushTransport();

    // The page's Browser SDK runs, with the plugin.
    await intake.getEventsByType('view', { predicate: isBridgeView });
    await intake.assertNoNewEvents('resource', { predicate: ({ body }) => body.resource.url === 'e2e:settings' });
  });
});

/** Opens the main window's page in a window whose preloads share its world: no sandbox, no context isolation. */
async function openMainPageWithoutIsolation(electronApp: ElectronApplication): Promise<MainPage> {
  const [page] = await Promise.all([
    electronApp.waitForEvent('window'),
    electronApp.evaluate(
      ({ BrowserWindow }, { preload, html }) => {
        const win = new BrowserWindow({
          show: false,
          webPreferences: { preload, contextIsolation: false, sandbox: false },
        });
        void win.loadFile(html);
      },
      { preload: join(e2eAppDirectory, 'dist/preload.js'), html: join(e2eAppDirectory, 'dist/main-window.html') }
    ),
  ]);
  await page.waitForLoadState('load');
  return new MainPage(page);
}

/** Waits for the resources of the IPC calls on `channel`, split into the renderers' and the main process's. */
async function readCallSides(intake: Intake, channel: string) {
  const resourceEvents = await intake.getSettledEventsByType('resource', { predicate: byMessageResource(channel) });
  return {
    sources: resourceEvents.filter(({ body }) => body.resource.message?.role === 'source'),
    destinations: resourceEvents.filter(({ body }) => body.resource.message?.role === 'destination'),
  };
}
