import type { Server as HttpServer } from 'node:http';
import type { Server } from 'node:net';
import path from 'node:path';
import { createHandler } from 'stitchkit/server';
import { consumerUpdateResidentIntegration } from '../../consumer-update/resident-integration.ts';
import { type HostAppsProfile, readHostAppsProfile } from '../../host-apps/profile.ts';
import { createLogSubscriptions } from '../../log-follow/subscriptions.ts';
import { createInstalledRuntimeOwner } from '../../runtime/owner/installed-owner.ts';
import type { RuntimeOwner } from '../../runtime/owner/owner.ts';
import { RUNTIME_OWNER_DESCRIPTOR } from '../../runtime/owner/owner-descriptor.ts';
import {
  RUNTIME_OWNER_INGRESS_PATH,
  RUNTIME_OWNER_MAX_INGRESS_BYTES,
  RUNTIME_OWNER_TIMEOUT_MS,
} from '../../runtime/owner/owner-policy.ts';
import {
  type RuntimeOwnerAccess,
  runtimeOwnerService,
} from '../../runtime/owner/owner-service.ts';
import type { RoleControlOptions } from '../dev-stands/role-control.ts';
import { NodeObservationAuditRecordSchema } from '../observation/audit.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../observation/descriptor.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_MAX_INGRESS_BYTES,
  NODE_OBSERVATION_TIMEOUT_MS,
  WORKTREE_OBSERVATION_CLOSE_MS,
} from '../observation/policy.ts';
import { startNodeReleaseWakeup } from '../release/wakeup.ts';
import {
  createWorktreeObservationService,
  type WorktreeObservationService,
} from '../worktree/observation-service.ts';
import { createWorktreeGit } from '../worktree/read.ts';
import { residentDeclaredHttp } from './declared-http.ts';
import { residentNodeObservationService } from './node-observation-service.ts';
import { runtimeOwnerAccessFor } from './node-read-access.ts';
import type { ResidentNodeReadHandlers } from './node-read-dispatch.ts';
import { installedNodeReadHandlers } from './node-read-handlers.ts';
import {
  appendResidentReadAudit,
  createDeclaredHttpServer,
  type DeclaredIngressOutcome,
} from './node-read-ingress.ts';
import { listenLocalReadSocket } from './node-read-local-socket.ts';
import { createResidentNodeReadProcessor } from './node-read-processor.ts';
import { residentSocketPaths } from './node-read-sockets.ts';
import { createResidentSocketOwnership } from './socket-ownership.ts';

export async function startResidentNodeReadService(
  input: {
    profileFile?: string;
    socketPath?: string;
    httpSocketPath?: string;
    runtimeOwnerSocketPath?: string;
    consumerUpdateAuthoritySocketPath?: string;
    auditFile?: string;
    declaredAuditFile?: string;
    handlers?: ResidentNodeReadHandlers;
    /**
     * The subscription half of the service, injectable for the same reason the
     * read handlers are: a test drives it without a real tree, and a staged node
     * without a profile still starts.
     */
    worktree?: WorktreeObservationService;
    /** Runtime owner seam; production composes it from the root-owned node profile. */
    runtimeOwner?: RuntimeOwner;
    runtimeAccess?: RuntimeOwnerAccess;
    consumerUpdateAuthority?: Parameters<
      typeof consumerUpdateResidentIntegration
    >[0]['authority'];
    devStandSystemdUnitDir?: string | null;
    devStandRoleOptions?: RoleControlOptions;
  } = {},
): Promise<{
  server: Server;
  httpServer: HttpServer;
  runtimeOwnerHttpServer: HttpServer | null;
  consumerUpdateAuthorityHttpServer: HttpServer | null;
  socketPath: string;
  httpSocketPath: string;
  runtimeOwnerSocketPath: string;
  consumerUpdateAuthoritySocketPath: string | null;
  socketLost: Promise<string>;
  /** What each socket is still answering; read by a shutdown that overran. */
  inFlight: () => {
    residentRead: number;
    nodeObservation: number;
    runtimeOwner: number;
    consumerUpdateAuthority: number;
  };
  close: () => Promise<void>;
}> {
  const {
    socketPath,
    httpSocketPath,
    runtimeOwnerSocketPath,
    consumerUpdateAuthoritySocketPath,
  } = residentSocketPaths(input);
  let handlers: ResidentNodeReadHandlers;
  // Local and declared reads share the resident's lifetime, including queued flocks.
  const lifetime = new AbortController();
  const socketOwnership = createResidentSocketOwnership();
  let profile: HostAppsProfile | null = null;
  let installedClose: (() => Promise<void>) | null = null;
  let logSlice:
    | Awaited<ReturnType<typeof installedNodeReadHandlers>>['logSlice']
    | undefined;
  let newsFailed: Promise<Error> = new Promise(() => {});
  let auditFile: string;
  let declaredAuditFile: string;
  if (input.handlers) {
    handlers = input.handlers;
    auditFile = input.auditFile ?? path.join(path.dirname(socketPath), 'audit.jsonl');
    declaredAuditFile =
      input.declaredAuditFile ?? path.join(path.dirname(httpSocketPath), 'audit.jsonl');
  } else {
    const installed = await installedNodeReadHandlers({
      profileFile: input.profileFile,
      lifetime: lifetime.signal,
      ...(input.devStandSystemdUnitDir !== undefined
        ? { devStandSystemdUnitDir: input.devStandSystemdUnitDir }
        : {}),
      ...(input.devStandRoleOptions
        ? { devStandRoleOptions: input.devStandRoleOptions }
        : {}),
    });
    handlers = installed.handlers;
    profile = installed.profile;
    installedClose = installed.close;
    logSlice = installed.logSlice;
    newsFailed = installed.newsFailed;
    auditFile =
      input.auditFile ?? path.join(profile.stateRoot, 'resident-read', 'audit.jsonl');
    declaredAuditFile =
      input.declaredAuditFile ??
      path.join(profile.stateRoot, 'declared-read', 'audit.jsonl');
  }
  let serving = false;
  const processRequest = createResidentNodeReadProcessor({
    handlers,
    ready: () => serving,
    ...(profile ? { catalogFile: path.join(profile.stateRoot, 'catalog.json') } : {}),
    audit: (record) => appendResidentReadAudit(auditFile, record),
  });
  // Subscriptions bypass unary replay and byte budgets; roots are read per subscription.
  const worktree =
    input.worktree ??
    createWorktreeObservationService({
      declaredRoots: async () =>
        // tolerates: a profile that cannot be read; it declares no observable roots, so nothing extra is exposed.
        (await readHostAppsProfile({}).catch(() => null))?.observableWorktreeRoots ?? [],
      git: (root, signal) => createWorktreeGit(root, signal),
      lifetimeMs: WORKTREE_OBSERVATION_CLOSE_MS,
    });
  /* One bound for the node: the log of a target and the log of an application cost it the same. */
  const logSubscriptions = createLogSubscriptions();
  const runtimeOwner =
    input.runtimeOwner ??
    (profile?.runtimeOwnerService
      ? await createInstalledRuntimeOwner({
          profile,
          logSubscriptions,
          ...(input.profileFile ? { profileFile: input.profileFile } : {}),
          ...(input.devStandSystemdUnitDir !== undefined
            ? { devStandSystemdUnitDir: input.devStandSystemdUnitDir }
            : {}),
          loadJobs: async () =>
            (await readHostAppsProfile({ profileFile: input.profileFile })).jobs ?? [],
        })
      : null);
  const runtimeAccess = input.runtimeAccess ?? runtimeOwnerAccessFor(profile);
  const consumerUpdates = consumerUpdateResidentIntegration({
    profile,
    profileFile: input.profileFile,
    authority: input.consumerUpdateAuthority,
  });
  const ownerHandler = createHandler({
    services: [
      residentNodeObservationService({
        processRequest,
        worktree,
        logs: logSubscriptions,
        logSlice,
      }),
      ...(runtimeOwner ? [runtimeOwnerService(runtimeOwner, runtimeAccess)] : []),
      ...(consumerUpdates.service ? [consumerUpdates.service] : []),
    ],
  });
  const local = await listenLocalReadSocket({
    socketPath,
    ownership: socketOwnership,
    processRequest,
  });
  const server = local.server;
  const closeResident = async () => {
    lifetime.abort();
    await local.close();
  };
  /* Every call a declared door carries, refused or answered, with its operation and status. */
  const declaredAudit = (outcome: DeclaredIngressOutcome) =>
    appendResidentReadAudit(
      declaredAuditFile,
      NodeObservationAuditRecordSchema.parse({
        schema: 'node-observation-audit/v1',
        ...outcome,
        recordedAt: new Date().toISOString(),
      }),
    );
  const httpIngress = createDeclaredHttpServer({
    ingress: {
      path: NODE_OBSERVATION_INGRESS_PATH,
      maxBytes: NODE_OBSERVATION_MAX_INGRESS_BYTES,
      timeoutMs: NODE_OBSERVATION_TIMEOUT_MS,
      descriptor: NODE_OBSERVATION_DESCRIPTOR,
      audit: declaredAudit,
    },
    ownerHandler,
  });
  const httpServer = httpIngress.server;
  const runtimeOwnerIngress = runtimeOwner
    ? createDeclaredHttpServer({
        ingress: {
          path: RUNTIME_OWNER_INGRESS_PATH,
          maxBytes: RUNTIME_OWNER_MAX_INGRESS_BYTES,
          timeoutMs: RUNTIME_OWNER_TIMEOUT_MS,
          descriptor: RUNTIME_OWNER_DESCRIPTOR,
        },
        ownerHandler,
      })
    : null;
  const runtimeOwnerHttpServer = runtimeOwnerIngress?.server ?? null;
  const consumerUpdateAuthorityIngress = consumerUpdates.ingress
    ? createDeclaredHttpServer({
        ingress: { ...consumerUpdates.ingress, audit: declaredAudit },
        ownerHandler,
      })
    : null;
  const localSocketDir = path.dirname(socketPath);
  const declaredHttp = residentDeclaredHttp({
    ownership: socketOwnership,
    bindings: [
      {
        ingress: httpIngress,
        file: httpSocketPath,
        label: 'node-read-http',
        privateParent: path.dirname(httpSocketPath) !== localSocketDir,
      },
      ...(runtimeOwnerIngress
        ? [
            {
              ingress: runtimeOwnerIngress,
              file: runtimeOwnerSocketPath,
              label: 'runtime-owner-http',
              privateParent: path.dirname(runtimeOwnerSocketPath) !== localSocketDir,
            },
          ]
        : []),
      ...(consumerUpdateAuthorityIngress
        ? [
            {
              ingress: consumerUpdateAuthorityIngress,
              file: consumerUpdateAuthoritySocketPath,
              label: 'consumer-update-authority-http',
              privateParent:
                path.dirname(consumerUpdateAuthoritySocketPath) !== localSocketDir,
            },
          ]
        : []),
    ],
  });
  let wakeup: Awaited<ReturnType<typeof startNodeReleaseWakeup>> | null = null;
  const closeServices = async () => {
    lifetime.abort();
    logSubscriptions.close();
    const results = await Promise.allSettled([
      Promise.resolve().then(() => wakeup?.close()),
      Promise.resolve().then(() => worktree.close()),
      Promise.resolve().then(() => declaredHttp.close()),
      Promise.resolve().then(() => closeResident()),
      Promise.resolve().then(() => installedClose?.()),
    ]);
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(failures, 'resident-node-read-close-failed');
  };
  try {
    await declaredHttp.listen();
    if (profile) wakeup = await startNodeReleaseWakeup({ profile });
  } catch (error) {
    try {
      await closeServices();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'resident-node-read-start-failed');
    }
    throw error;
  }
  serving = true;
  let closing: Promise<void> | undefined;
  return {
    server,
    httpServer,
    runtimeOwnerHttpServer,
    consumerUpdateAuthorityHttpServer: consumerUpdateAuthorityIngress?.server ?? null,
    socketPath,
    httpSocketPath,
    runtimeOwnerSocketPath,
    consumerUpdateAuthoritySocketPath: consumerUpdateAuthorityIngress
      ? consumerUpdateAuthoritySocketPath
      : null,
    socketLost: wakeup
      ? Promise.race([
          socketOwnership.watch(),
          Promise.race([wakeup.failed, newsFailed]).then((error) => {
            console.error('node-release-wakeup-watch-failed:', error.message);
            return 'resident-required-socket-lost';
          }),
        ])
      : socketOwnership.watch(),
    inFlight: () => ({
      residentRead: local.inFlight(),
      nodeObservation: httpIngress.inFlight(),
      runtimeOwner: runtimeOwnerIngress?.inFlight() ?? 0,
      consumerUpdateAuthority: consumerUpdateAuthorityIngress?.inFlight() ?? 0,
    }),
    close: () => {
      if (closing) return closing;
      serving = false;
      socketOwnership.stop();
      closing = closeServices();
      return closing;
    },
  };
}
