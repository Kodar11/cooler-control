import { ESP32_CONFIG } from './config';
import { Esp32DeviceService } from './Esp32DeviceService';
import type { DeviceService, DeviceSimulation } from './types';

/**
 * ── The device integration point ────────────────────────────────────────────
 *
 * This is the only place the app decides which device implementation it talks to, and the
 * only place one is constructed. The app talks to the real cooler over its local HTTP API;
 * the address and timings come from `config.ts`.
 *
 * `MockDeviceService` is kept in the repository for isolated UI work but is not imported
 * here, so it can never supply state, readings or command responses at runtime.
 */
export const deviceService: DeviceService = new Esp32DeviceService();

/** Fault injection for developer mode. `null` when talking to real hardware. */
export const deviceSimulation: DeviceSimulation | null = null;

/** The Wi-Fi network the phone has to be on, for on-screen guidance. */
export const deviceNetworkName = ESP32_CONFIG.networkName;

export { waterLevelSource } from './waterLevel';
export * from './types';
