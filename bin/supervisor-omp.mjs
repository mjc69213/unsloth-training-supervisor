#!/usr/bin/env bun
// Version-locked OMP CLI wrapper for opt-in production enforcement.
// Reuses the existing OMP enforce launcher; never modifies global OMP config.
await import("../adapters/omp-19.7.0-enforce-launcher.mjs");
