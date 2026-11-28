/**
 * Where the tank level shown in the app comes from.
 *
 * The cooler does not measure its water level: the firmware reports `waterLevelRaw: null`, and
 * even a raw value would not be a percentage. Until the hardware has a calibrated sensor, the
 * level is an estimate modelled inside the app from how long the pump has been running. It is
 * kept apart from the device service on purpose — it is never read from the device, and it has
 * no say in whether the connection or any real reading is considered valid.
 *
 * To use a real sensor later, implement `WaterLevelSource` by converting
 * `DeviceStatus.waterLevelRaw` with the sensor's calibration, set `measured` to `true`, and
 * export that as `waterLevelSource`. Nothing else changes.
 */
import type { DeviceStatus } from './types';

export interface WaterLevelSource {
  /** `true` when the level is measured by hardware, `false` when it is an estimate. */
  readonly measured: boolean;
  /** Take note of a status snapshot the device just reported. */
  observe(status: DeviceStatus, now: number): void;
  /** % of tank capacity, 0–100, or `null` when the level is not known. */
  read(): number | null;
}

/** Percentage points drawn per second while water is circulating: a base rate, plus more with airflow. */
const BASE_DRAW_PER_S = 0.002;
const AIRFLOW_DRAW_PER_S = 0.006;
/** Time between snapshots beyond this is not counted, e.g. after a reconnect. */
const MAX_STEP_MS = 10_000;

export class ModelledWaterTank implements WaterLevelSource {
  readonly measured = false;

  private level: number;
  private lastSeenAt: number | null = null;

  constructor(initialLevel = 72) {
    this.level = initialLevel;
  }

  observe(status: DeviceStatus, now: number) {
    const elapsedMs = this.lastSeenAt === null ? 0 : Math.min(Math.max(now - this.lastSeenAt, 0), MAX_STEP_MS);
    this.lastSeenAt = now;
    if (!status.coolerEnabled || !status.pumpEnabled) return;
    this.consume((BASE_DRAW_PER_S + AIRFLOW_DRAW_PER_S * (status.fanSpeed / 100)) * (elapsedMs / 1000));
  }

  read(): number {
    return Math.round(this.level * 10) / 10;
  }

  /** Draw the tank down by `amount` percentage points. */
  consume(amount: number) {
    this.level = Math.max(0, this.level - amount);
  }
}

export const waterLevelSource: WaterLevelSource = new ModelledWaterTank();
