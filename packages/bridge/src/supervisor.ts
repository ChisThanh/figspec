import { BridgeClient, BridgeConnectionError } from "./client.js";
import { FigspecBridgeServer } from "./server.js";

export interface BridgeSupervisorOptions {
  client: BridgeClient;
  dataDir?: string;
  /** How often to check that some session still serves the bridge. */
  watchIntervalMs?: number;
  /** How long to wait for another session that won the port. */
  takeoverTimeoutMs?: number;
  log?: (message: string) => void;
}

/**
 * Keeps one Local Bridge alive across several MCP sessions.
 * Exactly one session owns the port; when it exits, any other session takes over.
 */
export class BridgeSupervisor {
  private readonly client: BridgeClient;
  private readonly dataDir?: string;
  private readonly watchIntervalMs: number;
  private readonly takeoverTimeoutMs: number;
  private readonly log: (message: string) => void;
  private bridge: FigspecBridgeServer | null = null;
  private inFlight: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(options: BridgeSupervisorOptions) {
    this.client = options.client;
    this.dataDir = options.dataDir;
    this.watchIntervalMs = options.watchIntervalMs ?? 3_000;
    this.takeoverTimeoutMs = options.takeoverTimeoutMs ?? 5_000;
    this.log = options.log ?? (() => undefined);
    this.client.setRecovery(() => this.ensure());
  }

  get ownsBridge(): boolean {
    return this.bridge !== null;
  }

  /** Resolve once a bridge answers, starting one in this process if needed. */
  ensure(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error("MCP session is shutting down."));
    this.inFlight ??= this.connectOrStart().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  watch(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      if (this.bridge) return;
      this.ensure().catch((err: unknown) => {
        this.log(`Bridge recovery failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.watchIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.inFlight?.catch(() => undefined);
    const bridge = this.bridge;
    this.bridge = null;
    await bridge?.stop();
  }

  private async isAlive(): Promise<boolean> {
    try {
      await this.client.ping();
      return true;
    } catch (err) {
      // Any HTTP answer means the port is served, even a 401 or an older bridge without /ping.
      return !(err instanceof BridgeConnectionError);
    }
  }

  private async connectOrStart(): Promise<void> {
    if (await this.isAlive()) return;

    const url = new URL(this.client.baseUrl);
    const bridge = new FigspecBridgeServer({
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: Number(url.port || 80),
      dataDir: this.dataDir,
      authToken: this.client.authToken,
    });
    try {
      await bridge.start();
    } catch (err) {
      await bridge.stop();
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
      await this.waitForOtherSession();
      return;
    }
    this.bridge = bridge;
    this.log(`Started embedded Local Bridge at ${bridge.baseUrl} (data: ${bridge.storage.dataDir})`);
  }

  private async waitForOtherSession(): Promise<void> {
    const deadline = Date.now() + this.takeoverTimeoutMs;
    while (Date.now() < deadline) {
      if (await this.isAlive()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Port in use at ${this.client.baseUrl}, but no figspec bridge answers there.`);
  }
}
