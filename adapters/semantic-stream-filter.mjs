import { createPiStreamFilter, validatePiStreamCoordinator } from "./pi-stream-filter.mjs";

export {
  PI_STREAM_COORDINATOR_CONTRACT_VERSION,
  PI_STREAM_FILTER_DEFAULT_MAX_RETRIES,
  PI_TRUSTED_REMINDER_MAX_CHARS,
  PI_TRUSTED_REMINDER_DEFAULT,
  createPiStreamFilter,
  validatePiStreamCoordinator,
} from "./pi-stream-filter.mjs";

export const SUPPORTED_STREAM_FILTER_HOSTS = Object.freeze(["pi"]);

/**
 * Host-parameterized entry point. Pi currently has a normalized Pi provider
 * stream wrapper; OMP owns its native coordinator/stream path and intentionally
 * does not silently reuse Pi's protocol wrapper.
 */
export function createStreamFilter({ host = "pi", ...options } = {}) {
  if (host !== "pi") {
    throw new Error(`Unsupported stream filter host: ${host}`);
  }
  validatePiStreamCoordinator(options.coordinator);
  return createPiStreamFilter(options);
}
