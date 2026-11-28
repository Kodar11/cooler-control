/**
 * The cooler firmware's HTTP API, as data: paths, query parameters, and how its JSON becomes
 * the app's own types. Nothing here touches the network, so all of it can be unit-tested.
 *
 * Several status fields are sent under two names. The first name in each pair below is
 * canonical and always wins when it is present; the alias is used only when the canonical
 * field is missing. If both are present and disagree, the canonical value is still used and a
 * warning is returned for the logs.
 */
import { clamp } from '@/lib/format';

import { DeviceError, type DeviceStatus } from './types';

export const ENDPOINTS = {
  health: '/api/health',
  status: '/api/status',
  control: '/api/control',
} as const;

export type QueryParams = Record<string, string | number>;

/** `app`: the phone drives the cooler. `manual`: the unit's own potentiometers do. */
export type ControlMode = 'app' | 'manual';

export interface ControlCommand {
  /** 0–100 %. */
  fan?: number;
  pump?: boolean;
  cooler?: boolean;
}

/** Sensor values outside these are a failed read, not weather. */
const TEMPERATURE_RANGE = { min: -40, max: 125 };
const HUMIDITY_RANGE = { min: 0, max: 100 };

const MALFORMED_MESSAGE = 'The cooler sent a response this app does not understand.';

const malformed = (detail: string) => new DeviceError('MALFORMED_RESPONSE', MALFORMED_MESSAGE, detail);

const flag = (on: boolean) => (on ? 1 : 0);

export const toFanPercent = (percent: number) => clamp(Math.round(percent), 0, 100);

/** Query parameters for `GET /api/control`. Throws if the command would change nothing. */
export function controlParams(command: ControlCommand): QueryParams {
  const params: QueryParams = {};
  if (command.fan !== undefined) {
    if (!Number.isFinite(command.fan)) throw new DeviceError('REJECTED', 'That fan speed is not valid.');
    params.fan = toFanPercent(command.fan);
  }
  if (command.pump !== undefined) params.pump = flag(command.pump);
  if (command.cooler !== undefined) params.cooler = flag(command.cooler);
  if (Object.keys(params).length === 0) throw new DeviceError('REJECTED', 'There is nothing to change.');
  return params;
}

// ── Responses ────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

const isObject = (payload: unknown): payload is Json =>
  typeof payload === 'object' && payload !== null && !Array.isArray(payload);

const agree = (a: unknown, b: unknown) =>
  typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 0.05 : a === b;

/** The canonical field if the device sent it, otherwise its alias. */
function pick(payload: Json, canonical: string, alias: string, warnings: string[]): unknown {
  const preferred = payload[canonical];
  const fallback = payload[alias];
  if (preferred === undefined) return fallback;
  if (fallback !== undefined && !agree(preferred, fallback)) {
    warnings.push(`${canonical}=${String(preferred)} and ${alias}=${String(fallback)} disagree; using ${canonical}`);
  }
  return preferred;
}

/** A sensor value, or `null` for anything that is not a believable number. Zero is a reading. */
function reading(value: unknown, range: { min: number; max: number }, name: string, warnings: string[]): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value >= range.min && value <= range.max) return value;
  warnings.push(`${name}=${String(value).slice(0, 24)} is not a usable reading`);
  return null;
}

function requiredBoolean(value: unknown, name: string): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 1) return true;
  if (value === 0) return false;
  throw malformed(`${name} is missing or not a boolean`);
}

const optionalString = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

export interface HealthReport {
  firmware: string | null;
}

/** Validates `GET /api/health`. This proves the API is there — not that any sensor works. */
export function parseHealth(payload: unknown): HealthReport {
  if (!isObject(payload)) throw malformed('health response is not a JSON object');
  if (typeof payload.ok !== 'boolean') throw malformed('health response has no boolean "ok"');
  if (!payload.ok) throw new DeviceError('REJECTED', 'The cooler reported that it is not ready.', 'health ok=false');
  return { firmware: optionalString(payload.firmware) };
}

export interface StatusReport {
  status: DeviceStatus;
  /** What the unit calls itself, when it says. */
  device: string | null;
  ip: string | null;
  mode: ControlMode | null;
  /** Oddities worth logging that did not stop the response being used. */
  warnings: string[];
}

/**
 * Validates and normalises `GET /api/status` (also the response to every control command).
 *
 * Control state is required: without it the response is rejected. Sensor readings are not —
 * a failed sensor read still leaves a usable status with `null` readings.
 */
export function parseStatus(payload: unknown): StatusReport {
  if (!isObject(payload)) throw malformed('status response is not a JSON object');
  const warnings: string[] = [];

  const fan = pick(payload, 'fanPercent', 'fan', warnings);
  if (typeof fan !== 'number' || !Number.isFinite(fan)) throw malformed('fanPercent is missing or not a number');
  const fanSpeed = toFanPercent(fan);
  if (fanSpeed !== Math.round(fan)) warnings.push(`fanPercent=${fan} is outside 0–100; using ${fanSpeed}`);

  const pumpEnabled = requiredBoolean(pick(payload, 'pumpOn', 'pump', warnings), 'pumpOn');
  const coolerEnabled = requiredBoolean(payload.coolerOn, 'coolerOn');

  // When the firmware says the read failed, any numbers it still sends are not readings.
  const sensorFailed = payload.sensorOk === false;
  const temperatureValue = pick(payload, 'temperatureC', 'temperature', warnings);
  const humidityValue = pick(payload, 'humidityPct', 'humidity', warnings);
  const temperature = sensorFailed ? null : reading(temperatureValue, TEMPERATURE_RANGE, 'temperatureC', warnings);
  const humidity = sensorFailed ? null : reading(humidityValue, HUMIDITY_RANGE, 'humidityPct', warnings);

  const raw = payload.waterLevelRaw;

  return {
    status: {
      temperature,
      humidity,
      sensorOk: temperature !== null && humidity !== null,
      waterLevelRaw: typeof raw === 'number' && Number.isFinite(raw) ? raw : null,
      fanSpeed,
      pumpEnabled,
      coolerEnabled,
    },
    device: optionalString(payload.device),
    ip: optionalString(payload.ip),
    mode: payload.mode === 'app' || payload.mode === 'manual' ? payload.mode : null,
    warnings,
  };
}
