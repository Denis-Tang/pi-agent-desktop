"use strict";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Stable accepts only loopback listeners, independently of web password settings. */
function checkNetworkExposure(hostname) {
  if (LOOPBACK_HOSTNAMES.has(hostname)) return null;
  return {
    fatal: true,
    message: `Refusing to listen on ${hostname}: LAN access is disabled in the stable edition. Use 127.0.0.1.`,
  };
}

function getNetworkExposureWarning(hostname) {
  return checkNetworkExposure(hostname)?.message ?? null;
}

module.exports = { checkNetworkExposure, getNetworkExposureWarning };

// `node bin/network-exposure-warning.js <hostname>` prints the warning (if any)
// and exits 1 when the listener must not start.
if (require.main === module) {
  const exposure = checkNetworkExposure(process.argv[2] ?? "");
  if (exposure) console.warn(exposure.message);
  if (exposure?.fatal) process.exitCode = 1;
}
