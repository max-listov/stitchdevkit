import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, openSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import {
  createServiceIngress,
  type ServiceDescriptor,
  serviceCaller,
} from '@stitchwire/client';
import { isMissing, orNullWhenAbsentSync } from '../../../../src/fs-presence.ts';
import { mkdirExactMode } from '../../../../src/index.ts';
import type { NodeObservationAuditRecord } from '../observation/audit.ts';
import type { ResidentNodeReadAuditRecord } from './node-read-contract.ts';

const MAX_AUDIT_BYTES = 16 * 1_048_576;
const MAX_ENSURED_AUDIT_DIRS = 64;
const ensuredAuditDirs = new Set<string>();

function rememberAuditDir(directory: string): void {
  if (ensuredAuditDirs.has(directory)) return;
  if (ensuredAuditDirs.size >= MAX_ENSURED_AUDIT_DIRS) {
    const oldest = ensuredAuditDirs.keys().next().value;
    if (oldest !== undefined) ensuredAuditDirs.delete(oldest);
  }
  ensuredAuditDirs.add(directory);
}

/**
 * Append one audit line on the calling thread: every resident read appends a ~150-byte line
 * dozens of times a minute, and five asynchronous `fs/promises` calls per line woke Bun's thread
 * pool hundreds of times a minute for one append.
 */
export async function appendResidentReadAudit(
  auditFile: string,
  record: ResidentNodeReadAuditRecord | NodeObservationAuditRecord,
): Promise<void> {
  const directory = path.dirname(auditFile);
  if (!ensuredAuditDirs.has(directory)) {
    await mkdirExactMode(directory, { mode: 0o750, recursive: true });
    rememberAuditDir(directory);
  }
  const line = `${JSON.stringify(record)}\n`;
  const appendSync = () => {
    const current = orNullWhenAbsentSync(() => statSync(auditFile));
    if (current && current.size >= MAX_AUDIT_BYTES) {
      rmSync(`${auditFile}.1`, { force: true });
      renameSync(auditFile, `${auditFile}.1`);
    }
    const fd = openSync(auditFile, 'a', 0o640);
    try {
      writeSync(fd, line);
    } finally {
      closeSync(fd);
    }
  };
  try {
    appendSync();
  } catch (error: unknown) {
    if (!isMissing(error)) throw error;
    ensuredAuditDirs.delete(directory);
    await mkdirExactMode(directory, { mode: 0o750, recursive: true });
    rememberAuditDir(directory);
    appendSync();
  }
}

/**
 * What the door knows about one arriving request once it has answered it.
 *
 * The fields it cannot know are `null` rather than invented: an envelope the door refused has no request
 * id, no caller and no operation. `refusal` names why, so a request refused at the door and one answered
 * by the owner are one field apart.
 */
export type DeclaredIngressOutcome = {
  requestId: string | null;
  caller: string | null;
  operation: string | null;
  httpStatus: number;
  durationMs: number;
  refusal: 'oversized' | 'malformed-envelope' | null;
};

/**
 * Each Wire service owns one listener and exactly one declared ingress route. The envelope is read by the
 * Wire client's `createServiceIngress` from the service's own descriptor; this listener only carries the
 * bytes to it and bounds them first.
 */
type DeclaredHttpIngress = {
  path: string;
  maxBytes: number;
  timeoutMs: number;
  descriptor: ServiceDescriptor;
  audit?: (outcome: DeclaredIngressOutcome) => void | Promise<void>;
};

/** The owner's request, as the helper built it, noted for the audit of the call it carried. */
type CallNote = { caller: string; operation: string; id: string };

export function createDeclaredHttpServer(input: {
  ingress: DeclaredHttpIngress;
  ownerHandler: (request: Request) => Response | Promise<Response>;
}) {
  const { ingress, ownerHandler } = input;
  const notes = new AsyncLocalStorage<{ call: CallNote | null }>();
  const door = createServiceIngress({
    descriptor: ingress.descriptor,
    handler: (forwarded) => {
      const delivered = serviceCaller({ req: forwarded });
      const note = notes.getStore();
      if (delivered && note)
        note.call = {
          caller: delivered.caller,
          operation: delivered.operation,
          id: delivered.id,
        };
      return ownerHandler(forwarded);
    },
  });
  const sockets = new Set<Socket>();
  const controllers = new Set<AbortController>();
  const pending = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  const server = createHttpServer((request, response) => {
    if (closing) {
      response.writeHead(503).end();
      return;
    }
    if (request.method !== 'POST' || request.url !== ingress.path) {
      response.writeHead(request.method === 'POST' ? 404 : 405).end();
      return;
    }
    const controller = new AbortController();
    controllers.add(controller);
    request.once('aborted', () => controller.abort());
    response.once('close', () => controller.abort());
    const task = (async () => {
      const startedAt = performance.now();
      const note: { call: CallNote | null } = { call: null };
      const record = async (
        httpStatus: number,
        refusal: DeclaredIngressOutcome['refusal'],
      ) =>
        ingress.audit?.({
          requestId: note.call?.id ?? null,
          caller: note.call?.caller ?? null,
          operation: note.call?.operation ?? null,
          httpStatus,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          refusal,
        });
      try {
        let bytes = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          const encoded = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += encoded.byteLength;
          if (bytes > ingress.maxBytes) {
            await record(413, 'oversized');
            response.writeHead(413).end();
            return;
          }
          chunks.push(encoded);
        }
        /*
         * A stream has no deadline of its own here. The unary timeout is the right
         * bound for a read that has a last byte; applying it to a subscription would
         * have cut every one of them off at thirty seconds, and the subscription's
         * lifetime and heartbeat are declared in the contract where its reader can
         * see them.
         */
        let deadline: ReturnType<typeof setTimeout> | null = setTimeout(
          () => controller.abort(),
          ingress.timeoutMs,
        );
        const clearDeadline = () => {
          if (deadline !== null) clearTimeout(deadline);
          deadline = null;
        };
        try {
          const owner = await notes.run(note, () =>
            door(
              new Request(`http://ingress.invalid${ingress.path}`, {
                method: 'POST',
                body: Buffer.concat(chunks),
                signal: controller.signal,
              }),
            ),
          );
          await record(
            owner.status,
            note.call === null && owner.status === 400 ? 'malformed-envelope' : null,
          );
          const streaming =
            owner.body !== null &&
            (owner.headers.get('content-type') ?? '').startsWith('text/event-stream');
          if (!streaming) {
            const body = Buffer.from(await owner.arrayBuffer());
            response
              .writeHead(owner.status, Object.fromEntries(owner.headers.entries()))
              .end(body);
            return;
          }
          /*
           * Written through rather than collected. The buffered path was the whole
           * of this handler, and it turns a subscription into a fifteen-minute wait
           * followed by every frame at once — which is not a slow stream, it is no
           * stream at all. The deadline is cleared here because from this point the
           * contract's lifetime owns the end.
           */
          clearDeadline();
          response.writeHead(owner.status, Object.fromEntries(owner.headers.entries()));
          const reader = owner.body?.getReader();
          try {
            while (reader) {
              const chunk = await reader.read();
              if (chunk.done) break;
              if (!response.write(Buffer.from(chunk.value)))
                await new Promise<void>((resolve) => {
                  const resume = () => {
                    response.off('drain', resume);
                    response.off('close', resume);
                    controller.signal.removeEventListener('abort', resume);
                    resolve();
                  };
                  response.once('drain', resume);
                  response.once('close', resume);
                  controller.signal.addEventListener('abort', resume, { once: true });
                  if (controller.signal.aborted || response.destroyed) resume();
                });
              controller.signal.throwIfAborted();
            }
          } finally {
            // tolerates: a reader that is already closed; cancelling it has nothing left to do.
            await reader?.cancel().catch(() => undefined);
            response.end();
          }
        } catch {
          if (!response.headersSent) response.writeHead(400).end();
          else response.end();
        } finally {
          clearDeadline();
        }
      } catch {
        if (!response.destroyed) response.end();
      } finally {
        controllers.delete(controller);
      }
    })();
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return {
    server,
    /** Requests this ingress has admitted and not yet finished, streams included. */
    inFlight: () => pending.size,
    close: () => {
      if (closing) return closing;
      // Cancel owned work before waiting for listener close: disconnected clients
      // alone do not stop subprocesses or writes still held by their handlers.
      for (const controller of controllers) controller.abort();
      closing = (async () => {
        await new Promise<void>((resolve, reject) => {
          // Bun's closeAllConnections does not end active SSE responses.
          const forced = setTimeout(() => {
            for (const socket of sockets) socket.destroy();
          }, 250);
          server.close((error) => {
            clearTimeout(forced);
            // Startup cleanup also closes listeners that never reached listen().
            if (error && !('code' in error && error.code === 'ERR_SERVER_NOT_RUNNING'))
              reject(error);
            else resolve();
          });
        });
        await Promise.all(pending);
      })();
      return closing;
    },
  };
}
