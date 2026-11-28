import { create } from 'zustand';

import {
  DeviceError,
  deviceNetworkName,
  deviceService,
  waterLevelSource,
  type ConnectionState,
  type DeviceInfo,
  type DeviceStatus,
} from '@/device';
import { clamp } from '@/lib/format';
import { logger, type LogDetails } from '@/logging/logger';

import { showToast } from './toastStore';

const SOURCE = 'store';

/** Roughly five minutes of snapshots at the device's update rate. */
const HISTORY_LIMIT = 150;
/** Telemetry is logged when it moves, and at least this often when it does not. */
const TELEMETRY_LOG_INTERVAL_MS = 30_000;
/** With no fresh status for this long, what is on screen is no longer treated as live. */
const STALE_AFTER_MS = 7000;

/**
 * One status snapshot from the device. A reading is `null` when the sensor had no valid value
 * at that moment; charts and summaries skip those rather than plotting a made-up number.
 */
export interface TelemetrySample {
  timestamp: number;
  temperature: number | null;
  humidity: number | null;
}

type Control = 'fan' | 'pump' | 'cooler';

interface ControlValues {
  fanSpeed: number;
  pumpEnabled: boolean;
  coolerEnabled: boolean;
}

interface DeviceState extends ControlValues {
  connection: ConnectionState;
  deviceInfo: DeviceInfo | null;
  /** A calm, user-facing explanation of the last connection problem. */
  connectionError: string | null;

  /** Sensor readings are `null` whenever there is no valid, live value to show. */
  temperature: number | null;
  humidity: number | null;
  /** Whether the device's own sensor is reading properly; `null` while there is no live data. */
  sensorOk: boolean | null;
  /** Tank level from `waterLevelSource` — an in-app estimate, not device telemetry. */
  waterLevel: number | null;

  /** When the device last answered with a status. */
  lastUpdated: number | null;
  connectedAt: number | null;
  /** Status snapshots this session that carried a valid temperature or humidity reading. */
  readingCount: number;
  /** Every status snapshot this session, newest last, capped at `HISTORY_LIMIT`. */
  history: TelemetrySample[];

  initialize: () => void;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  refreshStatus: () => Promise<void>;
  /** Reflect a fan value in the UI while the user is still dragging; nothing is sent. */
  previewFanSpeed: (percent: number) => void;
  setFanSpeed: (percent: number) => Promise<void>;
  setPump: (enabled: boolean) => Promise<void>;
  setCooler: (enabled: boolean) => Promise<void>;
}

// ── Bookkeeping that the UI never needs to render ────────────────────────────

let initialized = false;
let connectAttempt = 0;
/** Latest command issued per control; older responses are ignored. */
const tickets: Record<Control, number> = { fan: 0, pump: 0, cooler: 0 };
/** Commands awaiting a response. While non-zero, pushed telemetry must not overwrite the control. */
const inFlight: Record<Control, number> = { fan: 0, pump: 0, cooler: 0 };
let scrubbingFan = false;
/** Last control values the device itself confirmed — what a failed command rolls back to. */
let confirmed: ControlValues = { fanSpeed: 0, pumpEnabled: false, coolerEnabled: false };
let lastLogged: { temperature: number | null; humidity: number | null; waterLevel: number | null; at: number } | null =
  null;

const CLEARED_READINGS = { temperature: null, humidity: null, sensorOk: null, waterLevel: null } as const;

const isReading = (value: number | null): value is number => value !== null && Number.isFinite(value);

/** Control state must be present and sane. Sensor readings may legitimately be missing. */
function isValidStatus(status: DeviceStatus): boolean {
  return (
    Number.isFinite(status.fanSpeed) &&
    typeof status.pumpEnabled === 'boolean' &&
    typeof status.coolerEnabled === 'boolean'
  );
}

/** Whether a logged value has moved far enough, or changed between a reading and no reading. */
const moved = (now: number | null, before: number | null, step: number) =>
  now === null || before === null ? now !== before : Math.abs(now - before) >= step;

/** The values in `values` whose control the user is not in the middle of changing. */
function settled(values: ControlValues): Partial<ControlValues> {
  const controls: Partial<ControlValues> = {};
  if (!scrubbingFan && inFlight.fan === 0) controls.fanSpeed = values.fanSpeed;
  if (inFlight.pump === 0) controls.pumpEnabled = values.pumpEnabled;
  if (inFlight.cooler === 0) controls.coolerEnabled = values.coolerEnabled;
  return controls;
}

function describeConnectionFailure(error: unknown): string {
  const stayOnNetwork = `Join the "${deviceNetworkName}" Wi-Fi network on your phone and stay on it, even if your phone warns it has no internet.`;
  const code = error instanceof DeviceError ? error.code : 'UNREACHABLE';
  switch (code) {
    case 'TIMEOUT':
      return `The cooler didn't respond. Check that it's powered on. ${stayOnNetwork}`;
    case 'HTTP_ERROR':
    case 'REJECTED':
    case 'MALFORMED_RESPONSE':
      return `Something answered, but not the way the cooler should. Make sure your phone is on the "${deviceNetworkName}" Wi-Fi network and try again.`;
    default:
      return `Couldn't reach the cooler. ${stayOnNetwork}`;
  }
}

const errorDetails = (error: unknown): LogDetails =>
  error instanceof DeviceError
    ? { code: error.code, error: error.message, detail: error.detail }
    : { error: error instanceof Error ? error.message : String(error) };

export const useDeviceStore = create<DeviceState>((set, get) => {
  function logTelemetry(status: DeviceStatus, waterLevel: number | null, now: number) {
    const sensorMoved =
      !lastLogged ||
      moved(status.temperature, lastLogged.temperature, 0.2) ||
      moved(status.humidity, lastLogged.humidity, 1) ||
      now - lastLogged.at >= TELEMETRY_LOG_INTERVAL_MS;
    const waterMoved = !lastLogged || moved(waterLevel, lastLogged.waterLevel, 1);

    if (sensorMoved) {
      logger.data(SOURCE, 'Sensor update', {
        temperature: status.temperature,
        humidity: status.humidity,
        sensorOk: status.sensorOk,
      });
    }
    if (waterMoved) {
      logger.data(SOURCE, 'Water level update', {
        waterLevel,
        source: waterLevelSource.measured ? 'sensor' : 'estimated in app',
      });
    }
    if (sensorMoved || waterMoved) {
      lastLogged = {
        temperature: sensorMoved || !lastLogged ? status.temperature : lastLogged.temperature,
        humidity: sensorMoved || !lastLogged ? status.humidity : lastLogged.humidity,
        waterLevel: waterMoved || !lastLogged ? waterLevel : lastLogged.waterLevel,
        at: sensorMoved || !lastLogged ? now : lastLogged.at,
      };
    }
  }

  /** Merge a status snapshot from the device into app state. The device's word is final. */
  function applyStatus(status: DeviceStatus) {
    if (!isValidStatus(status)) {
      logger.warn(SOURCE, 'Unexpected status payload ignored', { payload: JSON.stringify(status) });
      return;
    }

    const now = Date.now();
    const state = get();

    const reported: ControlValues = {
      fanSpeed: clamp(Math.round(status.fanSpeed), 0, 100),
      pumpEnabled: status.pumpEnabled,
      coolerEnabled: status.coolerEnabled,
    };
    if (
      reported.fanSpeed !== confirmed.fanSpeed ||
      reported.pumpEnabled !== confirmed.pumpEnabled ||
      reported.coolerEnabled !== confirmed.coolerEnabled
    ) {
      logger.info(SOURCE, 'Device state changed', {
        cooler: reported.coolerEnabled ? 'on' : 'off',
        pump: reported.pumpEnabled ? 'on' : 'off',
        fanSpeed: reported.fanSpeed,
      });
    }
    confirmed = reported;

    // Explicit null checks: 0 °C and 0 % are readings, not gaps.
    const temperature = isReading(status.temperature) ? status.temperature : null;
    const humidity = isReading(status.humidity) ? status.humidity : null;
    const hasReading = temperature !== null || humidity !== null;

    waterLevelSource.observe(status, now);
    const level = waterLevelSource.read();
    const waterLevel = level === null ? null : clamp(level, 0, 100);

    set({
      // A control the user is in the middle of changing keeps the value they chose.
      ...settled(reported),
      temperature,
      humidity,
      sensorOk: temperature !== null && humidity !== null,
      waterLevel,
      lastUpdated: now,
      readingCount: state.readingCount + (hasReading ? 1 : 0),
      history: [...state.history, { timestamp: now, temperature, humidity }].slice(-HISTORY_LIMIT),
    });

    logTelemetry({ ...status, temperature, humidity }, waterLevel, now);
  }

  /** Optimistically apply a control change, send it, and roll back if the device refuses. */
  async function runCommand(options: {
    control: Control;
    name: string;
    details: LogDetails;
    optimistic: Partial<ControlValues>;
    send: () => Promise<DeviceStatus>;
    /** Whether the device's confirmed state is what this command asked for. */
    applied: () => boolean;
  }) {
    const { control, name, details, optimistic, send, applied } = options;

    if (get().connection !== 'connected') {
      logger.warn(SOURCE, `${name} command not sent: device offline`, details);
      showToast('Cooler is offline', 'warning');
      set(settled(confirmed));
      return;
    }

    const ticket = ++tickets[control];
    inFlight[control] += 1;
    set(optimistic);
    logger.command(SOURCE, `${name} command sent`, details);

    try {
      const status = await send();
      inFlight[control] -= 1;
      if (ticket !== tickets[control]) {
        logger.debug(SOURCE, `${name} response ignored: a newer ${name.toLowerCase()} command is pending`, details);
        return;
      }
      applyStatus(status);
      if (applied()) {
        logger.success(SOURCE, `${name} command accepted`, details);
      } else {
        // The firmware has the last word, e.g. it keeps the pump off while the cooler is off.
        logger.warn(SOURCE, `${name} command not applied by device`, details);
        showToast(`The cooler didn't apply the ${name.toLowerCase()} change.`, 'warning');
      }
    } catch (error) {
      inFlight[control] -= 1;
      logger.error(SOURCE, `${name} command failed`, { ...details, ...errorDetails(error) });
      if (ticket !== tickets[control]) return;
      // Only this control goes back; one still waiting on its own command is left alone.
      set(settled(confirmed));
      const offline = error instanceof DeviceError && error.code === 'NOT_CONNECTED';
      showToast(offline ? 'Cooler is offline' : `Couldn't update the ${name.toLowerCase()}. Try again.`, 'warning');
    }
  }

  return {
    connection: 'disconnected',
    deviceInfo: null,
    connectionError: null,
    ...CLEARED_READINGS,
    fanSpeed: 0,
    pumpEnabled: false,
    coolerEnabled: false,
    lastUpdated: null,
    connectedAt: null,
    readingCount: 0,
    history: [],

    initialize: () => {
      if (initialized) return;
      initialized = true;
      logger.info(SOURCE, 'Device service initialized', { service: deviceService.label });

      deviceService.subscribe((event) => {
        if (event.type === 'status') {
          if (get().connection === 'connected') applyStatus(event.status);
          return;
        }
        // The service reports a loss once; a connection the app already left is not news.
        if (get().connection !== 'connected') return;
        connectAttempt += 1;
        logger.error(SOURCE, 'Connection lost', { reason: event.reason });
        set({ connection: 'error', connectionError: event.reason, connectedAt: null, ...CLEARED_READINGS });
      });

      void get().connect();
    },

    connect: async () => {
      const { connection } = get();
      if (connection === 'connecting' || connection === 'connected') return;

      const attempt = ++connectAttempt;
      set({ connection: 'connecting', connectionError: null });
      logger.info(SOURCE, 'Attempting connection');

      try {
        const info = await deviceService.connect();
        if (attempt !== connectAttempt) return;

        lastLogged = null;
        set({
          connection: 'connected',
          deviceInfo: info,
          connectedAt: Date.now(),
          lastUpdated: null,
          readingCount: 0,
          history: [],
        });
        logger.success(SOURCE, `Connected to ${info.name}`, { address: info.address, firmware: info.firmware });
        // The service follows up with the first status event, then one per poll.
      } catch (error) {
        if (attempt !== connectAttempt) return;
        logger.error(SOURCE, 'Connection failed', errorDetails(error));
        set({
          connection: 'error',
          connectionError: describeConnectionFailure(error),
          connectedAt: null,
          ...CLEARED_READINGS,
        });
      }
    },

    disconnect: async () => {
      connectAttempt += 1;
      try {
        await deviceService.disconnect();
      } catch (error) {
        logger.error(SOURCE, 'Disconnect failed', errorDetails(error));
      }
      set({ connection: 'disconnected', connectionError: null, connectedAt: null, ...CLEARED_READINGS });
      logger.info(SOURCE, 'Disconnected');
    },

    refreshStatus: async () => {
      if (get().connection !== 'connected') return;
      try {
        const status = await deviceService.getStatus();
        logger.info(SOURCE, 'Status received');
        if (get().connection === 'connected') applyStatus(status);
      } catch (error) {
        logger.error(SOURCE, 'Status request failed', errorDetails(error));
      }
    },

    previewFanSpeed: (percent) => {
      scrubbingFan = true;
      set({ fanSpeed: clamp(Math.round(percent), 0, 100) });
    },

    setFanSpeed: async (percent) => {
      const fanSpeed = clamp(Math.round(percent), 0, 100);
      scrubbingFan = false;
      await runCommand({
        control: 'fan',
        name: 'Fan',
        details: { fanSpeed },
        optimistic: { fanSpeed },
        send: () => deviceService.setFanSpeed(fanSpeed),
        applied: () => confirmed.fanSpeed === fanSpeed,
      });
    },

    setPump: (pumpEnabled) =>
      runCommand({
        control: 'pump',
        name: 'Pump',
        details: { pump: pumpEnabled ? 'on' : 'off' },
        optimistic: { pumpEnabled },
        send: () => deviceService.setPump(pumpEnabled),
        applied: () => confirmed.pumpEnabled === pumpEnabled,
      }),

    setCooler: (coolerEnabled) =>
      runCommand({
        control: 'cooler',
        name: 'Cooler',
        details: { cooler: coolerEnabled ? 'on' : 'off' },
        optimistic: { coolerEnabled },
        send: () => deviceService.setCooler(coolerEnabled),
        applied: () => confirmed.coolerEnabled === coolerEnabled,
      }),
  };
});

export const selectIsConnected = (state: DeviceState) => state.connection === 'connected';

/**
 * Connected, but the device has gone quiet: the values on screen are the last ones it sent,
 * not live ones. Clears itself on the next status, or becomes a lost connection.
 */
export const isStale = (connection: ConnectionState, lastUpdated: number | null, now: number) =>
  connection === 'connected' && lastUpdated !== null && now - lastUpdated > STALE_AFTER_MS;
