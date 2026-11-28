import type { FetchLike, HttpResponseLike } from '@/device/httpTransport';

type Fault = 'none' | 'offline' | 'hang' | 'http-500' | 'invalid-json';

const respond = (status: number, text: string): HttpResponseLike => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => text,
});

/**
 * Stands in for the ESP32 at the HTTP boundary, following the firmware's documented rules:
 * cooler off stops the fan and pump; a running fan or pump switches the cooler on; any
 * control request selects app mode. It exists only in tests.
 */
export class FakeCooler {
  device: string | undefined = 'ESP32-Mini-Cooler';
  ip = '192.168.4.1';
  firmware = 'cooler-bridge-1.0';
  mode: 'app' | 'manual' = 'manual';
  coolerOn = true;
  fan = 70;
  pump = true;
  temperature: number | null = 28.5;
  humidity: number | null = 62;
  sensorOk = true;
  waterLevelRaw: number | null = null;

  /** How every request fails until set back to `none`. */
  fault: Fault = 'none';
  /** The firmware refuses to run the pump, whatever it is asked. */
  pumpLocked = false;
  /** Requests, as path plus query, that answer HTTP 500 instead of being handled. */
  failing = new Set<string>();
  /** Milliseconds each request takes, by path with query, e.g. `/api/status`. */
  delays = new Map<string, number>();
  /** Every request received, as path plus query. */
  requests: string[] = [];
  /** Requests being handled right now, and the most there have ever been at once. */
  active = 0;
  maxActive = 0;

  count(path: string) {
    return this.requests.filter((request) => request.split('?')[0] === path).length;
  }

  status() {
    return {
      device: this.device,
      connected: true,
      ip: this.ip,
      mode: this.mode,
      coolerOn: this.coolerOn,
      fanPercent: this.fan,
      fan: this.fan,
      pumpOn: this.pump,
      pump: this.pump,
      temperatureC: this.temperature,
      temperature: this.temperature,
      humidity: this.humidity,
      humidityPct: this.humidity,
      sensorOk: this.sensorOk,
      waterLevelRaw: this.waterLevelRaw,
    };
  }

  readonly fetch: FetchLike = async (url, init) => {
    const { pathname, search, searchParams } = new URL(url);
    const request = `${pathname}${search}`;
    this.requests.push(request);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);

    try {
      if (this.fault === 'offline') throw new TypeError('Network request failed');
      if (this.fault === 'hang') {
        return await new Promise<HttpResponseLike>((_, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('Aborted')));
        });
      }

      const delay = this.delays.get(request) ?? 0;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

      if (this.fault === 'http-500' || this.failing.has(request)) return respond(500, 'Internal Server Error');
      if (this.fault === 'invalid-json') return respond(200, '<html>captive portal</html>');

      if (pathname === '/api/health') return respond(200, JSON.stringify({ ok: true, firmware: this.firmware }));
      if (pathname === '/api/status') return respond(200, JSON.stringify(this.status()));
      if (pathname === '/api/control') {
        this.applyControl(searchParams);
        return respond(200, JSON.stringify(this.status()));
      }
      return respond(404, 'Not found');
    } finally {
      this.active -= 1;
    }
  };

  private applyControl(params: URLSearchParams) {
    this.mode = 'app';
    const fan = params.get('fan');
    const pump = params.get('pump');
    const cooler = params.get('cooler');

    if (fan !== null) {
      this.fan = Number(fan);
      if (this.fan > 0) this.coolerOn = true;
    }
    if (pump !== null) {
      this.pump = pump === '1';
      if (this.pump) this.coolerOn = true;
    }
    if (cooler !== null) this.coolerOn = cooler === '1';

    if (!this.coolerOn) {
      this.fan = 0;
      this.pump = false;
    }
    if (this.pumpLocked) this.pump = false;
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Waits for `condition`, failing the test if it never comes true. */
export async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for a condition');
    await sleep(5);
  }
}
