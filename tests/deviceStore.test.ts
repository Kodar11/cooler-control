/**
 * The store wired to the app's real, default device service — the same objects the screens
 * use — with only `fetch` replaced. These run in order and share one connection.
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';

import { deviceService, deviceSimulation } from '@/device';
import { Esp32DeviceService } from '@/device/Esp32DeviceService';
import { MockDeviceService } from '@/device/MockDeviceService';
import { describeConnection } from '@/lib/describe';
import { buildDiagnosticReport, logger, useLogStore } from '@/logging/logger';
import { isStale, useDeviceStore } from '@/store/deviceStore';
import { useToastStore } from '@/store/toastStore';

import { FakeCooler, sleep, until } from './fakeCooler';

const cooler = new FakeCooler();
Object.defineProperty(globalThis, 'fetch', { value: cooler.fetch, writable: true, configurable: true });

const state = () => useDeviceStore.getState();
const toast = () => useToastStore.getState().toast;
const controls = () => cooler.requests.filter((request) => request.startsWith('/api/control'));
const logged = (source: string, message: string) =>
  useLogStore.getState().entries.filter((entry) => entry.source === source && entry.message === message);

after(() => state().disconnect());

test('store: the running app is wired to the real ESP32 service, not the mock', () => {
  assert.ok(deviceService instanceof Esp32DeviceService);
  assert.equal(deviceService instanceof MockDeviceService, false);
  assert.equal(deviceService.label, 'ESP32 cooler (local HTTP)');
  assert.equal(deviceSimulation, null);
});

test('store: starts with no device and no readings', () => {
  const { connection, deviceInfo, temperature, humidity, waterLevel, sensorOk, lastUpdated, history } = state();
  assert.deepEqual(
    { connection, deviceInfo, temperature, humidity, waterLevel, sensorOk, lastUpdated, history },
    {
      connection: 'disconnected',
      deviceInfo: null,
      temperature: null,
      humidity: null,
      waterLevel: null,
      sensorOk: null,
      lastUpdated: null,
      history: [],
    },
  );
});

test('store: a failed start-up shows an error that names the Wi-Fi network', async () => {
  cooler.fault = 'offline';
  state().initialize();
  assert.equal(state().connection, 'connecting');
  await until(() => state().connection === 'error');

  assert.match(state().connectionError ?? '', /Cooler-Control/);
  assert.match(state().connectionError ?? '', /no internet/);
  assert.equal(state().temperature, null);
  assert.equal(state().deviceInfo, null);
  cooler.fault = 'none';
});

test('store: connecting shows the device name, address, firmware and live readings', async () => {
  cooler.waterLevelRaw = 1830;
  await state().connect();
  assert.equal(state().connection, 'connected');
  assert.deepEqual(state().deviceInfo, {
    name: 'ESP32-Mini-Cooler',
    address: '192.168.4.1',
    firmware: 'cooler-bridge-1.0',
  });
  assert.deepEqual(cooler.requests.slice(-2), ['/api/health', '/api/status']);

  await until(() => state().lastUpdated !== null);
  const { temperature, humidity, sensorOk, fanSpeed, pumpEnabled, coolerEnabled, readingCount } = state();
  assert.deepEqual(
    { temperature, humidity, sensorOk, fanSpeed, pumpEnabled, coolerEnabled, readingCount },
    { temperature: 28.5, humidity: 62, sensorOk: true, fanSpeed: 70, pumpEnabled: true, coolerEnabled: true, readingCount: 1 },
  );
  assert.equal(state().history.length, 1);
});

test('store: the water level is the in-app estimate, whatever the device sends as waterLevelRaw', () => {
  assert.equal(state().waterLevel, 72);
  assert.equal(logged('store', 'Water level update')[0]?.details?.source, 'estimated in app');
});

test('store: null sensor readings clear the values, keep the connection, and recover', async () => {
  const before = state().readingCount;
  cooler.temperature = null;
  cooler.humidity = null;
  cooler.sensorOk = false;
  await state().refreshStatus();

  assert.equal(state().connection, 'connected');
  assert.equal(state().temperature, null);
  assert.equal(state().humidity, null);
  assert.equal(state().sensorOk, false);
  assert.equal(state().fanSpeed, 70);
  assert.equal(state().pumpEnabled, true);
  assert.equal(state().readingCount, before, 'a snapshot without readings is not counted as a reading');
  assert.deepEqual(
    state().history.slice(-1).map(({ temperature, humidity }) => ({ temperature, humidity })),
    [{ temperature: null, humidity: null }],
  );
  assert.equal(typeof state().waterLevel, 'number', 'sensor health does not affect the tank estimate');

  cooler.temperature = 0;
  cooler.humidity = 48;
  cooler.sensorOk = true;
  await state().refreshStatus();
  assert.equal(state().temperature, 0, 'zero degrees is a reading');
  assert.equal(state().humidity, 48);
  assert.equal(state().sensorOk, true);
  assert.equal(state().readingCount, before + 1);
  cooler.temperature = 28.5;
});

test('store: turning the cooler off adopts the fan and pump state the firmware forces', async () => {
  await state().setCooler(false);
  assert.equal(controls().at(-1), '/api/control?cooler=0');
  const { coolerEnabled, fanSpeed, pumpEnabled } = state();
  assert.deepEqual({ coolerEnabled, fanSpeed, pumpEnabled }, { coolerEnabled: false, fanSpeed: 0, pumpEnabled: false });
});

test('store: fan and pump commands send the right requests and show the confirmed state', async () => {
  await state().setCooler(true);
  await state().setFanSpeed(150);
  assert.equal(controls().at(-1), '/api/control?fan=100');
  assert.equal(state().fanSpeed, 100);

  await state().setPump(true);
  assert.equal(controls().at(-1), '/api/control?pump=1');
  assert.equal(state().pumpEnabled, true);
  assert.equal(state().coolerEnabled, true);
});

test('store: a failed command restores the confirmed state and warns instead of succeeding', async () => {
  cooler.fault = 'http-500';
  const command = state().setFanSpeed(20);
  assert.equal(state().fanSpeed, 20, 'shown optimistically while the request is out');
  await command;
  cooler.fault = 'none';

  assert.equal(state().fanSpeed, 100);
  assert.equal(toast()?.tone, 'warning');
  assert.match(toast()?.message ?? '', /Couldn't update the fan/);
  assert.equal(logged('store', 'Fan command failed').length, 1);
  assert.equal(state().connection, 'connected');
});

test('store: an older fan response cannot overwrite a newer choice', async () => {
  cooler.delays.set('/api/control?fan=30', 60);
  const older = state().setFanSpeed(30);
  await until(() => controls().at(-1) === '/api/control?fan=30');
  const newer = state().setFanSpeed(80);
  assert.equal(state().fanSpeed, 80);

  await older;
  assert.equal(state().fanSpeed, 80, 'the response to the older command is not applied');
  await newer;
  assert.equal(state().fanSpeed, 80);
  assert.equal(cooler.fan, 80);
  cooler.delays.clear();
});

test('store: a failed command does not roll back another control', async () => {
  // An older pump command fails while a newer fan command is still on its way.
  cooler.delays.set('/api/control?pump=0', 40);
  cooler.failing.add('/api/control?pump=0');
  const pump = state().setPump(false);
  const fan = state().setFanSpeed(55);
  await pump;
  assert.equal(state().pumpEnabled, true, 'the pump goes back to its confirmed state');
  assert.equal(state().fanSpeed, 55, 'the pending fan choice is untouched');
  await fan;
  assert.equal(state().fanSpeed, 55);
  assert.equal(state().pumpEnabled, true);

  // A newer pump command fails after an older fan command succeeded.
  const earlierFan = state().setFanSpeed(35);
  const laterPump = state().setPump(false);
  await Promise.all([earlierFan, laterPump]);
  assert.equal(state().fanSpeed, 35);
  assert.equal(state().pumpEnabled, true);
  cooler.failing.clear();
  cooler.delays.clear();
});

test('store: when the firmware keeps the pump off, the UI shows off and says so', async () => {
  await state().setPump(false);
  assert.equal(state().pumpEnabled, false);
  cooler.pumpLocked = true;
  await state().setPump(true);
  cooler.pumpLocked = false;

  assert.equal(state().pumpEnabled, false);
  assert.equal(toast()?.tone, 'warning');
  assert.match(toast()?.message ?? '', /didn't apply the pump change/);
});

test('store: disconnect clears readings and stops talking to the device', async () => {
  await state().disconnect();
  assert.equal(state().connection, 'disconnected');
  assert.equal(state().temperature, null);
  assert.equal(state().humidity, null);
  assert.equal(state().waterLevel, null);

  const sent = cooler.requests.length;
  await state().setPump(true);
  assert.equal(toast()?.message, 'Cooler is offline');
  await sleep(2300);
  assert.equal(cooler.requests.length, sent, 'no polls or commands while disconnected');
});

test('store: losing the device ends the session once and a reconnect brings it back', async () => {
  await state().connect();
  await until(() => state().lastUpdated !== null);
  logger.clear();
  cooler.fault = 'offline';

  await until(() => state().connection === 'error', 15_000);
  assert.match(state().connectionError ?? '', /stopped responding/);
  assert.match(state().connectionError ?? '', /Cooler-Control/);
  assert.equal(state().temperature, null);
  assert.equal(state().humidity, null);
  assert.equal(logged('store', 'Connection lost').length, 1);
  assert.equal(logged('device', 'Connection lost; polling stopped').length, 1);

  cooler.fault = 'none';
  cooler.temperature = 26.4;
  await state().connect();
  await until(() => state().temperature === 26.4);
  assert.equal(state().connection, 'connected');
  assert.equal(state().readingCount, 1, 'a new session starts its own count');
});

test('diagnostics: logs and the report identify the real service and its requests', () => {
  const entries = useLogStore.getState().entries;
  assert.ok(entries.some((entry) => entry.source === 'http' && entry.details?.endpoint === '/api/health'));
  assert.ok(entries.some((entry) => entry.source === 'device' && entry.message === 'Cooler connected'));
  assert.ok(entries.length <= 600);

  const report = buildDiagnosticReport(entries, {
    appVersion: '1.0.0',
    platform: 'test',
    deviceService: deviceService.label,
    connection: state().connection.toUpperCase(),
    deviceName: state().deviceInfo?.name ?? null,
  });
  assert.match(report, /Service: {4}ESP32 cooler \(local HTTP\)/);
  assert.match(report, /Connection: CONNECTED \(ESP32-Mini-Cooler\)/);
  assert.doesNotMatch(report, /Simulated device/);
});

test('staleness: a quiet connection is marked as not live', () => {
  const now = Date.now();
  assert.equal(isStale('connected', now - 1000, now), false);
  assert.equal(isStale('connected', now - 8000, now), true);
  assert.equal(isStale('connected', null, now), false);
  assert.equal(isStale('disconnected', now - 60_000, now), false);

  const info = { name: 'ESP32-Mini-Cooler', address: '192.168.4.1', firmware: null };
  assert.equal(describeConnection('connected', info).detail, 'ESP32-Mini-Cooler');
  assert.equal(describeConnection('connected', info, true).label, 'Not responding');
});
