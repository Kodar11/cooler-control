/**
 * The contract between the app and the cooler hardware.
 *
 * Everything above this file (store, screens, components) depends only on these types.
 * Everything that knows how to talk to a device lives behind `DeviceService`.
 */

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error';

/** A full snapshot of the cooler, as the device reports it. */
export interface DeviceStatus {
  /** °C from the device's sensor, or `null` when it has no valid reading. */
  temperature: number | null;
  /** % relative humidity from the device's sensor, or `null` when it has no valid reading. */
  humidity: number | null;
  /** `true` only when both sensor readings above are usable. Says nothing about the connection. */
  sensorOk: boolean;
  /**
   * Uncalibrated tank-sensor reading, or `null` when the device has no level sensor.
   * This is not a percentage; the tank level shown in the app comes from `waterLevel.ts`.
   */
  waterLevelRaw: number | null;
  /** 0–100 %. */
  fanSpeed: number;
  pumpEnabled: boolean;
  coolerEnabled: boolean;
}

export interface DeviceInfo {
  /** Name the unit reports for itself, e.g. "ESP32-Mini-Cooler". */
  name: string;
  address: string;
  firmware: string | null;
}

export type DeviceErrorCode =
  /** The device did not answer in time. */
  | 'TIMEOUT'
  /** The request never reached a device, e.g. the phone is on another network. */
  | 'UNREACHABLE'
  /** A request was made without a live connection. */
  | 'NOT_CONNECTED'
  /** The device answered with a non-success HTTP status. */
  | 'HTTP_ERROR'
  /** The device answered and refused, or reported that it is not ready. */
  | 'REJECTED'
  /** The device answered with something that is not the documented response. */
  | 'MALFORMED_RESPONSE';

export class DeviceError extends Error {
  readonly code: DeviceErrorCode;
  /** Technical context for the developer logs. Never shown to the user. */
  readonly detail: string | undefined;

  /** `message` is short and safe to show on screen. */
  constructor(code: DeviceErrorCode, message: string, detail?: string) {
    super(message);
    this.name = 'DeviceError';
    this.code = code;
    this.detail = detail;
  }
}

export type DeviceEvent =
  /** The device pushed (or a poll returned) a fresh status snapshot. */
  | { type: 'status'; status: DeviceStatus }
  /** The link dropped without the app asking for it. */
  | { type: 'connection-lost'; reason: string };

export type DeviceListener = (event: DeviceEvent) => void;

export interface DeviceService {
  /** Human-readable name of the implementation, shown in diagnostics. */
  readonly label: string;

  /** Resolves once the device is reachable. Rejects with a `DeviceError`. */
  connect(): Promise<DeviceInfo>;
  disconnect(): Promise<void>;

  getStatus(): Promise<DeviceStatus>;

  /** Commands resolve with the status the device reports after applying them. */
  setFanSpeed(percent: number): Promise<DeviceStatus>;
  setPump(enabled: boolean): Promise<DeviceStatus>;
  setCooler(enabled: boolean): Promise<DeviceStatus>;

  /** Live updates while connected. Returns an unsubscribe function. */
  subscribe(listener: DeviceListener): () => void;
}

/** Fault injection offered by simulated devices, used to exercise offline and error states. */
export interface DeviceSimulation {
  dropConnection(): void;
  failNextConnection(): void;
  failNextCommand(): void;
}
