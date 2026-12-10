import { z } from 'zod';

/**
 * How long a supervisor waits for a process to exit after it signals it, in
 * milliseconds (systemd `TimeoutStopSec`).
 */
export const StopTimeoutMsSchema = z.number().int().positive().max(605_000);
