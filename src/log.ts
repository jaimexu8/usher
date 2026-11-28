export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
  child(scope: string): Logger;
}

export function createLogger(scope = "usher"): Logger {
  const line = (level: string, message: string) => `${level} [${scope}] ${message}`;
  return {
    info: (message) => {
      console.log(line("INFO", message));
    },
    warn: (message) => {
      console.warn(line("WARN", message));
    },
    error: (message, error) => {
      console.error(line("ERROR", message), ...(error === undefined ? [] : [error]));
    },
    child: (child) => createLogger(`${scope}:${child}`),
  };
}

export const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};
