import path from 'node:path';
import { hostAppsPlatformPaths } from '../../src/host-apps/paths.ts';
import {
  readNodeEvents,
  readNodeSnapshot,
} from '../../src/node/read/node-contract-client.ts';
import { createNodeReadOnlyClient } from '../../src/node/read/read-only-client.ts';
import { createLocalResidentNodeReadDelivery } from '../../src/node/read/read-only-local.ts';
import { installedNodeReadHandlers } from '../../src/node/resident/node-read-handlers.ts';
import { startResidentNodeReadService } from '../../src/node/resident/node-read-service.ts';
import { residentSocketPaths } from '../../src/node/resident/node-read-sockets.ts';

// Profile discovery reads the process environment. Keep it private to the reader,
// including while its indexer runs in the background.
const profileFile = Bun.argv[2];
const lifetime = new AbortController();
try {
  const { handlers } = await installedNodeReadHandlers({
    lifetime: lifetime.signal,
    ...(profileFile ? { profileFile } : {}),
  });
  const installed = hostAppsPlatformPaths({});
  const defaults = residentSocketPaths({});
  if (
    defaults.socketPath !== installed.residentReadSocket ||
    defaults.httpSocketPath !== installed.nodeObservationSocket ||
    defaults.runtimeOwnerSocketPath !== installed.runtimeOwnerSocket ||
    defaults.consumerUpdateAuthoritySocketPath !== installed.consumerUpdateAuthoritySocket
  )
    throw new Error('Resident defaults differ from the installed sockets');
  const explicit = profileFile
    ? { socketPath: path.join(path.dirname(profileFile), 'alternate.sock') }
    : {};
  const service = await startResidentNodeReadService({ handlers, ...explicit });
  try {
    const client = createNodeReadOnlyClient({
      delivery: createLocalResidentNodeReadDelivery(explicit),
    });
    const snapshot = await readNodeSnapshot(client, { sections: ['runs'] });
    const page = await readNodeEvents(client, {
      after: null,
      sections: ['runs'],
      limit: 20,
      waitMs: 0,
    });
    if (snapshot.status !== 'ok' || page.status !== 'ok')
      throw new Error(`Local reader refused: ${snapshot.status}, ${page.status}`);
    console.log(JSON.stringify({ snapshot: snapshot.data, page: page.data }));
  } finally {
    await service.close();
  }
} finally {
  lifetime.abort();
}
