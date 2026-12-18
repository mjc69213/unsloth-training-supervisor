import { cliObserver } from "../adapters/shadow-observer.mjs";

export function createPiPlugin(options = {}) {
  return cliObserver("pi", options);
}

export default createPiPlugin();
