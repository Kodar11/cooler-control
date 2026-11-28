import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import type { Esp32Config } from '@/device/config';
import { Esp32DeviceService } from '@/device/Esp32DeviceService';
import { DeviceError, type DeviceErrorCode, type DeviceEvent, type DeviceStatus } from '@/device/types';
import { logger, useLogStore } from '@/logging/logger';

import { FakeCooler, sleep, until } from './fakeCooler';

const POLL_MS = 20;

function setup(t: TestContext, overrides: Partial<Esp32Config> = {}) {
  const cooler = new FakeCooler();
  const service = new Esp32DeviceService({
    fetch: cooler.fetch,
    pollIntervalMs: POLL_MS,
    requestTimeoutMs: 80,
    maxPollFailures: 3,
    ...overrides,
  });
  const events: DeviceEvent[] = [];
  service.subscribe((event) => events.push(event));
  t.after(() => service.disconnect());

  const statuses = () =>
    events.reduce<DeviceStatus[]>((list, event) => (event.type === 'status' ? [...list, event.status] : list), []);
  const losses = () => events.filter((event) => event.type === 'connection-lost');
  return { cooler, service, events, statuses, losses };
}

const hasCode = (code: DeviceErrorCode) => (error: unknown) => error instanceof DeviceError && error.code === code;

const logged = (message: string) => useLogStore.getState().entries.filter((entry) => entry.message === message);

test('connect: checks health, reads status, and reports what the device says about itself', async (t) => {
  const { cooler, service, statuses } = setup(t);
  cooler.device = 'Garage-Cooler';
  cooler.ip = '192.168.4.1';
  cooler.firmware = 'cooler-bridge-2.3';

  const info = await service.connect();

  assert.deepEqual(cooler.requests.slice(0, 2), ['/api/health', '/api/status']);
  assert.deepEqual(info, { name: 'Garage-Cooler', address: '192.168.4.1', firmware: 'cooler-bridge-2.3' });
  assert.equal(statuses().length, 0, 'the first status is delivered after connect() resolves');

  await until(() => statuses().length >= 1);
  assert.equal(statuses()[0].temperature, 28.5);
  assert.equal(statuses()[0].humidity, 62);
  assert.equal(statuses()[0].fanSpeed, 70);
});

test('connect: falls back to the configured host when the device omits its name and address', async (t) => {
  const { cooler, service } = setup(t, { baseUrl: 'http://10.1.2.3:8080/' });
  cooler.device = undefined;
  cooler.ip = '';
  const info = await service.connect();
  assert.deepEqual(info, { name: 'Cooler', address: '10.1.2.3:8080', firmware: 'cooler-bridge-1.0' });
});

test('polling: live readings follow the device', async (t) => {
  const { cooler, service, statuses } = setup(t);
  await service.connect();
  cooler.temperature = 24.1;
  cooler.humidity = 71;
  await until(() => statuses().some((status) => status.temperature === 24.1 && status.humidity === 71));
});

test('polling: null sensor readings are reported as such and never end the connection', async (t) => {
  logger.clear();
  const { cooler, service, statuses, losses } = setup(t);
  await service.connect();
  cooler.temperature = null;
  cooler.humidity = null;
  cooler.sensorOk = false;

  await until(() => statuses().filter((status) => !status.sensorOk).length >= 5);
  const latest = statuses()[statuses().length - 1];
  assert.equal(latest.temperature, null);
  assert.equal(latest.humidity, null);
  assert.equal(latest.fanSpeed, 70);
  assert.equal(latest.pumpEnabled, true);
  assert.equal(losses().length, 0);
  assert.equal(logged('Sensor reading unavailable').length, 1, 'logged on the change, not on every poll');

  cooler.temperature = 27;
  cooler.humidity = 55;
  cooler.sensorOk = true;
  await until(() => statuses()[statuses().length - 1].temperature === 27);
  assert.equal(statuses()[statuses().length - 1].sensorOk, true);
});

test('commands: each control sends the documented request and returns the device state', async (t) => {
  const { cooler, service } = setup(t);
  await service.connect();
  const controls = () => cooler.requests.filter((request) => request.startsWith('/api/control'));

  assert.equal((await service.setFanSpeed(42.4)).fanSpeed, 42);
  assert.equal((await service.setFanSpeed(180)).fanSpeed, 100);
  assert.equal((await service.setFanSpeed(-3)).fanSpeed, 0);
  assert.equal((await service.setPump(false)).pumpEnabled, false);
  assert.equal((await service.setPump(true)).pumpEnabled, true);
  assert.equal((await service.setCooler(true)).coolerEnabled, true);

  assert.deepEqual(controls(), [
    '/api/control?fan=42',
    '/api/control?fan=100',
    '/api/control?fan=0',
    '/api/control?pump=0',
    '/api/control?pump=1',
    '/api/control?cooler=1',
  ]);
  assert.equal(cooler.mode, 'app');
});

test('commands: cooler off returns the fan and pump state the firmware forced', async (t) => {
  const { cooler, service } = setup(t);
  await service.connect();
  const status = await service.setCooler(false);
  assert.equal(cooler.requests.includes('/api/control?cooler=0'), true);
  assert.deepEqual(
    { cooler: status.coolerEnabled, fan: status.fanSpeed, pump: status.pumpEnabled },
    { cooler: false, fan: 0, pump: false },
  );
});

test('commands: a pump the firmware keeps off is reported as off', async (t) => {
  const { cooler, service } = setup(t);
  await service.connect();
  cooler.pump = false;
  cooler.pumpLocked = true;
  assert.equal((await service.setPump(true)).pumpEnabled, false);
});

test('commands: are refused without a connection and nothing is sent', async (t) => {
  const { cooler, service } = setup(t);
  await assert.rejects(service.setFanSpeed(50), hasCode('NOT_CONNECTED'));
  await assert.rejects(service.getStatus(), hasCode('NOT_CONNECTED'));
  assert.deepEqual(cooler.requests, []);
});

test('errors: invalid JSON and HTTP errors fail the connection without inventing data', async (t) => {
  const { cooler, service, events } = setup(t);

  cooler.fault = 'invalid-json';
  await assert.rejects(service.connect(), hasCode('MALFORMED_RESPONSE'));
  cooler.fault = 'http-500';
  await assert.rejects(service.connect(), hasCode('HTTP_ERROR'));
  cooler.fault = 'offline';
  await assert.rejects(service.connect(), hasCode('UNREACHABLE'));

  await sleep(POLL_MS * 3);
  assert.deepEqual(events, []);
  assert.equal(cooler.count('/api/status'), 0, 'no polling without a successful connection');
});

test('errors: a status payload with the wrong shape is rejected', async (t) => {
  const { cooler, service } = setup(t);
  cooler.status = () => ({ hello: 'world' }) as never;
  await assert.rejects(service.connect(), hasCode('MALFORMED_RESPONSE'));
});

test('errors: a timeout rejects and produces no readings', async (t) => {
  const { cooler, service, events } = setup(t);
  cooler.fault = 'hang';
  const startedAt = Date.now();
  await assert.rejects(service.connect(), hasCode('TIMEOUT'));
  assert.ok(Date.now() - startedAt < 1000);
  await sleep(POLL_MS * 2);
  assert.deepEqual(events, []);
});

test('errors: a failed command rejects, and the next poll still reports the real state', async (t) => {
  const { cooler, service, statuses } = setup(t);
  await service.connect();
  cooler.failing.add('/api/control?fan=20');
  await assert.rejects(service.setFanSpeed(20), hasCode('HTTP_ERROR'));

  const before = statuses().length;
  await until(() => statuses().length > before);
  assert.equal(statuses()[statuses().length - 1].fanSpeed, 70);
});

test('polling: starts once per connection and stops on disconnect', async (t) => {
  const interval = 50;
  const { cooler, service } = setup(t, { pollIntervalMs: interval });
  await service.connect();
  await service.connect();
  await service.connect();
  const afterConnects = cooler.count('/api/status');
  assert.equal(afterConnects, 3, 'one status read per connect, no polls yet');

  await sleep(interval * 10);
  const polls = cooler.count('/api/status') - afterConnects;
  assert.ok(polls >= 3, `expected polling to be running, saw ${polls} polls`);
  assert.ok(polls <= 11, `expected a single poll loop, saw ${polls} polls in ${interval * 10} ms`);
  assert.equal(cooler.maxActive, 1, 'requests never overlap');

  await service.disconnect();
  const atDisconnect = cooler.requests.length;
  await sleep(interval * 3);
  assert.equal(cooler.requests.length, atDisconnect);
});

test('polling: a few failed polls are tolerated and polling recovers', async (t) => {
  logger.clear();
  const { cooler, service, statuses, losses } = setup(t, { pollIntervalMs: 40 });
  await service.connect();
  await until(() => statuses().length >= 2);

  const before = cooler.count('/api/status');
  cooler.fault = 'offline';
  await until(() => cooler.count('/api/status') >= before + 2);
  cooler.fault = 'none';

  const seen = statuses().length;
  await until(() => statuses().length >= seen + 2);
  assert.equal(losses().length, 0);
  assert.equal(logged('Polling recovered').length, 1);
});

test('polling: repeated failures emit exactly one connection-lost event and stop polling', async (t) => {
  logger.clear();
  const { cooler, service, losses } = setup(t);
  await service.connect();
  cooler.fault = 'offline';

  await until(() => losses().length > 0);
  const requestsAtLoss = cooler.requests.length;
  await sleep(POLL_MS * 6);

  assert.equal(losses().length, 1);
  assert.equal(cooler.requests.length, requestsAtLoss, 'no requests after the connection is lost');
  assert.equal(logged('Status poll failed').length, 3);
  assert.equal(logged('Connection lost; polling stopped').length, 1);
  await assert.rejects(service.setPump(true), hasCode('NOT_CONNECTED'));
});

test('reconnect: a deliberate reconnect after a loss restores polling and live updates', async (t) => {
  const { cooler, service, statuses, losses } = setup(t);
  await service.connect();
  cooler.fault = 'offline';
  await until(() => losses().length === 1);

  cooler.fault = 'none';
  cooler.temperature = 19.5;
  const seen = statuses().length;
  await service.connect();
  await until(() => statuses().length >= seen + 3);
  assert.equal(statuses()[statuses().length - 1].temperature, 19.5);
  assert.equal(losses().length, 1);
});

test('ordering: requests go out one at a time, so a slow poll cannot land after a command', async (t) => {
  const { cooler, service, events } = setup(t);
  await service.connect();
  cooler.delays.set('/api/status', 40);

  // Wait for a slow poll to be in flight, then issue a command behind it.
  const pollsBefore = cooler.count('/api/status');
  await until(() => cooler.count('/api/status') > pollsBefore && cooler.active === 1);
  const eventsBefore = events.length;
  const status = await service.setPump(false);

  assert.equal(status.pumpEnabled, false);
  assert.equal(cooler.maxActive, 1);
  // The poll that was in flight answered first, with the state from before the command.
  assert.equal(events.length, eventsBefore + 1);
  const stale = events[eventsBefore];
  assert.equal(stale.type === 'status' && stale.status.pumpEnabled, true);

  // Everything reported from here on reflects the command.
  cooler.delays.clear();
  const seen = events.length;
  await until(() => events.length > seen);
  const next = events[seen];
  assert.equal(next.type === 'status' && next.status.pumpEnabled, false);
});

test('ordering: fan values queued behind a request collapse into the newest one', async (t) => {
  const { cooler, service } = setup(t);
  await service.connect();
  cooler.delays.set('/api/control?fan=10', 50);
  const fans = () => cooler.requests.filter((request) => request.startsWith('/api/control?fan='));

  const first = service.setFanSpeed(10);
  await until(() => fans().length === 1);
  const second = service.setFanSpeed(20);
  const third = service.setFanSpeed(25);
  const fourth = service.setFanSpeed(30);

  assert.equal((await first).fanSpeed, 10);
  const results = await Promise.all([second, third, fourth]);
  assert.deepEqual(results.map((status) => status.fanSpeed), [30, 30, 30]);
  assert.deepEqual(fans(), ['/api/control?fan=10', '/api/control?fan=30']);
  assert.equal(cooler.fan, 30);
});

test('ordering: different controls are never merged or reordered', async (t) => {
  const { cooler, service } = setup(t);
  await service.connect();
  cooler.delays.set('/api/control?fan=10', 30);

  const results = await Promise.all([
    service.setFanSpeed(10),
    service.setCooler(false),
    service.setFanSpeed(60),
  ]);

  assert.deepEqual(
    cooler.requests.filter((request) => request.startsWith('/api/control')),
    ['/api/control?fan=10', '/api/control?cooler=0', '/api/control?fan=60'],
  );
  assert.equal(results[1].fanSpeed, 0);
  assert.deepEqual({ fan: results[2].fanSpeed, cooler: results[2].coolerEnabled }, { fan: 60, cooler: true });
});

test('sessions: a response that arrives after disconnect is dropped', async (t) => {
  logger.clear();
  const { cooler, service, events } = setup(t);
  await service.connect();
  await until(() => events.length >= 1);
  cooler.delays.set('/api/status', 40);

  const pending = service.getStatus();
  await until(() => cooler.active === 1);
  const seen = events.length;
  await service.disconnect();

  await assert.rejects(pending, hasCode('NOT_CONNECTED'));
  await sleep(60);
  assert.equal(events.length, seen);
  assert.equal(logged('Stale response ignored').length, 1);
});

test('sessions: a connect superseded by disconnect neither connects nor polls', async (t) => {
  const { cooler, service, events } = setup(t);
  cooler.delays.set('/api/health', 40);
  const connecting = service.connect();
  await until(() => cooler.active === 1);
  await service.disconnect();

  await assert.rejects(connecting, hasCode('NOT_CONNECTED'));
  await sleep(POLL_MS * 4);
  assert.deepEqual(cooler.requests, ['/api/health']);
  assert.deepEqual(events, []);
});
