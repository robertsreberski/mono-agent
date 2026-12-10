// Shared delay facts only; each caller owns validation and retry admission.
export const DEFAULT_RUNTIME_RETRY_BACKOFF_MS = 1000;
export const DEFAULT_RUNTIME_RETRY_MAX_BACKOFF_MS = 15000;

export const DEFAULT_PI_MAX_RETRIES = 2;
export const DEFAULT_PI_MAX_RETRY_DELAY_MS = 60_000;
