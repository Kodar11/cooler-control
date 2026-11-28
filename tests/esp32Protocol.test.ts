import assert from 'node:assert/strict';
import test from 'node:test';

import { controlParams, ENDPOINTS, parseHealth, parseStatus } from '@/device/esp32Protocol';
import { buildUrl } from '@/device/httpTransport';
import { DeviceError, type DeviceErrorCode } from '@/device/types';

const BASE = 'http://192.168.4.1';

/** The example response from the firmware's API description. */
const EXAMPLE = {
  device: 'ESP32-Mini-Cooler',
  connected: true,
  ip: '192.168.4.1',
  mode: 'app',
  coolerOn: true,
  fanPercent: 70,
  fan: 70,
  pumpOn: true,
  pump: true,
  temperatureC: 28.5,
  temperature: 28.5,
  humidity: 62.0,
  humidityPct: 62.0,
  sensorOk: true,
  waterLevelRaw: null,
};

const hasCode = (code: DeviceErrorCode) => (error: unknown) => error instanceof DeviceError && error.code === code;

test('status: the documented example normalises to the app status', () => {
  const report = parseStatus(EXAMPLE);
  assert.deepEqual(report.status, {
    temperature: 28.5,
    humidity: 62,
    sensorOk: true,
    waterLevelRaw: null,
    fanSpeed: 70,
    pumpEnabled: true,
    coolerEnabled: true,
  });
  assert.equal(report.device, 'ESP32-Mini-Cooler');
  assert.equal(report.ip, '192.168.4.1');
  assert.equal(report.mode, 'app');
  assert.deepEqual(report.warnings, []);
});

test('status: aliases are used when the canonical fields are missing', () => {
  const report = parseStatus({ coolerOn: false, fan: 0, pump: false, temperature: 31.2, humidity: 40 });
  assert.equal(report.status.fanSpeed, 0);
  assert.equal(report.status.pumpEnabled, false);
  assert.equal(report.status.temperature, 31.2);
  assert.equal(report.status.humidity, 40);
  assert.equal(report.status.sensorOk, true);
  assert.equal(report.device, null);
  assert.equal(report.mode, null);
});

test('status: when aliases disagree the canonical field wins and a warning is returned', () => {
  const report = parseStatus({
    ...EXAMPLE,
    fanPercent: 40,
    fan: 90,
    pumpOn: false,
    pump: true,
    temperatureC: 25,
    temperature: 30,
    humidityPct: 50,
    humidity: 70,
  });
  assert.equal(report.status.fanSpeed, 40);
  assert.equal(report.status.pumpEnabled, false);
  assert.equal(report.status.temperature, 25);
  assert.equal(report.status.humidity, 50);
  assert.equal(report.warnings.length, 4);
  assert.match(report.warnings[0], /fanPercent=40 and fan=90 disagree; using fanPercent/);
});

test('status: null sensor readings leave a valid status with real control state', () => {
  const report = parseStatus({
    ...EXAMPLE,
    temperatureC: null,
    temperature: null,
    humidity: null,
    humidityPct: null,
    sensorOk: false,
  });
  assert.equal(report.status.temperature, null);
  assert.equal(report.status.humidity, null);
  assert.equal(report.status.sensorOk, false);
  assert.equal(report.status.fanSpeed, 70);
  assert.equal(report.status.pumpEnabled, true);
  assert.equal(report.status.coolerEnabled, true);
});

test('status: numbers sent alongside sensorOk=false are not treated as readings', () => {
  const report = parseStatus({ ...EXAMPLE, sensorOk: false });
  assert.equal(report.status.temperature, null);
  assert.equal(report.status.humidity, null);
  assert.equal(report.status.sensorOk, false);
});

test('status: zero is a reading, not a missing value', () => {
  const report = parseStatus({ ...EXAMPLE, temperatureC: 0, temperature: 0, humidityPct: 0, humidity: 0 });
  assert.equal(report.status.temperature, 0);
  assert.equal(report.status.humidity, 0);
  assert.equal(report.status.sensorOk, true);
});

test('status: one unusable reading does not discard the other', () => {
  const report = parseStatus({ ...EXAMPLE, humidityPct: 250, humidity: 250 });
  assert.equal(report.status.temperature, 28.5);
  assert.equal(report.status.humidity, null);
  assert.equal(report.status.sensorOk, false);
  assert.match(report.warnings[0], /humidityPct=250 is not a usable reading/);

  const text = parseStatus({ ...EXAMPLE, temperatureC: 'nan', temperature: 'nan' });
  assert.equal(text.status.temperature, null);
  assert.equal(text.status.humidity, 62);
});

test('status: waterLevelRaw stays a raw number and is never required', () => {
  assert.equal(parseStatus({ ...EXAMPLE, waterLevelRaw: 1830 }).status.waterLevelRaw, 1830);
  assert.equal(parseStatus({ ...EXAMPLE, waterLevelRaw: 'wet' }).status.waterLevelRaw, null);
  const { waterLevelRaw: _omitted, ...withoutWater } = EXAMPLE;
  assert.equal(parseStatus(withoutWater).status.waterLevelRaw, null);
});

test('status: fan percentage is rounded and kept inside 0–100', () => {
  assert.equal(parseStatus({ ...EXAMPLE, fanPercent: 69.6, fan: 69.6 }).status.fanSpeed, 70);
  const high = parseStatus({ ...EXAMPLE, fanPercent: 255, fan: 255 });
  assert.equal(high.status.fanSpeed, 100);
  assert.match(high.warnings[0], /outside 0–100/);
});

test('status: responses without usable control state are rejected', () => {
  const { coolerOn: _cooler, ...noCooler } = EXAMPLE;
  const { fanPercent: _fanPercent, fan: _fan, ...noFan } = EXAMPLE;
  for (const payload of [null, 'OK', 42, [], [EXAMPLE], {}, noCooler, noFan, { ...EXAMPLE, pumpOn: 'yes' }]) {
    assert.throws(() => parseStatus(payload), hasCode('MALFORMED_RESPONSE'), JSON.stringify(payload));
  }
});

test('health: ok responses give the firmware version', () => {
  assert.deepEqual(parseHealth({ ok: true, firmware: 'cooler-bridge-1.0' }), { firmware: 'cooler-bridge-1.0' });
  assert.deepEqual(parseHealth({ ok: true }), { firmware: null });
});

test('health: anything else is an error, never a connection', () => {
  assert.throws(() => parseHealth({ ok: false, firmware: 'x' }), hasCode('REJECTED'));
  assert.throws(() => parseHealth({ firmware: 'x' }), hasCode('MALFORMED_RESPONSE'));
  assert.throws(() => parseHealth('<html></html>'), hasCode('MALFORMED_RESPONSE'));
  assert.throws(() => parseHealth(null), hasCode('MALFORMED_RESPONSE'));
});

test('control: each command maps to the documented query parameter', () => {
  assert.equal(buildUrl(BASE, ENDPOINTS.control, controlParams({ fan: 70 })), `${BASE}/api/control?fan=70`);
  assert.equal(buildUrl(BASE, ENDPOINTS.control, controlParams({ pump: true })), `${BASE}/api/control?pump=1`);
  assert.equal(buildUrl(BASE, ENDPOINTS.control, controlParams({ pump: false })), `${BASE}/api/control?pump=0`);
  assert.equal(buildUrl(BASE, ENDPOINTS.control, controlParams({ cooler: true })), `${BASE}/api/control?cooler=1`);
  assert.equal(buildUrl(BASE, ENDPOINTS.control, controlParams({ cooler: false })), `${BASE}/api/control?cooler=0`);
  assert.equal(
    buildUrl(BASE, ENDPOINTS.control, controlParams({ fan: 70, pump: true, cooler: true })),
    `${BASE}/api/control?fan=70&pump=1&cooler=1`,
  );
});

test('control: fan speed is always an integer from 0 to 100', () => {
  assert.deepEqual(controlParams({ fan: 70.6 }), { fan: 71 });
  assert.deepEqual(controlParams({ fan: 150 }), { fan: 100 });
  assert.deepEqual(controlParams({ fan: -5 }), { fan: 0 });
  assert.deepEqual(controlParams({ fan: 0 }), { fan: 0 });
  assert.throws(() => controlParams({ fan: Number.NaN }), hasCode('REJECTED'));
  assert.throws(() => controlParams({}), hasCode('REJECTED'));
});

test('urls: query values are encoded and the base URL may end in a slash', () => {
  assert.equal(buildUrl(`${BASE}/`, ENDPOINTS.status), `${BASE}/api/status`);
  assert.equal(buildUrl(BASE, ENDPOINTS.health), `${BASE}/api/health`);
  assert.equal(buildUrl(BASE, '/api/x', { 'a b': 'c&d=e' }), `${BASE}/api/x?a%20b=c%26d%3De`);
});
