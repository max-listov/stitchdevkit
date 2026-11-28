/**
 * How long the resident has to stop, and how long it waits for itself.
 *
 * The unit declares the first number to systemd (`TimeoutStopSec`); systemd kills
 * the process when it runs out, and that is the hard bound. The second is the
 * resident's own watchdog, counted from the earliest the signal can have arrived:
 * the last event-loop tick before it was noticed, or the start of a stall that
 * had just ended (`node/resident/loop-clock.ts`). When the process
 * is still alive then, it names what it was holding and exits before systemd has
 * to kill it. The two seconds between them cover timer lateness and the write.
 *
 * The watchdog runs on the loop it guards. It cannot fire while that loop is
 * blocked, so it narrows the window a busy loop leaves; it does not close it.
 */
export const RESIDENT_STOP_TIMEOUT_MS = 10_000;
export const RESIDENT_STOP_WATCHDOG_MS = 8_000;
/** A conservative signal floor must not erase the opportunity to drain owned work. */
export const RESIDENT_STOP_DRAIN_GRACE_MS = 2_000;
