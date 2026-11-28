const { withDangerousMod } = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');

const RESOURCE_NAME = 'local_cleartext_network_security_config';

/**
 * Lets release Android builds make plain-HTTP requests to the listed hosts — and nowhere else.
 *
 * The cooler's ESP32 serves its API over HTTP on its own Wi-Fi access point; it has no TLS.
 * Android blocks all cleartext traffic in release builds by default, so without this the
 * installed app could never reach it. Turning on `usesCleartextTraffic` would fix that by
 * allowing HTTP to every host; this allows it for the cooler's address only.
 *
 * The files go in the `release` source set on purpose. Debug builds already permit cleartext
 * (the dev client needs it to reach Metro), and a network security config in `main` would
 * override that and break development builds.
 *
 * Usage in app.json:
 *   ["./plugins/withLocalCleartextHttp", { "hosts": ["192.168.4.1"] }]
 */
function withLocalCleartextHttp(config, props) {
  const hosts = props?.hosts;
  if (!Array.isArray(hosts) || hosts.length === 0 || !hosts.every((host) => /^[A-Za-z0-9.-]+$/.test(host))) {
    throw new Error('withLocalCleartextHttp: "hosts" must be a non-empty list of host names or IPv4 addresses.');
  }

  return withDangerousMod(config, [
    'android',
    async (modConfig) => {
      const releaseDir = path.join(modConfig.modRequest.platformProjectRoot, 'app', 'src', 'release');
      const xmlDir = path.join(releaseDir, 'res', 'xml');
      await fs.promises.mkdir(xmlDir, { recursive: true });

      const domains = hosts.map((host) => `    <domain includeSubdomains="false">${host}</domain>`).join('\n');
      await fs.promises.writeFile(
        path.join(xmlDir, `${RESOURCE_NAME}.xml`),
        [
          '<?xml version="1.0" encoding="utf-8"?>',
          '<network-security-config>',
          '  <base-config cleartextTrafficPermitted="false" />',
          '  <domain-config cleartextTrafficPermitted="true">',
          domains,
          '  </domain-config>',
          '</network-security-config>',
          '',
        ].join('\n'),
      );

      // Merged over the main manifest for release variants only.
      await fs.promises.writeFile(
        path.join(releaseDir, 'AndroidManifest.xml'),
        [
          '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
          `  <application android:networkSecurityConfig="@xml/${RESOURCE_NAME}" />`,
          '</manifest>',
          '',
        ].join('\n'),
      );

      return modConfig;
    },
  ]);
}

module.exports = withLocalCleartextHttp;
