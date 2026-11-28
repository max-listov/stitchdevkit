import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { NodeRouteLoggingOwnership } from '../src/contract/route-logging.ts';
import type { ExtraLogDeclaration } from '../src/epochs/baseline-contract.ts';
import { nodeOwnedRouteLogs, type OwnedRouteLog } from '../src/epochs/log-files.ts';
import type { ResetHost } from '../src/epochs/reset-host.ts';
import type { Pm2Read } from '../src/epochs/resources.ts';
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

/** A temporary node: one deployment with PM2 files, a node-owned route with a rotation, and neighbours. */
export interface EpochHost {
  root: string;
  nodeStateRoot: string;
  runtimeRoot: string;
  logDirectory: string;
  subject: EpochSubject;
  routeLogs: OwnedRouteLog[];
  ownership: NodeRouteLoggingOwnership;
  sharedSecurityFile: string;
  /** What `readPm2` reports; a test changes it to simulate a restart or a replaced process. */
  pm2: { restarts: number; status: string; uptime: number };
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
    pm2Targets: [{ id: 'api', processName: 'sample-api' }],
    systemdTargets: [],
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

  const pm2 = {
    restarts: 2,
    status: 'online',
    uptime: Date.parse('2026-10-04T00:00:00.000Z'),
  };
  const out = path.join(logDirectory, 'api-out.log');
  const error = path.join(logDirectory, 'api-error.log');
  const combined = path.join(logDirectory, 'api-combined.log');
  await writeLog(out, 'out line\n');
  await writeLog(error, 'error line\n');
  await writeLog(combined, 'combined line\n');
  await writeLog(path.join(logDirectory, 'api-out__2026-09-30.log'), 'old out\n');
  await writeLog(path.join(logDirectory, 'api-error__2026-09-30.log'), 'old error\n');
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
    pm2,
    extraLogs,
    file: (...segments) => path.join(logDirectory, ...segments),
    host: () => ({
      subject,
      routeLogs,
      extraLogs: fixture.extraLogs,
      protectedPaths: [ownership.securityAccessFile],
      readPm2: async (): Promise<Pm2Read> => ({
        status: 'ok',
        rejectedNames: [],
        processes: [
          {
            name: 'sample-api',
            pm_id: 0,
            pid: 4242,
            monit: { memory: 1_048_576, cpu: 3 },
            pm2_env: {
              status: pm2.status,
              restart_time: pm2.restarts,
              pm_uptime: pm2.uptime,
              pm_out_log_path: out,
              pm_err_log_path: error,
              pm_log_path: combined,
              DEVKIT_RELEASE_SHA: subject.releaseSha,
            },
          },
        ],
      }),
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
