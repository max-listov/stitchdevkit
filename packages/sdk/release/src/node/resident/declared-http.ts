import type { createDeclaredHttpServer } from './node-read-ingress.ts';
import { listenResidentSocket } from './socket-listen.ts';
import type { createResidentSocketOwnership } from './socket-ownership.ts';

/** One resident owns every declared listener through startup, shutdown and failure. */
export function residentDeclaredHttp(input: {
  bindings: {
    ingress: ReturnType<typeof createDeclaredHttpServer>;
    file: string;
    label: string;
  }[];
  ownership: ReturnType<typeof createResidentSocketOwnership>;
}) {
  let closing: Promise<void> | undefined;
  return {
    async listen() {
      for (const binding of input.bindings)
        await listenResidentSocket({
          server: binding.ingress.server,
          file: binding.file,
          label: binding.label,
          ownership: input.ownership,
        });
    },
    close() {
      if (closing) return closing;
      closing = (async () => {
        const results = await Promise.allSettled(
          input.bindings.map(async ({ ingress, file }) => {
            try {
              await ingress.close();
            } finally {
              await input.ownership.remove(file);
            }
          }),
        );
        const failures = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (failures.length)
          throw new AggregateError(failures, 'resident-declared-http-close-failed');
      })();
      return closing;
    },
  };
}
