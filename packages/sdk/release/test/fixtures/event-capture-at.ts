import { runHostAppsEventCaptureCli } from '../../src/host-apps/event-capture-cli.ts';
import { createHostAppFailureEvents } from '../../src/host-apps/failure-events.ts';

/*
 * The node's event capture, reading a catalog the test owns instead of the node's. systemd runs it
 * from the drop-in exactly as it runs the installed one: `<this> <catalog> start|stop <target>`.
 */
const [catalogFile, ...args] = Bun.argv.slice(2);
if (catalogFile === undefined)
  throw new Error('usage: event-capture-at <catalog> start|stop <target>');
process.exitCode = await runHostAppsEventCaptureCli({
  args,
  env: Bun.env,
  events: createHostAppFailureEvents({ catalogFile }),
});
