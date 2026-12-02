import pino from "pino";

/** Structured logger. Secrets and personal data must never be passed to it; redaction is a backstop. */
export function createLogger(level = "info") {
  return pino({
    level,
    base: { service: "worker" },
    redact: {
      paths: ["*.secret", "*.token", "*.authorization", "*.password", "*.email", "*.customer"],
      censor: "[redacted]",
    },
  });
}

export type Logger = ReturnType<typeof createLogger>;
