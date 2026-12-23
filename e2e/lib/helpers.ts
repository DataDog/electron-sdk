import { test as base, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Intake, registerAppPath } from './intake';
import { TestServer } from './testServer';
import { MainPage } from './mainPage';
import { assertExpectedElectronVersion, getCompatibilityRun } from './compatibility';
import type { InitConfiguration } from '@datadog/electron-sdk';

const compatibilityRoot = getCompatibilityRun()?.root;
export const e2eAppDirectory = compatibilityRoot ? join(compatibilityRoot, 'e2e-app') : join(__dirname, '../app');

// Get electron executable path from the app's node_modules
// eslint-disable-next-line @typescript-eslint/no-require-imports
const electronPath = require(join(e2eAppDirectory, 'node_modules/electron')) as string;

// Variables forwarded to the Electron child process. Keep this list minimal:
// system essentials for the binary to launch, plus the few flags the test app
// and Playwright themselves read. Anything else is intentionally dropped to avoid
// leaking variables that change behavior (e.g. OTEL_TRACES_EXPORTER=otlp would
// make dd-trace switch off the experimental electron exporter the SDK relies on).
const HOST_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'DISPLAY',
  'XAUTHORITY',
  'CI',
  'PWDEBUG',
];

/** Launch environment that enables IPC resources: the instrument entry reads the variable when it loads. */
export const IPC_RESOURCES_ENV = { DD_ELECTRON_EXPERIMENTAL_IPC_RESOURCES_ENABLED: 'true' };

export interface IntakeFixtures {
  intake: Intake;
  initialIntakeQuotaDecision: 'quota_ok' | 'quota_ko';
}

export interface TestFixtures {
  electronApp: ElectronApplication;
  window: Page;
  mainPage: MainPage;
  testServer: TestServer;
  rumBrowserSdk: Record<string, unknown> | null;
  sdkConfigOverrides: Partial<InitConfiguration> | null;
  beforeSendRumEnabled: boolean;
  beforeSendLogEnabled: boolean;
  fileProfiling: boolean;
  ipcResourcesEnabled: boolean;
  /** Adds `electronPlugin()` to the Browser SDK that `rumBrowserSdk` runs in the main window. */
  electronPluginEnabled: boolean;
}

/**
 * Playwright test with only the intake, for tests that launch their app themselves. The intake fails the test if a
 * payload contains the app path registered at launch.
 */
export const intakeTest = base.extend<IntakeFixtures>({
  initialIntakeQuotaDecision: ['quota_ok', { option: true }],

  intake: [
    async ({ initialIntakeQuotaDecision }, use) => {
      const intake = new Intake();
      await intake.start();
      intake.setQuotaResponse(initialIntakeQuotaDecision);
      await use(intake);
      try {
        intake.assertNoAppPath();
      } finally {
        await intake.stop();
      }
    },
    { option: true },
  ],
});

/**
 * Custom Playwright test with Electron app fixtures.
 * Automatically launches the app before each test and closes it after.
 */
export const test = intakeTest.extend<TestFixtures>({
  testServer: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const testServer = new TestServer();
      await testServer.start();
      await use(testServer);
      await testServer.stop();
    },
    { option: true },
  ],

  electronApp: async (
    {
      intake,
      rumBrowserSdk,
      sdkConfigOverrides,
      beforeSendRumEnabled,
      beforeSendLogEnabled,
      fileProfiling,
      ipcResourcesEnabled,
      electronPluginEnabled,
    },
    use
  ) => {
    const userDataDir = await createUserDataDir();
    const electronApp = await launchApp(intake, userDataDir, rumBrowserSdk, sdkConfigOverrides, {
      ...(beforeSendRumEnabled && { DD_E2E_BEFORE_SEND_RUM: '1' }),
      ...(beforeSendLogEnabled && { DD_E2E_BEFORE_SEND_LOG: '1' }),
      ...(fileProfiling && { DD_E2E_FILE_PROFILING: '1' }),
      ...(ipcResourcesEnabled && IPC_RESOURCES_ENV),
      ...(electronPluginEnabled && { DD_E2E_ELECTRON_PLUGIN: '1' }),
    });
    await use(electronApp);
    await electronApp.close();
    await cleanupUserDataDir(userDataDir);
  },

  window: [
    async ({ electronApp }, use) => {
      const { window } = await waitForWindowLoaded(electronApp);
      await use(window);
    },
    { auto: true },
  ],

  mainPage: async ({ window }, use) => {
    await use(new MainPage(window));
  },

  rumBrowserSdk: [null, { option: true }],

  sdkConfigOverrides: [null, { option: true }],

  beforeSendRumEnabled: [false, { option: true }],
  beforeSendLogEnabled: [false, { option: true }],

  fileProfiling: [false, { option: true }],

  ipcResourcesEnabled: [false, { option: true }],

  electronPluginEnabled: [false, { option: true }],
});

async function launchApp(
  intake: Intake,
  userDataDir: string,
  rumBrowserSdk: Record<string, unknown> | null = null,
  sdkConfigOverrides: Partial<InitConfiguration> | null = null,
  extraEnv: Record<string, string> = {}
): Promise<ElectronApplication> {
  const env: Record<string, string> = {};
  for (const key of HOST_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }

  const electronSdkConfig: InitConfiguration = {
    site: 'datadoghq.com',
    proxy: `http://localhost:${intake.getPort()}`,
    clientToken: 'test-client-token',
    service: 'e2e-test-app',
    applicationId: 'e2e-test-app-id',
    env: 'test',
    version: '1.0.0',
    sessionSampleRate: 100,
    sessionReplaySampleRate: 100,
    profilingSampleRate: 100,
    telemetrySampleRate: 100,
    telemetryConfigurationSampleRate: 100,
    telemetryUsageSampleRate: 100,
    defaultPrivacyLevel: 'mask',
    allowedRendererHosts: ['*'],
    ...(sdkConfigOverrides ?? {}),
  };
  env.DD_ELECTRON_SDK_CONFIG = JSON.stringify(electronSdkConfig);

  if (rumBrowserSdk !== null) {
    env.DD_RUM_BROWSER_SDK = JSON.stringify({
      applicationId: 'blank',
      clientToken: 'blank',
      site: 'datadoghq.com',
      service: 'e2e-main-window',
      sessionSampleRate: 100,
      sessionReplaySampleRate: 100,
      trackUserInteractions: true,
      ...rumBrowserSdk,
    });
  }

  Object.assign(env, extraEnv);

  const electronApp = await electron.launch({
    // Surface launch failures before the 30-second test timeout.
    timeout: process.platform === 'win32' ? 20_000 : undefined,
    executablePath: electronPath,
    args: [join(e2eAppDirectory, 'dist/main.js'), `--user-data-dir=${userDataDir}`],
    env,
  });
  try {
    await assertExpectedElectronVersion(electronApp);
    await registerAppPath(intake, electronApp);
    failOnShownWindowAtClose(electronApp);
    return electronApp;
  } catch (error) {
    await electronApp.close();
    throw error;
  }
}

/**
 * Fails the test when the app showed a window outside debug mode (see `shownWindows` in the e2e app). The check
 * runs on close so it also covers apps that tests launch and close themselves.
 */
function failOnShownWindowAtClose(electronApp: ElectronApplication): void {
  const close = electronApp.close.bind(electronApp);
  electronApp.close = async () => {
    const shownWindows = await electronApp
      .evaluate(() => (globalThis as unknown as { __ddE2E: { shownWindows: string[] } }).__ddE2E.shownWindows)
      // The app may already be gone (crash scenarios): nothing left to check.
      .catch(() => []);
    await close();
    if (shownWindows.length > 0) {
      throw new Error(`The app showed ${shownWindows.join(', ')} outside debug mode: create windows with show: false`);
    }
  };
}

async function waitForWindowLoaded(electronApp: ElectronApplication): Promise<{ window: Page }> {
  const window = await electronApp.firstWindow();
  window.on('console', (msg) => {
    const text = msg.text();
    // The main window is served over file://, which cannot carry the `Document-Policy: js-profiling` header,
    // so the Browser SDK profiler always fails to start there. That failure is expected in this setup;
    // drop its noise (the bridge windows that actually profile are served over app:// / http with the header).
    if (text.includes('js-profiling') || text.includes('Profiler startup failed')) {
      return;
    }
    console.log('Browser console:', text);
  });
  await window.waitForLoadState('load');
  await window.waitForTimeout(500);
  return { window };
}

export async function launchAppManually(
  intake: Intake,
  userDataDir: string,
  sdkConfigOverrides: Partial<InitConfiguration> | null = null
): Promise<{ electronApp: ElectronApplication; window: Page; mainPage: MainPage }> {
  const electronApp = await launchApp(intake, userDataDir, null, sdkConfigOverrides);
  try {
    const { window } = await waitForWindowLoaded(electronApp);
    return { electronApp, window, mainPage: new MainPage(window) };
  } catch (error) {
    await electronApp.close();
    throw error;
  }
}

export async function launchDeferredInitApp(
  intake: Intake,
  userDataDir: string,
  sdkConfigOverrides: Partial<InitConfiguration> = {},
  extraEnv: Record<string, string> = {}
): Promise<ElectronApplication> {
  return launchApp(
    intake,
    userDataDir,
    null,
    {
      allowedRendererHosts: ['deferred-init.example.com'],
      defaultPrivacyLevel: 'allow',
      ...sdkConfigOverrides,
    },
    { DD_E2E_DEFER_INIT: '1', ...extraEnv }
  );
}

export async function createUserDataDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'electron-sdk-e2e-'));
}

export async function cleanupUserDataDir(userDataDir: string): Promise<void> {
  await rm(userDataDir, { recursive: true, force: true });
}

export { expect } from '@playwright/test';
