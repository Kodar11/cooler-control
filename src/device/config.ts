/**
 * Everything the app needs to know to find and pace its conversation with the cooler.
 * This is the only place the device address lives.
 */
export interface Esp32Config {
  /**
   * Origin of the cooler's HTTP API, without a trailing slash.
   * Release Android builds only allow plain HTTP to the hosts listed for the
   * `./plugins/withLocalCleartextHttp` plugin in `app.json` — change both together.
   */
  baseUrl: string;
  /** SSID of the access point the cooler creates; used only in on-screen guidance. */
  networkName: string;
  /** How long one request may take before it is abandoned. */
  requestTimeoutMs: number;
  /** Pause between the end of one status poll and the start of the next. */
  pollIntervalMs: number;
  /** Consecutive failed polls after which the connection is declared lost. */
  maxPollFailures: number;
}

export const ESP32_CONFIG: Esp32Config = {
  baseUrl: 'http://192.168.4.1',
  networkName: 'Cooler-Control',
  requestTimeoutMs: 4000,
  pollIntervalMs: 2000,
  maxPollFailures: 3,
};
