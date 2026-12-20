import { sendPendingNotifications } from './notifications';
import { resolveEndedCrashLoops } from './containers';
import { openOfflineAlerts } from './host';

// The scheduled check (docs/alerts.md section 5), started from
// instrumentation.ts. Each run opens H1 for servers whose heartbeats have
// stopped, resolves ended crash loops (C2), then sends pending notifications.

export const CHECK_INTERVAL_MS = 30_000;

/** The steps of one run, in order: alerts they open or resolve go out in the same run. */
export const CHECK_STEPS: (() => Promise<void>)[] = [openOfflineAlerts, resolveEndedCrashLoops, sendPendingNotifications];

/**
 * One run. Every step runs even if an earlier one fails, so a fault in one
 * step can't stop notifications being sent. Failures are thrown together
 * once all steps have run.
 */
export async function runCheck(steps = CHECK_STEPS): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, `${errors.length} step(s) of the scheduled check failed`);
}

/**
 * Runs `run` repeatedly, starting each run `intervalMs` after the previous one
 * finished, so runs can never overlap however long one takes. An error in a
 * run is reported and the next run still happens. Returns a stop function.
 */
export function startRepeating(
  run: () => Promise<void>,
  intervalMs: number,
  onError: (error: unknown) => void
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;

  const tick = async () => {
    try {
      await run();
    } catch (error) {
      onError(error);
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };

  timer = setTimeout(tick, intervalMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export function startAlertCheck(): () => void {
  console.log(`[Alerts] Scheduled check started (every ${CHECK_INTERVAL_MS / 1000}s)`);
  return startRepeating(
    () => runCheck(),
    CHECK_INTERVAL_MS,
    (error) => console.error('[Alerts] Scheduled check failed:', error)
  );
}
