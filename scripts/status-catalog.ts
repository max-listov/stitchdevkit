import { HostAppsSnapshotOfAnyNodeSchema } from '../packages/sdk/release/src/host-apps/snapshot-v2.ts';
import { shellQuote } from '../packages/sdk/src/shell-quote.ts';
import {
  type FleetNode,
  type Line,
  type ReadCommand,
  readOnNode,
} from './status-line.ts';

const CATALOG_QUESTION = [
  'reader_pid=$(systemctl show stitchdevkit-node-read.service --property=MainPID --value)',
  'test "$reader_pid" -gt 0',
  'reader_executable=$(readlink /proc/"$reader_pid"/exe)',
  'expected_executable=$(readlink -e /usr/local/lib/stitchdevkit/apps/current/stitchdevkit-node)',
  'test -n "$reader_executable" && test "$reader_executable" = "$expected_executable"',
  '/usr/local/bin/apps list --json',
].join(' && ');

/** Installed CLI → resident process → real catalog, not a link or version claim. */
export async function readCatalogs(
  run: ReadCommand,
  nodes: readonly FleetNode[],
): Promise<Line> {
  const answers = await Promise.all(
    nodes.map(async (node): Promise<Line> => {
      const reply = await readOnNode(
        run,
        node,
        `timeout 8 sh -c ${shellQuote(CATALOG_QUESTION)}`,
      );
      if (reply.code !== 0)
        return {
          subject: node.label,
          state: reply.code === 255 ? 'unknown' : 'bad',
          detail: `${node.label}: catalog read exit=${reply.code}`,
        };
      let raw: unknown;
      try {
        raw = JSON.parse(reply.out);
      } catch {
        return {
          subject: node.label,
          state: 'bad',
          detail: `${node.label}: malformed catalog reply`,
        };
      }
      /* A node of an earlier release prints `v2`; the window reads both. */
      const parsed = HostAppsSnapshotOfAnyNodeSchema.safeParse(raw);
      if (!parsed.success || parsed.data.outcome !== 'ok')
        return {
          subject: node.label,
          state: 'bad',
          detail: `${node.label}: catalog unavailable`,
        };
      return {
        subject: node.label,
        state: 'ok',
        detail: `${node.label}: revision ${parsed.data.catalogRevision}, ${parsed.data.rows.length} targets`,
      };
    }),
  );
  return {
    subject: 'catalogs',
    state: answers.some((answer) => answer.state === 'bad')
      ? 'bad'
      : answers.length === 0 || answers.some((answer) => answer.state === 'unknown')
        ? 'unknown'
        : 'ok',
    detail: answers.length
      ? answers.map((answer) => answer.detail).join('; ')
      : 'no node to ask',
  };
}
