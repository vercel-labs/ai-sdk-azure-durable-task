import type { Logger } from "@microsoft/durabletask-js";

export type { Logger };

/** Default logger used when a component is not given one; forwards to the global console. */
export const consoleLogger: Logger = {
  error: (message, ...args) => console.error(message, ...args),
  warn: (message, ...args) => console.warn(message, ...args),
  info: (message, ...args) => console.info(message, ...args),
  debug: (message, ...args) => console.debug(message, ...args),
};
