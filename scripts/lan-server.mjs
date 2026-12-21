// Keep the old LAN commands as an explicit refusal; never start a listener.
console.error("LAN access is disabled in the stable edition. Use npm run dev or npm run start for local access.");
process.exitCode = 1;
