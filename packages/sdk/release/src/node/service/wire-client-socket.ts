import type { createWireClient } from '@stitchwire/client';
import { fittingSocketPath } from '../../system/unix-socket-path.ts';

type WireClientOptions = Parameters<typeof createWireClient>[0];

/**
 * A Wire client to a node socket at any path the node's root gives it.
 *
 * Use a short link at the same portable limit as StitchKit. The link keeps the socket's own
 * directory visible to StitchKit's ownership and mode checks and lives until the client closes.
 */
export async function createFittingWireClient<Client extends { close(): void }>(
  options: WireClientOptions,
  label: string,
  create: (options: WireClientOptions) => Client,
  reach: { temporaryRoot?: string } = {},
): Promise<Client> {
  const fitted = await fittingSocketPath(options.socketPath, label, {
    ...reach,
    preserveSocketDirectory: true,
  });
  try {
    const client = create({ ...options, socketPath: fitted.path });
    const close = client.close.bind(client);
    client.close = () => {
      try {
        close();
      } finally {
        void fitted.release();
      }
    };
    return client;
  } catch (error) {
    await fitted.release();
    throw error;
  }
}
