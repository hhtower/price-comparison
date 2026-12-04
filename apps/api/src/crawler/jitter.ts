const MIN_INTERVAL_MS = 1_000;

/** Draw a fresh integer delay within +/-10% of the target, with a one-second floor. */
export function jitteredIntervalMs(targetIntervalMs: number): number {
  const radiusMs = Math.floor(targetIntervalMs / 10);
  const maximumMs = Math.max(MIN_INTERVAL_MS, targetIntervalMs + radiusMs);
  if (!Number.isSafeInteger(targetIntervalMs) || targetIntervalMs < 1 || !Number.isSafeInteger(maximumMs)) {
    throw new Error('target interval must be a positive safe integer with safe jitter bounds');
  }
  const minimumMs = Math.max(MIN_INTERVAL_MS, targetIntervalMs - radiusMs);
  return minimumMs + Math.floor(Math.random() * (maximumMs - minimumMs + 1));
}
