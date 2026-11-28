import { logger, type LogDetails } from '@/logging/logger';

import { ESP32_CONFIG, type Esp32Config } from './config';
import {
  controlParams,
  ENDPOINTS,
  parseHealth,
  parseStatus,
  type ControlCommand,
  type ControlMode,
  type QueryParams,
  type StatusReport,
} from './esp32Protocol';
import { buildEndpoint, HttpTransport, type FetchLike } from './httpTransport';
import {
  DeviceError,
  type DeviceEvent,
  type DeviceInfo,
  type DeviceListener,
  type DeviceService,
  type DeviceStatus,
} from './types';

const SOURCE = 'device';

/** Shown when the unit does not report a name for itself. */
const FALLBACK_NAME = 'Cooler';
/** A "still polling" entry is logged once per this many successful polls. */
const POLL_SUMMARY_EVERY = 30;

export interface Esp32ServiceOptions extends Partial<Esp32Config> {
  /** Defaults to the platform `fetch`. */
  fetch?: FetchLike;
}

type ControlKind = keyof ControlCommand;

/** A control command that has been queued but not yet put on the wire. */
interface WaitingControl {
  kind: ControlKind;
  params: QueryParams;
  result: Promise<DeviceStatus>;
}

const notConnected = () => new DeviceError('NOT_CONNECTED', 'The cooler is not connected.');

const toDeviceError = (error: unknown) =>
  error instanceof DeviceError
    ? error
    : new DeviceError('UNREACHABLE', "Couldn't reach the cooler.", error instanceof Error ? error.message : String(error));

const errorDetails = (error: unknown): LogDetails => {
  const { code, detail, message } = toDeviceError(error);
  return { code, error: detail ?? message };
};

const hostOf = (baseUrl: string) => baseUrl.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');

const noop = () => {};

/**
 * The cooler's ESP32, reached over the Wi-Fi access point it creates.
 *
 * The firmware only answers HTTP GETs, so live data comes from polling `/api/status`.
 * Requests are sent strictly one at a time: the device therefore answers in the order the app
 * asked, and a slow status poll can never arrive after — and overwrite — a later command's
 * result. Every value this class hands out was parsed from a device response.
 */
export class Esp32DeviceService implements DeviceService {
  readonly label = 'ESP32 cooler (local HTTP)';

  private readonly config: Esp32Config;
  private readonly transport: HttpTransport;
  private readonly listeners = new Set<DeviceListener>();

  /**
   * Identifies the current connection. Every connect, disconnect and connection loss bumps it;
   * anything started under an older value is dropped when it finishes.
   */
  private session = 0;
  private connected = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  /** Requests queued or in flight. */
  private pending = 0;
  private tail: Promise<void> = Promise.resolve();
  /** The newest queued request, if it is a control command that has not been sent yet. */
  private waitingControl: WaitingControl | null = null;

  private pollFailures = 0;
  private pollCount = 0;
  private lastSuccessAt: number | null = null;
  private sensorOk: boolean | null = null;
  private mode: ControlMode | null = null;
  private lastWarnings = '';

  constructor(options: Esp32ServiceOptions = {}) {
    const { fetch: fetchImpl, ...overrides } = options;
    this.config = { ...ESP32_CONFIG, ...overrides };
    this.transport = new HttpTransport({
      baseUrl: this.config.baseUrl,
      timeoutMs: this.config.requestTimeoutMs,
      fetch: fetchImpl,
    });
    logger.info(SOURCE, 'ESP32 service ready', {
      target: this.config.baseUrl,
      pollIntervalMs: this.config.pollIntervalMs,
      requestTimeoutMs: this.config.requestTimeoutMs,
      maxPollFailures: this.config.maxPollFailures,
    });
  }

  // ── DeviceService ────────────────────────────────────────────────────────

  /**
   * Checks the API is there, reads a first status, then starts polling. This cannot join the
   * cooler's Wi-Fi network for the user — it only finds out whether the phone is already on it.
   */
  async connect(): Promise<DeviceInfo> {
    const session = this.invalidate();
    logger.info(SOURCE, 'Connection attempt', { target: this.config.baseUrl });

    try {
      const health = parseHealth(await this.enqueue(session, 'health', () => this.transport.getJson(ENDPOINTS.health)));
      logger.success(SOURCE, 'Health check passed', { firmware: health.firmware });

      const report = this.readStatus(
        await this.enqueue(session, 'status', () => this.transport.getJson(ENDPOINTS.status)),
        'status',
      );
      const info: DeviceInfo = {
        name: report.device ?? FALLBACK_NAME,
        address: report.ip ?? hostOf(this.config.baseUrl),
        firmware: health.firmware,
      };

      this.connected = true;
      this.pollFailures = 0;
      this.pollCount = 0;
      this.lastSuccessAt = Date.now();
      this.sensorOk = null;
      this.mode = null;
      this.lastWarnings = '';
      logger.success(SOURCE, 'Cooler connected', { ...info });
      this.observe(report);

      // Delivered after the caller has seen `connect()` resolve, so it can act on it.
      setTimeout(() => {
        if (session === this.session) this.emit({ type: 'status', status: report.status });
      }, 0);
      this.schedulePoll(session);
      return info;
    } catch (error) {
      if (session === this.session) logger.error(SOURCE, 'Connection attempt failed', errorDetails(error));
      throw toDeviceError(error);
    }
  }

  async disconnect(): Promise<void> {
    const wasConnected = this.connected;
    this.invalidate();
    logger.info(SOURCE, wasConnected ? 'Disconnected; polling stopped' : 'Connection attempt cancelled');
  }

  getStatus(): Promise<DeviceStatus> {
    if (!this.connected) return Promise.reject(notConnected());
    return this.enqueue(this.session, 'status', async () => {
      const report = this.readStatus(await this.transport.getJson(ENDPOINTS.status), 'status');
      this.linkAlive();
      this.observe(report);
      return report.status;
    });
  }

  setFanSpeed(percent: number): Promise<DeviceStatus> {
    return this.control('fan', { fan: percent });
  }

  setPump(enabled: boolean): Promise<DeviceStatus> {
    return this.control('pump', { pump: enabled });
  }

  setCooler(enabled: boolean): Promise<DeviceStatus> {
    return this.control('cooler', { cooler: enabled });
  }

  subscribe(listener: DeviceListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ── Requests ─────────────────────────────────────────────────────────────

  /** Ends the current session, if any, and returns the id of the next one. */
  private invalidate(): number {
    this.session += 1;
    this.connected = false;
    this.waitingControl = null;
    this.stopPolling();
    return this.session;
  }

  /**
   * Runs `run` after every request queued before it. The result is discarded — and the caller
   * told the cooler is not connected — if the session ended in the meantime.
   */
  private enqueue<T>(session: number, request: string, run: () => Promise<T>): Promise<T> {
    this.waitingControl = null;
    this.pending += 1;

    const result = this.tail.then(async () => {
      try {
        if (session !== this.session) throw notConnected();
        const value = await run();
        if (session !== this.session) {
          logger.debug(SOURCE, 'Stale response ignored', { request, reason: 'connection closed or restarted' });
          throw notConnected();
        }
        return value;
      } finally {
        this.pending -= 1;
      }
    });
    this.tail = result.then(noop, noop);
    return result;
  }

  /**
   * Sends one control. Any request to `/api/control` also puts the firmware in app mode, and
   * the firmware may change more than was asked (cooler off stops the fan and pump), so the
   * returned status is the truth, not the request.
   */
  private control(kind: ControlKind, command: ControlCommand): Promise<DeviceStatus> {
    if (!this.connected) {
      logger.warn(SOURCE, 'Control command not sent: not connected', { control: kind });
      return Promise.reject(notConnected());
    }

    let params: QueryParams;
    try {
      params = controlParams(command);
    } catch (error) {
      return Promise.reject(toDeviceError(error));
    }

    // Taps that pile up behind a request collapse into the newest value for that control.
    const waiting = this.waitingControl;
    if (waiting && waiting.kind === kind) {
      logger.debug(SOURCE, 'Queued control replaced by newer value', {
        was: buildEndpoint(ENDPOINTS.control, waiting.params),
        now: buildEndpoint(ENDPOINTS.control, params),
      });
      waiting.params = params;
      return waiting.result;
    }

    const job: WaitingControl = {
      kind,
      params,
      result: this.enqueue(this.session, kind, async () => {
        if (this.waitingControl === job) this.waitingControl = null;
        const sent = job.params;
        logger.command(SOURCE, 'Control command sent', { endpoint: buildEndpoint(ENDPOINTS.control, sent) });
        const report = this.readStatus(await this.transport.getJson(ENDPOINTS.control, { params: sent }), kind);
        this.linkAlive();
        this.observe(report);
        this.logConfirmation(sent, report.status);
        return report.status;
      }),
    };
    this.waitingControl = job;
    return job.result;
  }

  private readStatus(payload: unknown, request: string): StatusReport {
    try {
      return parseStatus(payload);
    } catch (error) {
      logger.error(SOURCE, 'Unexpected status payload', {
        request,
        ...errorDetails(error),
        payload: JSON.stringify(payload)?.slice(0, 200),
      });
      throw error;
    }
  }

  private logConfirmation(sent: QueryParams, status: DeviceStatus) {
    const reported: QueryParams = {
      fan: status.fanSpeed,
      pump: status.pumpEnabled ? 1 : 0,
      cooler: status.coolerEnabled ? 1 : 0,
    };
    const differs = Object.keys(sent).some((key) => sent[key] !== reported[key]);
    const details = { requested: buildEndpoint('', sent).slice(1), ...reported };
    if (differs) logger.warn(SOURCE, 'Device reported a different state than requested', details);
    else logger.success(SOURCE, 'Control confirmed by device', details);
  }

  // ── Polling ──────────────────────────────────────────────────────────────

  private schedulePoll(session: number) {
    this.stopPolling();
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.poll(session);
    }, this.config.pollIntervalMs);
  }

  private stopPolling() {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  /** One status request. The next is only scheduled once this one has finished. */
  private async poll(session: number) {
    if (session !== this.session) return;

    // A command is talking to the device and its response carries the status; wait a turn.
    if (this.pending === 0) {
      try {
        const report = await this.enqueue(session, 'poll', async () =>
          this.readStatus(await this.transport.getJson(ENDPOINTS.status, { quiet: true }), 'poll'),
        );
        this.linkAlive();
        this.pollCount += 1;
        if (this.pollCount % POLL_SUMMARY_EVERY === 0) {
          logger.debug(SOURCE, 'Polling healthy', { polls: this.pollCount, sensorOk: report.status.sensorOk });
        }
        this.observe(report);
        this.emit({ type: 'status', status: report.status });
      } catch (error) {
        if (session !== this.session) return;
        this.pollFailures += 1;
        logger.warn(SOURCE, 'Status poll failed', {
          attempt: this.pollFailures,
          limit: this.config.maxPollFailures,
          ...errorDetails(error),
        });
        if (this.pollFailures >= this.config.maxPollFailures) {
          this.loseConnection();
          return;
        }
      }
    }

    if (session === this.session) this.schedulePoll(session);
  }

  /** The device answered properly; any run of failed polls is over. */
  private linkAlive() {
    if (this.pollFailures > 0) {
      logger.success(SOURCE, 'Polling recovered', { afterFailedPolls: this.pollFailures });
    }
    this.pollFailures = 0;
    this.lastSuccessAt = Date.now();
  }

  private loseConnection() {
    const failedPolls = this.pollFailures;
    const silentForMs = this.lastSuccessAt === null ? null : Date.now() - this.lastSuccessAt;
    this.invalidate();
    logger.error(SOURCE, 'Connection lost; polling stopped', { failedPolls, silentForMs });
    this.emit({
      type: 'connection-lost',
      reason: `The cooler stopped responding. Check it has power and your phone is still on the "${this.config.networkName}" Wi-Fi network.`,
    });
  }

  /** Logs what changed about the device itself — never the routine case of nothing changing. */
  private observe(report: StatusReport) {
    const warnings = report.warnings.join('; ');
    if (warnings !== this.lastWarnings) {
      if (warnings) logger.warn(SOURCE, 'Status payload inconsistency', { warnings });
      this.lastWarnings = warnings;
    }

    const { sensorOk, temperature, humidity } = report.status;
    if (sensorOk !== this.sensorOk) {
      if (sensorOk) logger.info(SOURCE, 'Sensor readings valid', { temperature, humidity });
      else logger.warn(SOURCE, 'Sensor reading unavailable', { temperature, humidity });
      this.sensorOk = sensorOk;
    }

    if (report.mode !== this.mode) {
      if (report.mode) logger.info(SOURCE, 'Device control mode', { mode: report.mode });
      this.mode = report.mode;
    }
  }

  private emit(event: DeviceEvent) {
    [...this.listeners].forEach((listener) => listener(event));
  }
}
