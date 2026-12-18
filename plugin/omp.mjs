import { cliObserver } from "../adapters/shadow-observer.mjs";

export function createOmpPlugin(options = {}) {
  return cliObserver("omp", options);
}

export default createOmpPlugin();
