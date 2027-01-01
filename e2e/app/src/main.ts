import '@datadog/electron-sdk/instrument';
import { app, BrowserWindow, ipcMain, net, protocol, session } from 'electron';
import * as http from 'node:http';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// A custom scheme must be registered as privileged (standard + secure) before app ready so that pages
// served through it can use the JS Self-Profiling API when the response carries the Document-Policy header.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let appProtocolRegistered = false;

function serveBridgeWindowOverAppProtocol(): void {
  if (appProtocolRegistered) {
    return;
  }
  appProtocolRegistered = true;
  protocol.handle('app', (request) => {
    const { pathname } = new URL(request.url);
    const fileName = pathname === '/' ? 'bridge-window.html' : pathname.replace(/^\//, '');
    const ext = fileName.split('.').pop();
    const contentType =
      ext === 'html'
        ? 'text/html'
        : ext === 'js'
          ? 'application/javascript'
          : ext === 'map'
            ? 'application/json'
            : 'application/octet-stream';
    const headers: Record<string, string> = { 'Content-Type': contentType };
    // Only the HTML document needs the policy that enables the profiler.
    if (ext === 'html') {
      headers['Document-Policy'] = 'js-profiling';
    }
    return new Response(fs.readFileSync(join(__dirname, fileName)), { headers });
  });
}
import {
  init,
  addError,
  logger,
  type LogStatus,
  addFeatureFlagEvaluations,
  _flushTransport,
  stopSession,
  getInternalContext,
  addDurationVital,
  startDurationVital,
  stopDurationVital,
  startOperation,
  succeedOperation,
  failOperation,
  setUserInfo,
  clearUserInfo,
  addUserExtraInfo,
  setAccountInfo,
  clearAccountInfo,
  addAccountExtraInfo,
  setGlobalContext,
  setGlobalContextProperty,
  removeGlobalContextProperty,
  clearGlobalContext,
  setTrackingConsent,
  type FailureReason,
  type AddDurationVitalOptions,
  type DurationVitalOptions,
  type FeatureOperationOptions,
  type UserInfo,
  type AccountInfo,
  type InitConfiguration,
  type RumBeforeSend,
  type LogBeforeSend,
  type TrackingConsent,
} from '@datadog/electron-sdk';

const isDebugMode = process.env.PWDEBUG === '1';
let mainWindow: BrowserWindow | null = null;
let testRendererWindow: BrowserWindow | null = null;
let rendererHttpServer: http.Server | null = null;

const noop = () => undefined;

const e2eControls: {
  beforeSendRum: RumBeforeSend;
  beforeSendLog: LogBeforeSend;
  init?: () => Promise<void>;
  openWindow?: () => void;
  shownWindows: string[];
} = {
  beforeSendRum: () => true,
  beforeSendLog: () => true,
  shownWindows: [],
};

(globalThis as Record<string, unknown>).__ddE2E = e2eControls;

// Electron windows are visible by default and Playwright's headless option does not apply to Electron, so a
// window created without `show: false` pops up on the developer's screen. Record such windows so the e2e
// fails the test that opened one.
if (!isDebugMode) {
  app.on('browser-window-created', (_event, win) => {
    win.on('show', () => e2eControls.shownWindows.push(`window ${win.id}`));
  });
}

function startRendererHttpServer(): Promise<number> {
  return new Promise((resolve) => {
    rendererHttpServer = http.createServer((_req, res) => {
      const htmlPath = join(__dirname, 'bridge-window.html');
      const jsPath = join(__dirname, 'bridge-window.js');

      if (_req.url === '/' || _req.url?.endsWith('.html')) {
        const html = fs.readFileSync(htmlPath, 'utf-8');
        res.writeHead(200, { 'Content-Type': 'text/html', 'Document-Policy': 'js-profiling' });
        res.end(html);
      } else if (_req.url?.endsWith('.js')) {
        const js = fs.readFileSync(jsPath, 'utf-8');
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(js);
      } else if (_req.url?.endsWith('.js.map')) {
        const mapPath = join(__dirname, 'bridge-window.js.map');
        try {
          const map = fs.readFileSync(mapPath, 'utf-8');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(map);
        } catch {
          res.writeHead(404);
          res.end();
        }
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    rendererHttpServer.listen(0, () => {
      const addr = rendererHttpServer!.address() as { port: number };
      resolve(addr.port);
    });
  });
}

void app.whenReady().then(async () => {
  const config = getConfiguration();
  // Opt-in: lets the file:// bridge window profile, as the playground does for its file:// renderer.
  if (process.env.DD_E2E_FILE_PROFILING === '1') {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      if (details.url.startsWith('file://') && details.url.endsWith('/bridge-window.html')) {
        callback({ responseHeaders: { ...details.responseHeaders, 'Document-Policy': ['js-profiling'] } });
      } else {
        callback({});
      }
    });
  }
  // DD_E2E_DEFER_INIT reproduces a deferred init(): the SDK is instrumented (preload registered) but init()
  // does not run and no window opens at startup. The e2e drives init and window creation from the main
  // process via __ddE2E, so it can control the order of init vs window open (there is no renderer yet to
  // use IPC).
  let initialized = false;
  if (process.env.DD_E2E_DEFER_INIT === '1') {
    console.log('Deferring SDK init (DD_E2E_DEFER_INIT=1)');
    e2eControls.init = async () => {
      initialized = await init(config);
    };
    e2eControls.openWindow = () => createWindow();
  } else {
    console.log('Initializing SDK with config:', config);
    initialized = await init(config);
  }
  console.log('SDK initialized:', initialized);

  ipcMain.handle('generateTelemetryErrors', (_event, count: number) => {
    for (let i = 0; i < count; i++) {
      generateTelemetryError(i);
    }
  });

  ipcMain.handle('getSessionId', () => getInternalContext()?.session_id);

  ipcMain.handle('stopSession', () => {
    stopSession();
  });

  ipcMain.handle('setTrackingConsent', (_event, consent: TrackingConsent) => {
    setTrackingConsent(consent);
  });

  ipcMain.handle('generateUncaughtException', () => {
    setTimeout(() => {
      throw new Error('test uncaught exception');
    });
  });

  ipcMain.handle('generateUnhandledRejection', () => {
    void Promise.reject(new Error('test unhandled rejection'));
  });

  ipcMain.handle(
    'generateMainLog',
    (_event, message: string, status: LogStatus, context?: Record<string, unknown>, errorMessage?: string) => {
      logger.log(message, context, status, errorMessage === undefined ? undefined : new Error(errorMessage));
    }
  );

  ipcMain.handle('generateManualError', (_event, startTime?: number, context?: Record<string, string>) => {
    addError(new Error('test manual error'), { context: context ?? { foo: 'bar' }, startTime });
  });

  ipcMain.handle('addDurationVital', (_event, name: string, options: AddDurationVitalOptions) => {
    addDurationVital(name, options);
  });

  ipcMain.handle('startDurationVital', (_event, name: string, options?: DurationVitalOptions) => {
    startDurationVital(name, options);
  });

  ipcMain.handle('stopDurationVital', (_event, name: string, options?: DurationVitalOptions) => {
    stopDurationVital(name, options);
  });

  ipcMain.handle('startOperation', (_event, name: string, options?: FeatureOperationOptions) => {
    startOperation(name, options);
  });

  ipcMain.handle('succeedOperation', (_event, name: string, options?: FeatureOperationOptions) => {
    succeedOperation(name, options);
  });

  ipcMain.handle(
    'failOperation',
    (_event, name: string, failureReason: FailureReason, options?: FeatureOperationOptions) => {
      failOperation(name, failureReason, options);
    }
  );

  ipcMain.handle('mainFetch', async (_event, url: string) => {
    const res = await fetch(url);
    await res.text();
    return res.status;
  });

  ipcMain.handle(
    'mainHttpRequest',
    (_event, url: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(url, (res) => {
          res.on('data', noop);
          res.on('end', () => resolve(res.statusCode ?? 0));
        });
        req.on('error', reject);
        req.end();
      })
  );

  ipcMain.handle(
    'mainNetRequest',
    (_event, url: string) =>
      new Promise<number>((resolve, reject) => {
        const req = net.request(url);
        req.on('response', (res) => {
          res.on('data', noop);
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end();
      })
  );

  ipcMain.handle('mainNetFetch', async (_event, url: string) => {
    const res = await net.fetch(url);
    await res.text();
    return res.status;
  });

  ipcMain.handle('flushTransport', async () => {
    await _flushTransport();
  });

  ipcMain.handle('setGlobalContext', (_event, context: Record<string, unknown>) => {
    setGlobalContext(context);
  });

  ipcMain.handle('addFeatureFlagEvaluations', (_event, evaluations: Record<string, unknown>) => {
    addFeatureFlagEvaluations(evaluations);
  });

  ipcMain.handle('setGlobalContextProperty', (_event, key: string, value: unknown) => {
    setGlobalContextProperty(key, value);
  });

  ipcMain.handle('removeGlobalContextProperty', (_event, key: string) => {
    removeGlobalContextProperty(key);
  });

  ipcMain.handle('clearGlobalContext', () => {
    clearGlobalContext();
  });

  ipcMain.handle('setUserInfo', (_event, user: UserInfo & { id: string }) => {
    setUserInfo(user);
  });

  ipcMain.handle('clearUserInfo', () => {
    clearUserInfo();
  });

  ipcMain.handle('addUserExtraInfo', (_event, extraInfo: Record<string, unknown>) => {
    addUserExtraInfo(extraInfo);
  });

  ipcMain.handle('setAccountInfo', (_event, accountInfo: AccountInfo) => {
    setAccountInfo(accountInfo);
  });

  ipcMain.handle('clearAccountInfo', () => {
    clearAccountInfo();
  });

  ipcMain.handle('addAccountExtraInfo', (_event, extraInfo: Record<string, unknown>) => {
    addAccountExtraInfo(extraInfo);
  });

  ipcMain.handle('openRendererProcess', () => {
    testRendererWindow = new BrowserWindow({
      width: 400,
      height: 300,
      show: isDebugMode,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    void testRendererWindow.loadFile(join(__dirname, 'main-window.html'));
    testRendererWindow.on('closed', () => {
      testRendererWindow = null;
    });
  });

  ipcMain.handle('closeRendererProcess', () => {
    testRendererWindow?.close();
    testRendererWindow = null;
  });

  // Simulates the app-driven crash recovery pattern Electron's own docs recommend: crash the
  // renderer, then reload the SAME webContents (it survives the process death) rather than closing
  // and recreating the window — so no 'web-contents-created' fires for the replacement renderer.
  // The reload is delayed slightly after 'render-process-gone': reloading in the same tick as the
  // crash races the OS tearing down the old process, which can take the whole webContents down with
  // it instead of respawning it — matching how a real app's own crash-recovery UI would only reload
  // once it has actually reacted to the crash, not synchronously within the same event loop turn.
  ipcMain.handle('crashAndReloadRendererProcess', () => {
    const wc = testRendererWindow?.webContents;
    if (!wc) return;
    wc.once('render-process-gone', () => {
      setTimeout(() => {
        // A query string (rather than wc.reload(), the same exact URL) makes the reloaded page's
        // execution_context.name distinguishable from the pre-crash one, without changing which
        // page/script actually runs.
        if (!wc.isDestroyed()) {
          void wc.loadURL(`${pathToFileURL(join(__dirname, 'main-window.html')).href}?revived=1`);
        }
      }, 500);
    });
    wc.forcefullyCrashRenderer();
  });

  ipcMain.handle('crash', () => {
    process.crash();
  });

  ipcMain.handle('openBridgeFileWindow', () => {
    const win = new BrowserWindow({
      width: 800,
      height: 600,
      show: isDebugMode,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    void win.loadFile(join(__dirname, 'bridge-window.html'));
  });

  ipcMain.handle('openBridgeFileWindowNoIsolation', () => {
    const win = new BrowserWindow({
      width: 800,
      height: 600,
      show: isDebugMode,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: false,
      },
    });
    void win.loadFile(join(__dirname, 'bridge-window.html'));
  });

  ipcMain.handle('openBridgeHttpWindow', async () => {
    const port = await startRendererHttpServer();
    const win = new BrowserWindow({
      width: 800,
      height: 600,
      show: isDebugMode,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    void win.loadURL(`http://localhost:${port}`);
  });

  ipcMain.handle('openBridgeAppProtocolWindow', () => {
    serveBridgeWindowOverAppProtocol();
    const win = new BrowserWindow({
      width: 800,
      height: 600,
      show: isDebugMode,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    void win.loadURL('app://bridge/');
  });

  // In deferred-init mode the e2e opens the window itself via __ddE2E; don't auto-open at startup.
  if (process.env.DD_E2E_DEFER_INIT !== '1') {
    createWindow();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 800,
    height: 600,
    show: isDebugMode, // Hidden by default, visible in debug mode
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  void mainWindow.loadFile(join(__dirname, 'main-window.html'));
}

/**
 * Provoke an SDK-internal error through a public API: `setAccountInfo` deep-clones its argument, so a
 * throwing getter surfaces as a monitored error and produces one error telemetry event.
 *
 * `discriminator` varies the message: telemetry deduplicates identical events per session, so without
 * it a burst collapses into a single event.
 */
function generateTelemetryError(discriminator: number) {
  setAccountInfo({
    id: 'telemetry-error',
    get name(): string {
      throw new Error(`expected error ${discriminator}`);
    },
  });
}

function getConfiguration(): InitConfiguration {
  if (process.env.DD_ELECTRON_SDK_CONFIG) {
    const config = JSON.parse(process.env.DD_ELECTRON_SDK_CONFIG) as InitConfiguration;
    if (process.env.DD_E2E_BEFORE_SEND_RUM === '1') {
      config.beforeSendRum = (event, context) => e2eControls.beforeSendRum(event, context);
    }
    if (process.env.DD_E2E_BEFORE_SEND_LOG === '1') {
      config.beforeSendLog = (event, context) => e2eControls.beforeSendLog(event, context);
    }
    return config;
  }
  throw new Error('DD_ELECTRON_SDK_CONFIG environment variable is not set');
}
