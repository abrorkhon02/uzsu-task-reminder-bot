import { logError, type Logger } from './logger';

export type Stop = () => void;

/**
 * Runs a job every `intervalMs`. A run that is still going when the next
 * tick arrives makes that tick a no-op, and a failure is logged, never thrown.
 */
export function scheduleEvery(logger: Logger, name: string, intervalMs: number, job: () => Promise<unknown>): Stop {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    job()
      .catch((error: unknown) => logError(logger, error, `${name}_failed`))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  return () => clearInterval(timer);
}
