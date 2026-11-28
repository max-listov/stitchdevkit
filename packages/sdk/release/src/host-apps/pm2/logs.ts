import path from 'node:path';
import { canonicalDigest, canonicalJson } from '../../../../src/index.ts';
import type { HostAppRow } from '../contract.ts';
import { type HostAppsLogSlice, HostAppsLogSliceSchema } from '../contract-events.ts';
import {
  createHostAppsLogCursorStore,
  type HostAppsLogCursorState,
} from '../log-cursors.ts';
import { readHostAppsFileLog } from '../log-file-reader.ts';
import type { HostAppsReadOptions } from '../read-options.ts';
import { type Pm2HostProcess, pm2HostInstance } from './process.ts';

type Selection = { process: Pm2HostProcess; row: HostAppRow };
type Pm2FileBackend = Extract<HostAppsLogCursorState['backend'], { kind: 'pm2-files' }>;
function declarations(
  process: Pm2HostProcess,
): Array<{ source: 'stdout' | 'stderr'; file: string }> {
  const stdout = process.pm2_env.pm_out_log_path;
  const stderr = process.pm2_env.pm_err_log_path;
  const files: Array<{ source: 'stdout' | 'stderr'; file: string }> = [];
  if (stdout) files.push({ source: 'stdout', file: stdout });
  if (stderr && stderr !== stdout) files.push({ source: 'stderr', file: stderr });
  return files;
}
function sourceDigest(process: Pm2HostProcess): string {
  return canonicalDigest({
    name: process.name,
    instance: pm2HostInstance(process),
    files: declarations(process),
  });
}
export function pm2DeclaresFileLogs(process: Pm2HostProcess): boolean {
  return declarations(process).length > 0;
}

/** Both declared PM2 streams use the same cursor and complete-line reader as catalog logs. */
export function createPm2FileLogReader(input: { directory: string; now: () => Date }) {
  const store = createHostAppsLogCursorStore(input);
  const outcome = (status: 'unavailable' | 'gap', reason: string) =>
    HostAppsLogSliceSchema.parse({ schema: 'host-apps-log-slice/v1', status, reason });
  return async (
    request: Selection & {
      lines: number;
      cursor?: string;
      options: HostAppsReadOptions;
      fence: () => Promise<Selection | null>;
    },
  ): Promise<HostAppsLogSlice> => {
    request.options.signal?.throwIfAborted();
    const sourceSha256 = sourceDigest(request.process);
    let resumed: Pm2FileBackend | undefined;
    if (request.cursor) {
      const read = await store.read(request.cursor, request.options);
      if (read.status === 'expired')
        return HostAppsLogSliceSchema.parse({
          schema: 'host-apps-log-slice/v1',
          status: 'expired',
        });
      if (read.status === 'unavailable')
        return outcome('unavailable', 'cursor-unavailable');
      if (
        canonicalJson(read.state.identity) !== canonicalJson(request.row.identity) ||
        read.state.releaseSha !== request.row.releaseSha
      )
        return outcome('gap', 'identity-changed');
      if (
        read.state.sourceSha256 !== sourceSha256 ||
        read.state.backend.kind !== 'pm2-files'
      )
        return outcome('gap', 'source-changed');
      resumed = read.state.backend;
    }
    const sources = declarations(request.process);
    const order = resumed?.streams;
    if (order)
      sources.sort(
        (a, b) =>
          order.findIndex((entry) => entry.source === a.source) -
          order.findIndex((entry) => entry.source === b.source),
      );
    const cursors: Pm2FileBackend['streams'] = [];
    const values: string[] = [];
    const perSourceBytes = Math.floor((1_048_576 - request.lines * 9) / sources.length);
    for (const [index, source] of sources.entries()) {
      const limit =
        Math.floor(request.lines / sources.length) +
        (index < request.lines % sources.length ? 1 : 0);
      const previous = resumed?.streams.find((entry) => entry.source === source.source);
      const read = await readHostAppsFileLog({
        root: path.dirname(source.file),
        relativePath: path.basename(source.file),
        lines: limit,
        maxBytes: perSourceBytes,
        cursor: previous,
        options: request.options,
      });
      if (read.status === 'unavailable')
        return outcome('unavailable', 'source-unavailable');
      if (read.status === 'gap') return outcome('gap', read.reason);
      cursors.push({ source: source.source, ...read.cursor });
      values.push(...read.lines.map((line) => `[${source.source}] ${line}`));
    }
    const fenced = await request.fence();
    request.options.signal?.throwIfAborted();
    if (
      !fenced ||
      canonicalJson(fenced.row.identity) !== canonicalJson(request.row.identity) ||
      fenced.row.releaseSha !== request.row.releaseSha
    )
      return outcome('gap', 'identity-changed');
    if (sourceDigest(fenced.process) !== sourceSha256)
      return outcome('gap', 'source-changed');
    try {
      const cursor = await store.issue(
        {
          identity: request.row.identity,
          releaseSha: request.row.releaseSha,
          sourceSha256,
          backend: { kind: 'pm2-files', streams: cursors.reverse() },
        },
        request.options,
      );
      request.options.signal?.throwIfAborted();
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'ok',
        identity: request.row.identity,
        releaseSha: request.row.releaseSha,
        catalogRevision: 0,
        lines: values,
        byteLength: Buffer.byteLength(values.join('\n')),
        cursor,
      });
    } catch {
      request.options.signal?.throwIfAborted();
      return outcome('unavailable', 'cursor-unavailable');
    }
  };
}
