import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { NodeRouteLoggingOwnership } from '../src/contract/route-logging.ts';
import type { ExtraLogDeclaration } from '../src/epochs/declaration-contract.ts';
import { nodeOwnedRouteLogs, type OwnedRouteLog } from '../src/epochs/log-files.ts';
import type { ResetHost } from '../src/epochs/reset-host.ts';
import type { EpochSubject } from '../src/epochs/subject.ts';
import {
  initializeOwnedLogGenerations,
  rotateOwnedRouteLog,
} from '../src/node/logs/log-generation-owner.ts';

export const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'sample-app',
  deploymentId: 'primary',
  environment: 'production',
};

const OWNER_UID = process.getuid?.() ?? 0;
const OWNER_GID = process.getgid?.() ?? 0;
const FILE_MODE = 0o640;
const LEDGER_CONFIG_DIGEST = 'a'.repeat(64);

/** A temporary node: one deployment with a systemd log file, a node-owned route with a rotation, and neighbours. */
export interface EpochHost {
  root: string;
  nodeStateRoot: string;
  runtimeRoot: string;
  logDirectory: string;
  subject: EpochSubject;
  routeLogs: OwnedRouteLog[];
  ownership: NodeRouteLoggingOwnership;
  sharedSecurityFile: string;
  extraLogs: ExtraLogDeclaration[];
  host: () => ResetHost;
  file: (...segments: string[]) => string;
}

async function writeLog(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  await chmod(file, FILE_MODE);
}

/** Every host this module hands out is removed after the test that asked for it. */
const tempRoot = temporaryRoots();

export async function createEpochHost(): Promise<EpochHost> {
  const root = await tempRoot('epochs-host-');
  const nodeStateRoot = path.join(root, 'node');
  const runtimeRoot = path.join(root, 'srv', 'sample-app');
  const logDirectory = path.join(runtimeRoot, 'state', 'logs');
  const ownership: NodeRouteLoggingOwnership = {
    schema: 'node-route-logging-owner/v1',
    nodeId: 'node-test',
    logRoot: path.join(root, 'route-logs'),
    securitySnippetFile: path.join(root, 'security.conf'),
    securitySnippetSha256: 'b'.repeat(64),
    securityAccessFile: path.join(root, 'route-logs', 'security-access.log'),
    accessFormat: 'combined',
    securityFormat: 'combined',
    retentionSeconds: 864_000,
    maxGenerations: 8,
    maxBytes: 1_048_576,
    writerUid: OWNER_UID,
    writerGid: OWNER_GID,
  };
  const subject: EpochSubject = {
    identity,
    runtimeRoot,
    releaseSha: 'c'.repeat(40),
    activatedAt: '2026-10-01T00:00:00.000Z',
    systemdTargets: [
      {
        id: 'api',
        unit: 'sample-api.service',
        log: { kind: 'file', relativePath: 'logs/api-out.log' },
      },
    ],
    unreadTargets: [],
    routes: [
      {
        id: 'web',
        domains: ['sample.test'],
        logging: {
          owner: 'node-owned',
          ordinary: { errorLevel: 'warn' },
          security: 'node-owned',
        },
      },
    ],
  };

  const out = path.join(logDirectory, 'api-out.log');
  await writeLog(out, 'out line\n');
  await writeLog(path.join(logDirectory, 'backend.jsonl'), '{"project":"file"}\n');
  await writeLog(path.join(logDirectory, 'api-out-neighbour.log'), 'not a rotation\n');
  await writeLog(path.join(logDirectory, 'web-access.log'), 'extra access\n');
  await writeLog(path.join(logDirectory, 'web-access.log.1'), 'extra rotation\n');
  await writeLog(path.join(logDirectory, 'web-access.log.2'), 'extra rotation two\n');
  await writeLog(path.join(logDirectory, 'foreign-vhost.access.log'), 'other vhost\n');

  const routeLogs = nodeOwnedRouteLogs({ subject, ownership, nodeStateRoot });
  for (const route of routeLogs) {
    await writeLog(route.source.file, `${route.source.kind} line\n`);
    const binding = {
      stateRoot: nodeStateRoot,
      source: route.source,
      configDigest: LEDGER_CONFIG_DIGEST,
    };
    await initializeOwnedLogGenerations(binding);
    if (route.source.kind === 'access')
      await rotateOwnedRouteLog({
        ...binding,
        logRoot: ownership.logRoot,
        reopen: async () => {},
        inspect: async (input) => ({
          schema: 'route-log-writer-receipt/v1',
          inventorySha256: input.inventorySha256,
          capturedAt: new Date().toISOString(),
          sources: [],
          status: 'verified',
          reasons: [],
        }),
      });
  }
  await writeLog(ownership.securityAccessFile, 'shared security line\n');

  const extraLogs: ExtraLogDeclaration[] = [
    {
      id: 'web-access',
      kind: 'nginx-access',
      path: path.join(logDirectory, 'web-access.log'),
      rotations: true,
    },
  ];

  const fixture: EpochHost = {
    root,
    nodeStateRoot,
    runtimeRoot,
    logDirectory,
    subject,
    routeLogs,
    ownership,
    sharedSecurityFile: ownership.securityAccessFile,
    extraLogs,
    file: (...segments) => path.join(logDirectory, ...segments),
    host: () => ({
      subject,
      routeLogs,
      extraLogs: fixture.extraLogs,
      protectedPaths: [ownership.securityAccessFile],
      inspectWriters: async (input) => ({
        schema: 'route-log-writer-receipt/v1',
        inventorySha256: input.inventorySha256,
        capturedAt: new Date().toISOString(),
        sources: [],
        status: 'verified',
        reasons: [],
      }),
    }),
  };
  return fixture;
}
