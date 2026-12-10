import { expect, type ElectronApplication, type Page } from '@playwright/test';
import type {
  LogStatus,
  AccountInfo,
  AddDurationVitalOptions,
  DurationVitalOptions,
  FailureReason,
  FeatureOperationOptions,
  TrackingConsent,
  UserInfo,
} from '@datadog/electron-sdk';
import { BridgeWindowPage } from './bridgeWindowPage';

// declare exposed IPC methods called directly in tests
interface ElectronAppWindow {
  electronAPI: {
    generateTelemetryErrors: (count: number) => Promise<void>;
    generateMainLog: (
      message: string,
      status: LogStatus,
      context?: Record<string, unknown>,
      errorMessage?: string
    ) => Promise<void>;
    generateManualError: (startTime?: number, context?: Record<string, string>) => Promise<void>;
    addDurationVital: (name: string, options: AddDurationVitalOptions) => Promise<void>;
    startDurationVital: (name: string, options?: DurationVitalOptions) => Promise<void>;
    stopDurationVital: (name: string, options?: DurationVitalOptions) => Promise<void>;
    startOperation: (name: string, options?: FeatureOperationOptions) => Promise<void>;
    succeedOperation: (name: string, options?: FeatureOperationOptions) => Promise<void>;
    failOperation: (name: string, failureReason: FailureReason, options?: FeatureOperationOptions) => Promise<void>;
    mainFetch: (url: string) => Promise<number>;
    mainHttpRequest: (url: string) => Promise<number>;
    mainNetRequest: (url: string) => Promise<number>;
    mainNetFetch: (url: string) => Promise<number>;
    flushTransport: () => Promise<void>;
    invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
    setGlobalContext: (context: Record<string, unknown>) => Promise<void>;
    setGlobalContextProperty: (key: string, value: unknown) => Promise<void>;
    removeGlobalContextProperty: (key: string) => Promise<void>;
    clearGlobalContext: () => Promise<void>;
    setUserInfo: (user: UserInfo) => Promise<void>;
    clearUserInfo: () => Promise<void>;
    addUserExtraInfo: (extraInfo: Record<string, unknown>) => Promise<void>;
    setAccountInfo: (accountInfo: AccountInfo) => Promise<void>;
    clearAccountInfo: () => Promise<void>;
    addAccountExtraInfo: (extraInfo: Record<string, unknown>) => Promise<void>;
    stopSession: () => Promise<void>;
    setTrackingConsent: (consent: TrackingConsent) => Promise<void>;
    getSessionId: () => Promise<string | undefined>;
    openBridgeFileWindow: () => Promise<void>;
    openBridgeFileWindowNoIsolation: () => Promise<void>;
    openBridgeHttpWindow: () => Promise<void>;
    openBridgeAppProtocolWindow: () => Promise<void>;
    openRendererProcess: () => Promise<void>;
    closeRendererProcess: () => Promise<void>;
    crashAndReloadRendererProcess: () => Promise<void>;
  };
}

/**
 * Page Object to interact with the main app window
 */
export class MainPage {
  constructor(private readonly page: Page) {}

  /** Waits for the main-process SDK to renew its session before generating more events. */
  async renewSession() {
    const previousSessionId = await this.getSessionId();
    expect(previousSessionId, 'An active session is required before renewal').toBeDefined();

    await this.stopSession();
    await this.generateActivity({ waitForPropagation: false });

    // A completed click does not mean browser-rum has delivered its action over IPC.
    // Generating identical telemetry before renewal can discard it as a duplicate.
    await expect
      .poll(
        async () => {
          const sessionId = await this.getSessionId();
          return sessionId !== undefined && sessionId !== previousSessionId;
        },
        { timeout: 10000, message: 'Expected a new active SDK session after renderer activity' }
      )
      .toBe(true);
  }

  private async getSessionId(): Promise<string | undefined> {
    return this.page.evaluate(() => (globalThis as unknown as ElectronAppWindow).electronAPI.getSessionId());
  }

  async stopSession() {
    await this.page.evaluate(() => (globalThis as unknown as ElectronAppWindow).electronAPI.stopSession());
  }

  async setTrackingConsent(consent: TrackingConsent) {
    await this.page.evaluate(
      (value) => (globalThis as unknown as ElectronAppWindow).electronAPI.setTrackingConsent(value),
      consent
    );
  }

  async generateActivity({ waitForPropagation = true } = {}) {
    await this.page.locator('#generate-activity').click();
    if (waitForPropagation) await this.waitForIpcPropagation();
  }

  private async waitForIpcPropagation() {
    // Wait for event propagation: renderer → bridge IPC -> main → transport
    await this.page.waitForTimeout(1000);
  }

  async generateTelemetryError() {
    await this.page.locator('#generate-telemetry-error').click();
  }

  async generateTelemetryErrors(count: number) {
    await this.page.evaluate(
      (n) => (globalThis as unknown as ElectronAppWindow).electronAPI.generateTelemetryErrors(n),
      count
    );
  }

  async generateUncaughtException() {
    await this.page.locator('#generate-uncaught-exception').click();
  }

  async generateUnhandledRejection() {
    await this.page.locator('#generate-unhandled-rejection').click();
  }

  async generateMainLog(
    message: string,
    status: LogStatus = 'info',
    context?: Record<string, unknown>,
    errorMessage?: string
  ) {
    await this.page.evaluate(
      ({ message, status, context, errorMessage }) =>
        (globalThis as unknown as ElectronAppWindow).electronAPI.generateMainLog(
          message,
          status,
          context,
          errorMessage
        ),
      { message, status, context, errorMessage }
    );
  }

  async generateManualError(startTime?: number, context?: Record<string, string>) {
    await this.page.evaluate(
      ({ startTime, context }) =>
        (globalThis as unknown as ElectronAppWindow).electronAPI.generateManualError(startTime, context),
      { startTime, context }
    );
  }

  async addDurationVital(name: string, options: AddDurationVitalOptions) {
    await this.page.evaluate(
      ({ name, options }) => (globalThis as unknown as ElectronAppWindow).electronAPI.addDurationVital(name, options),
      { name, options }
    );
  }

  async startDurationVital(name: string, options?: DurationVitalOptions) {
    await this.page.evaluate(
      ({ name, options }) => (globalThis as unknown as ElectronAppWindow).electronAPI.startDurationVital(name, options),
      { name, options }
    );
  }

  async stopDurationVital(name: string, options?: DurationVitalOptions) {
    await this.page.evaluate(
      ({ name, options }) => (globalThis as unknown as ElectronAppWindow).electronAPI.stopDurationVital(name, options),
      { name, options }
    );
  }

  async startOperation(name: string, options?: FeatureOperationOptions) {
    await this.page.evaluate(
      ({ name, options }) => (globalThis as unknown as ElectronAppWindow).electronAPI.startOperation(name, options),
      { name, options }
    );
  }

  async succeedOperation(name: string, options?: FeatureOperationOptions) {
    await this.page.evaluate(
      ({ name, options }) => (globalThis as unknown as ElectronAppWindow).electronAPI.succeedOperation(name, options),
      { name, options }
    );
  }

  async failOperation(name: string, failureReason: FailureReason, options?: FeatureOperationOptions) {
    await this.page.evaluate(
      ({ name, failureReason, options }) =>
        (globalThis as unknown as ElectronAppWindow).electronAPI.failOperation(name, failureReason, options),
      { name, failureReason, options }
    );
  }

  async mainFetch(url: string): Promise<number> {
    return await this.page.evaluate((u) => (globalThis as unknown as ElectronAppWindow).electronAPI.mainFetch(u), url);
  }

  async mainHttpRequest(url: string): Promise<number> {
    return await this.page.evaluate(
      (u) => (globalThis as unknown as ElectronAppWindow).electronAPI.mainHttpRequest(u),
      url
    );
  }

  async mainNetRequest(url: string): Promise<number> {
    return await this.page.evaluate(
      (u) => (globalThis as unknown as ElectronAppWindow).electronAPI.mainNetRequest(u),
      url
    );
  }

  async mainNetFetch(url: string): Promise<number> {
    return await this.page.evaluate(
      (u) => (globalThis as unknown as ElectronAppWindow).electronAPI.mainNetFetch(u),
      url
    );
  }

  async flushTransport() {
    await this.page.evaluate(() => (globalThis as unknown as ElectronAppWindow).electronAPI.flushTransport());
  }

  /** Invokes `channel` from the renderer, and returns what the handler answered or the message `invoke` rejected with. */
  async invoke(channel: string): Promise<{ result: unknown } | { error: string }> {
    return this.page.evaluate(
      (value) =>
        (globalThis as unknown as ElectronAppWindow).electronAPI.invoke(value).then(
          (result) => ({ result }),
          (error: Error) => ({ error: error.message })
        ),
      channel
    );
  }

  /** Invokes `channel` once per argument, all at once, and waits for every call to settle. */
  async invokeConcurrently(channel: string, args: unknown[]): Promise<void> {
    await this.page.evaluate(
      ({ channel, args }) =>
        Promise.allSettled(
          args.map((arg) => (globalThis as unknown as ElectronAppWindow).electronAPI.invoke(channel, arg))
        ),
      { channel, args }
    );
  }

  async setGlobalContext(context: Record<string, unknown>) {
    await this.page.evaluate(
      (c) => (globalThis as unknown as ElectronAppWindow).electronAPI.setGlobalContext(c),
      context
    );
  }

  async setGlobalContextProperty(key: string, value: unknown) {
    await this.page.evaluate(
      ([k, v]) => (globalThis as unknown as ElectronAppWindow).electronAPI.setGlobalContextProperty(k as string, v),
      [key, value]
    );
  }

  async removeGlobalContextProperty(key: string) {
    await this.page.evaluate(
      (k) => (globalThis as unknown as ElectronAppWindow).electronAPI.removeGlobalContextProperty(k),
      key
    );
  }

  async clearGlobalContext() {
    await this.page.evaluate(() => (globalThis as unknown as ElectronAppWindow).electronAPI.clearGlobalContext());
  }

  /**
   * Runs `read` while flushing the transport repeatedly.
   *
   * Renderer events reach the main process asynchronously over IPC, so a single flush can run before
   * the event has arrived and leave it batched until the next natural upload cycle — which the read's
   * own timeout then races. Flushing throughout removes that race.
   */
  async whileFlushing<T>(read: () => Promise<T>, intervalMs = 200): Promise<T> {
    let reading = true;
    const flushing = (async () => {
      while (reading) {
        await this.flushTransport();
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    })();

    try {
      return await read();
    } finally {
      reading = false;
      await flushing;
    }
  }

  async setUserInfo(user: UserInfo) {
    await this.page.evaluate((u) => (globalThis as unknown as ElectronAppWindow).electronAPI.setUserInfo(u), user);
  }

  async clearUserInfo() {
    await this.page.evaluate(() => (globalThis as unknown as ElectronAppWindow).electronAPI.clearUserInfo());
  }

  async addUserExtraInfo(extraInfo: Record<string, unknown>) {
    await this.page.evaluate(
      (info) => (globalThis as unknown as ElectronAppWindow).electronAPI.addUserExtraInfo(info),
      extraInfo
    );
  }

  async setAccountInfo(accountInfo: AccountInfo) {
    await this.page.evaluate(
      (a) => (globalThis as unknown as ElectronAppWindow).electronAPI.setAccountInfo(a),
      accountInfo
    );
  }

  async clearAccountInfo() {
    await this.page.evaluate(() => (globalThis as unknown as ElectronAppWindow).electronAPI.clearAccountInfo());
  }

  async addAccountExtraInfo(extraInfo: Record<string, unknown>) {
    await this.page.evaluate(
      (info) => (globalThis as unknown as ElectronAppWindow).electronAPI.addAccountExtraInfo(info),
      extraInfo
    );
  }

  crash() {
    void this.page
      .locator('#crash')
      .click()
      .catch(() => {
        // app will crash
      });
  }

  async openBridgeFileWindow(electronApp: ElectronApplication) {
    await this.page.evaluate(() => (globalThis as unknown as ElectronAppWindow).electronAPI.openBridgeFileWindow());
    return await BridgeWindowPage.waitForReady(electronApp);
  }

  async openBridgeFileWindowNoIsolation(electronApp: ElectronApplication) {
    await this.page.evaluate(() =>
      (globalThis as unknown as ElectronAppWindow).electronAPI.openBridgeFileWindowNoIsolation()
    );
    return await BridgeWindowPage.waitForReady(electronApp);
  }

  async openBridgeHttpWindow(electronApp: ElectronApplication) {
    await this.page.evaluate(() => (globalThis as unknown as ElectronAppWindow).electronAPI.openBridgeHttpWindow());
    return await BridgeWindowPage.waitForReady(electronApp);
  }

  async openBridgeAppProtocolWindow(electronApp: ElectronApplication) {
    await this.page.evaluate(() =>
      (globalThis as unknown as ElectronAppWindow).electronAPI.openBridgeAppProtocolWindow()
    );
    return await BridgeWindowPage.waitForReady(electronApp);
  }

  async openRendererProcess(): Promise<void> {
    await this.page.evaluate(() => (globalThis as unknown as ElectronAppWindow).electronAPI.openRendererProcess());
    await this.waitForIpcPropagation();
  }

  async closeRendererProcess(): Promise<void> {
    await this.page.evaluate(() => (globalThis as unknown as ElectronAppWindow).electronAPI.closeRendererProcess());
    await this.waitForIpcPropagation();
  }

  async crashAndReloadRendererProcess(): Promise<void> {
    await this.page.evaluate(() =>
      (globalThis as unknown as ElectronAppWindow).electronAPI.crashAndReloadRendererProcess()
    );
    await this.waitForIpcPropagation();
  }
}
