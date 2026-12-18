// tap-wrapper.mjs — generated shadow observer wrapper for outbound-tap probe.
// Loads the real shadow-observer from the supervisor source, no staging build.
import { cliObserver } from "../../../adapters/shadow-observer.mjs";

const host = process.env.TAP_HOST ?? "omp";
const defaultLog = process.env.SUPERVISOR_SHADOW_LOG;
const hostVersion = process.env.SUPERVISOR_SHADOW_HOST_VERSION;

const observer = cliObserver(host, { defaultLog });
export default observer;
