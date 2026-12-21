import { test as base, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Intake, registerAppPath } from '../../lib/intake';
import { TestServer } from '../../lib/testServer';
import { assertExpectedElectronVersion, getCompatibilityRun } from '../../lib/compatibility';
import type { IntegrationApp, IntegrationMode, IntegrationVariant } from '../../playwright.config';
import type { InitConfiguration } from '@datadog/electron-sdk';

export function getIntegrationAppDirectory(app: IntegrationApp, variant: IntegrationVariant): string {
  const root = getCompatibilityRun()?.root;
  if (!root && variant === 'pnpm-plugin-copy') return join(__dirname, '../generated/electron-builder-vite/pnpm');
  return root ? join(root, 'integration-apps', app, variant ?? 'default') : join(__dirname, '../apps', app);
}

export interface IntegrationFixtures {
  /** The integration app name, set via Playwright project `use` config. */
  app: IntegrationApp;
  /** The test mode (dev or packaged), set via Playwright project `use` config. */
  mode: IntegrationMode;
  /** Optional build/package variant for an integration app. */
  variant: IntegrationVariant;
  /** Launch directory, isolated from the installation for the non-hoisted pnpm variant. */
  appDirectory: string;
  /** Local HTTP intake server capturing RUM events. */
  intake: Intake;
  /** Local HTTP server used as a controllable destination for outbound requests. */
  testServer: TestServer;
  /** Playwright handle for the running Electron application. */
  electronApp: ElectronApplication;
  /** The app's first renderer window. Auto-setup before each test. */
  window: Page;
}

export const test = base.extend<IntegrationFixtures>({
  app: ['' as IntegrationApp, { option: true }],
  mode: ['' as IntegrationMode, { option: true }],
  variant: [null, { option: true }],

  appDirectory: async ({ app, variant }, use) => {
    const source = getIntegrationAppDirectory(app, variant);
    if (variant !== 'pnpm-plugin-copy') return use(source);

    const isolated = await mkdtemp(join(tmpdir(), 'electron-sdk-pnpm-'));
    try {
      // Only plugin output leaves the installation; no packager can fill missing runtime dependencies.
      await cp(join(source, 'dist'), join(isolated, 'dist'), { recursive: true, verbatimSymlinks: true });
      await copyFile(join(source, 'package.json'), join(isolated, 'package.json'));
      await use(isolated);
    } finally {
      await rm(isolated, { recursive: true, force: true });
    }
  },

  intake: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const intake = new Intake();
      await intake.start();
      await use(intake);
      try {
        intake.assertNoAppPath();
      } finally {
        await intake.stop();
      }
    },
    { option: true },
  ],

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

  electronApp: async ({ appDirectory, mode, variant, intake }, use) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'electron-sdk-integration-'));
    const electronApp = await launchApp(appDirectory, mode, intake, userDataDir, variant);
    await use(electronApp);
    await electronApp.close();
    await rm(userDataDir, { recursive: true, force: true });
  },

  window: async ({ electronApp }, use) => {
    const window = await electronApp.firstWindow();
    await window.waitForLoadState('load');
    // Small buffer for the SDK and browser-rum to initialize
    await window.waitForTimeout(500);
    await use(window);
  },
});

/**
 * Launches the integration app and returns the ElectronApplication handle.
 * Call this directly in tests that need to control the app lifecycle (e.g. crash tests).
 */
export async function launchApp(
  appDir: string,
  mode: IntegrationMode,
  intake: Intake,
  userDataDir: string,
  variant: IntegrationVariant = null
): Promise<ElectronApplication> {
  const electronApp = await launchAppProcess(appDir, mode, buildSdkConfig(intake), userDataDir, variant);
  try {
    await registerAppPath(intake, electronApp);
    return electronApp;
  } catch (error) {
    await electronApp.close();
    throw error;
  }
}

async function launchAppProcess(
  appDir: string,
  mode: IntegrationMode,
  config: InitConfiguration,
  userDataDir: string,
  variant: IntegrationVariant
): Promise<ElectronApplication> {
  const userDataArgs = [`--user-data-dir=${userDataDir}`];

  if (mode === 'packaged') {
    return launchAndAssertVersion({
      executablePath: findPackagedBinary(appDir, variant),
      args: userDataArgs,
      env: { ...process.env, DD_SDK_CONFIG: JSON.stringify(config) },
    });
  }

  // Dev mode: launch electron directly against the webpack/vite build output.
  // The electron binary is resolved from the app's own node_modules so it matches
  // the app's declared peer dependency version.
  const installation =
    variant === 'pnpm-plugin-copy' ? getIntegrationAppDirectory('electron-builder-vite', variant) : appDir;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const electronPath = require(join(installation, 'node_modules/electron')) as string;
  const mainScript = findDevMainScript(appDir, variant);

  return launchAndAssertVersion({
    executablePath: electronPath,
    args: [mainScript, ...userDataArgs],
    env: { ...process.env, DD_SDK_CONFIG: JSON.stringify(config) },
  });
}

async function launchAndAssertVersion(options: Parameters<typeof electron.launch>[0]): Promise<ElectronApplication> {
  // Surface launch failures before the integration test timeout.
  const app = await electron.launch({ ...options, timeout: process.platform === 'win32' ? 20_000 : undefined });
  try {
    await assertExpectedElectronVersion(app);
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

function buildSdkConfig(intake: Intake): InitConfiguration {
  return {
    site: 'datadoghq.com',
    proxy: `http://localhost:${intake.getPort()}/api/v2/rum`,
    clientToken: 'integration-test-token',
    service: 'integration-test-app',
    applicationId: 'integration-test-app-id',
    env: 'test',
    version: '1.0.0',
    telemetrySampleRate: 100,
    defaultPrivacyLevel: 'mask',
    allowedRendererHosts: ['*'],
  };
}

/**
 * Returns the compiled main script path for dev-mode launch.
 * Each integration app declares its dev main entry in `package.json` under
 * `integration.devMain` — a path relative to the app directory.
 */
export function findDevMainScript(appDir: string, variant: IntegrationVariant): string {
  const pkgPath = join(appDir, 'package.json');
  const integration = getIntegrationLaunchConfiguration(pkgPath, variant);
  const devMain = integration.devMain;

  if (!devMain) {
    throw new Error(
      `No "integration.devMain" field in ${pkgPath}. ` +
        `Add it pointing to the compiled main script (e.g. ".webpack/{arch}/main/index.js").`
    );
  }

  const resolved = join(appDir, devMain.replace('{arch}', process.arch));
  if (!existsSync(resolved)) {
    throw new Error(`Dev main script not found at ${resolved}. Make sure to run yarn test:integration:init first.`);
  }

  return resolved;
}

/**
 * Finds the packaged Electron binary using the explicit `integration.packagedBinary` field
 * from the app's `package.json`. Supports per-platform paths with optional `{arch}` placeholder.
 *
 * Key resolution: `${platform}-${arch}` (e.g. "darwin-arm64") takes precedence over
 * `${platform}` (e.g. "darwin"), allowing arch-specific overrides where packagers use
 * different output directory names per arch (e.g. electron-builder: `mac-arm64` vs `mac`).
 */
export function findPackagedBinary(appDir: string, variant: IntegrationVariant): string {
  const pkgPath = join(appDir, 'package.json');
  const integration = getIntegrationLaunchConfiguration(pkgPath, variant);
  const packagedBinary = integration.packagedBinary;

  if (!packagedBinary) {
    throw new Error(
      `No "integration.packagedBinary" field in ${pkgPath}. ` + `Add it with per-platform paths (darwin/linux/win32).`
    );
  }

  const platform = process.platform;
  const arch = process.arch;
  // Prefer platform+arch key (e.g. "darwin-arm64") over platform key (e.g. "darwin")
  const template = packagedBinary[`${platform}-${arch}`] ?? packagedBinary[platform];

  if (!template) {
    throw new Error(`No "integration.packagedBinary" entry for "${platform}-${arch}" or "${platform}" in ${pkgPath}.`);
  }

  const resolved = join(appDir, template.replace('{arch}', arch));

  if (!existsSync(resolved)) {
    throw new Error(`Packaged binary not found at ${resolved}. Run yarn test:integration:init first.`);
  }

  return resolved;
}

interface IntegrationLaunchConfiguration {
  devMain?: string;
  packagedBinary?: Record<string, string>;
}

function getIntegrationLaunchConfiguration(
  packageJsonPath: string,
  variant: IntegrationVariant
): IntegrationLaunchConfiguration {
  const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
    integration?: IntegrationLaunchConfiguration & {
      variants?: Partial<Record<NonNullable<IntegrationVariant>, IntegrationLaunchConfiguration>>;
    };
  };
  const integration = pkg.integration;

  if (!integration) {
    throw new Error(`No "integration" field in ${packageJsonPath}.`);
  }
  if (!variant || (getCompatibilityRun()?.root && !integration.variants)) return integration;

  const variantConfiguration = integration.variants?.[variant];
  if (!variantConfiguration) {
    throw new Error(`No integration variant "${variant}" in ${packageJsonPath}.`);
  }
  return variantConfiguration;
}

export { expect } from '@playwright/test';
