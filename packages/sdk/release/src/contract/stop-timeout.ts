import { z } from 'zod';

/**
 * The window PM2 gives a process after its signal when none is declared (`kill_timeout`), in
 * milliseconds. A process that drains work on a signal and needs longer states its own.
 */
export const PM2_DEFAULT_STOP_TIMEOUT_MS = 1_600;

/**
 * How long a supervisor waits for a process to exit after it signals it, in
 * milliseconds. One bound for every supervisor: systemd `TimeoutStopSec` and PM2
 * `kill_timeout` take the same declared number, so a process drains for the same
 * window whichever one holds it.
 */
export const StopTimeoutMsSchema = z.number().int().positive().max(605_000);
