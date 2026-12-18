#!/usr/bin/env node
// Version-locked Pi CLI wrapper for opt-in production enforcement.
// Reuses the existing Pi loader entry; never modifies installed Pi files or
// user/global configuration.
await import("../adapters/pi-cli-enforce-entry.mjs");
