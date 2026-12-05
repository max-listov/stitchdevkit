import { readlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { observeProcessInstance, probeProcessOwner } from 'stitchkit/process';
import { canonicalDigest, canonicalJson } from '../../../src/index.ts';
import {
  type Pm2PredecessorResources,
  Pm2PredecessorResourcesSchema,
  type Pm2ResourceClosure,
  Pm2ResourceClosureSchema,
  Pm2ResourceContentSchema,
  ResourceMemberSchema,
  ResourcePidSchema,
  type ResourceProcess,
  refusePm2Resource,
} from './pm2-resource-contract.ts';
import {
  liveResourceForest,
  ResourceForestChanged,
  type ResourceProcessReaders,
  readResourceMember,
  resourceProcessTable,
} from './pm2-resource-processes.ts';
import {
  assertResourceScopeIdentity,
  captureResourceScope,
  type ResourceScopeSnapshot,
  resourceScopeSnapshot,
} from './pm2-resource-scope.ts';
import {
  type ResourceSocketReaders,
  resourceListeningSockets,
  resourceMemberSockets,
} from './pm2-resource-sockets.ts';

/** Fault injection replaces kernel readers only in tests; no operator can select it. */
interface ResourceReaders extends ResourceProcessReaders, ResourceSocketReaders {
  observe?: typeof observeProcessInstance;
  probe?: typeof probeProcessOwner;
  captureScope?: typeof captureResourceScope;
  scopeSnapshot?: typeof resourceScopeSnapshot;
  scopeIdentity?: typeof assertResourceScopeIdentity;
}
const CAPTURE_ATTEMPTS = 8;
const CAPTURE_RETRY_MS = 250;
const REPORTED_MEMBERS = 16;

function assertLinux() {
  if (process.platform !== 'linux') refusePm2Resource('platform-unsupported');
}
async function nativeMember(record: ResourceProcess, readers: ResourceReaders) {
  const observed = await (readers.observe ?? observeProcessInstance)(record.pid);
  if (observed.state !== 'observed')
    refusePm2Resource('epoch-unavailable', observed.cause);
  const member = ResourceMemberSchema.parse({
    pid: record.pid,
    instance: observed.instance,
  });
  const owner = await (readers.probe ?? probeProcessOwner)(record.pid, member.instance);
  if (
    owner.identity !== 'matched' ||
    owner.liveness !== 'alive' ||
    member.instance.startId !== record.startId
  )
    refusePm2Resource('epoch-changed', owner.cause);
  return member;
}
function changedRecords(before: ResourceProcess[], after: ResourceProcess[]) {
  const key = (record: ResourceProcess) =>
    canonicalJson({
      pid: record.pid,
      startId: record.startId,
      parentPid: record.parentPid,
      processGroupId: record.processGroupId,
      sessionId: record.sessionId,
      exited: record.exited,
    });
  const left = new Set(before.map(key));
  const right = new Set(after.map(key));
  return [
    ...before.filter((record) => !right.has(key(record))),
    ...after.filter((record) => !left.has(key(record))),
  ];
}
/**
 * Retryable pre-stop census mismatch during initial predecessor capture: a short-lived foreign
 * helper (such as PM2 7.1+ SysMetrics `df`/`mount` probes) may appear in the inherited cgroup
 * between baseline creation and census, while the frozen `foreign` baseline never widens.
 */
class ScopeUnknownMembersChanged extends Error {
  constructor(readonly refusalMessage: string) {
    super(refusalMessage);
  }
}

function unknownScopeMembersMessage(
  snapshot: Pick<ResourceScopeSnapshot, 'listedPids' | 'records'>,
  allowed: ReadonlyMap<number, string>,
): string | null {
  const unknown: string[] = [];
  for (const pid of snapshot.listedPids) {
    const record = snapshot.records.find((one) => one.pid === pid);
    if (!record) unknown.push(`${pid} (gone)`);
    else if (allowed.get(pid) !== record.startId)
      unknown.push(`${pid} (${record.command})`);
  }
  if (unknown.length === 0) return null;
  const named = unknown.slice(0, REPORTED_MEMBERS);
  if (unknown.length > REPORTED_MEMBERS)
    named.push(`${unknown.length - REPORTED_MEMBERS} more`);
  return `cgroup-unknown-member: ${named.join(', ')}`;
}

/**
 * Refuses a scope that holds a process none of `allowed` names, and names those processes: a
 * member nobody can name is a refusal nobody can act on. A listed PID whose record is already gone
 * is still an unproven birth and is named so; it cannot be silently skipped.
 */
function refuseUnknownScopeMembers(
  snapshot: Pick<ResourceScopeSnapshot, 'listedPids' | 'records'>,
  allowed: ReadonlyMap<number, string>,
): void {
  const refusal = unknownScopeMembersMessage(snapshot, allowed);
  if (refusal !== null) refusePm2Resource(refusal);
}

function assertScopeInventory(
  snapshot: ResourceScopeSnapshot,
  owned: ResourceProcess[],
  baseline: ResourceProcess[],
) {
  const allowed = new Map(
    [...owned, ...baseline].map((record) => [record.pid, record.startId]),
  );
  const refusal = unknownScopeMembersMessage(snapshot, allowed);
  if (refusal !== null) throw new ScopeUnknownMembersChanged(refusal);
  if (
    owned.some(
      (record) =>
        !snapshot.records.some(
          (one) => one.pid === record.pid && one.startId === record.startId,
        ),
    )
  )
    throw new ResourceForestChanged(owned);
}

/** Capture an exclusive current forest and one frozen foreign baseline in its inherited cgroup. */
export async function capturePm2PredecessorResources(
  pid: number,
  readers: ResourceReaders = {},
): Promise<Pm2PredecessorResources> {
  assertLinux();
  ResourcePidSchema.parse(pid);
  const initial = await resourceProcessTable(readers);
  const firstOwned = liveResourceForest(initial, pid);
  const scope = await (readers.captureScope ?? captureResourceScope)(pid);
  const initialOwned = liveResourceForest(scope.records, pid);
  const initialPids = new Set(
    [...firstOwned, ...initialOwned].map((record) => record.pid),
  );
  const initialEpochs = new Map(initial.map((record) => [record.pid, record.startId]));
  const foreign = scope.records.filter(
    (record) =>
      !initialPids.has(record.pid) && initialEpochs.get(record.pid) === record.startId,
  );
  const changed = new Map<string, ResourceProcess>();
  for (let attempt = 1; ; attempt++) {
    try {
      return await captureOnce(pid, readers, scope, foreign);
    } catch (error) {
      if (error instanceof ScopeUnknownMembersChanged) {
        if (attempt === CAPTURE_ATTEMPTS) refusePm2Resource(error.refusalMessage);
        // sleeps: allow a short-lived foreign scope child to exit before re-checking the frozen baseline.
        await delay(CAPTURE_RETRY_MS);
        continue;
      }
      if (!(error instanceof ResourceForestChanged)) throw error;
      for (const record of error.changed)
        changed.set(`${record.pid}:${record.startId}`, record);
      if (attempt === CAPTURE_ATTEMPTS) {
        const members = [...changed.values()];
        const named = members
          .slice(0, REPORTED_MEMBERS)
          .map((record) => `${record.pid} (${record.command})`);
        if (members.length > REPORTED_MEMBERS)
          named.push(`${members.length - REPORTED_MEMBERS} more`);
        refusePm2Resource(`group-unstable: ${named.join(', ')}`, error);
      }
      // sleeps: allow a short-lived owned child to finish before the next bounded capture.
      await delay(CAPTURE_RETRY_MS);
    }
  }
}
async function captureOnce(
  pid: number,
  readers: ResourceReaders,
  scope: ResourceScopeSnapshot,
  foreign: ResourceProcess[],
): Promise<Pm2PredecessorResources> {
  const [records, ownNetwork, leaderNetwork] = await Promise.all([
    resourceProcessTable(readers),
    readlink('/proc/self/ns/net'),
    readlink(`/proc/${pid}/ns/net`),
  ]);
  if (ownNetwork !== leaderNetwork) refusePm2Resource('network-namespace-mismatch');
  const owned = liveResourceForest(records, pid);
  for (const record of owned)
    if (
      (await readResourceMember(record, pid, readers, () =>
        readlink(`/proc/${record.pid}/ns/net`),
      )) !== ownNetwork
    )
      refusePm2Resource('network-namespace-mismatch');
  const members = await Promise.all(
    owned.map((record) =>
      readResourceMember(record, pid, readers, () => nativeMember(record, readers)),
    ),
  );
  const leader = members.find((member) => member.pid === pid);
  if (!leader) refusePm2Resource('leader-unavailable');
  const [memberInodes, listeners] = await Promise.all([
    Promise.all(
      owned.map((record) =>
        readResourceMember(record, pid, readers, () =>
          resourceMemberSockets(record.pid, readers),
        ),
      ),
    ),
    resourceListeningSockets(readers),
  ]);
  const sockets = new Set(memberInodes.flat());
  const fresh = liveResourceForest(await resourceProcessTable(readers), pid);
  const moved = changedRecords(owned, fresh);
  if (moved.some((record) => record.pid === pid))
    refusePm2Resource('group-changed-during-capture');
  if (moved.length) throw new ResourceForestChanged(moved);
  await nativeMember(
    fresh.find((record) => record.pid === pid) ?? refusePm2Resource('leader-unavailable'),
    readers,
  );
  const census = await (readers.scopeSnapshot ?? resourceScopeSnapshot)(scope.identity);
  assertScopeInventory(census, owned, foreign);
  const groups = [
    ...new Map(
      owned.map((record) => [
        record.processGroupId,
        { processGroupId: record.processGroupId, sessionId: record.sessionId },
      ]),
    ).values(),
  ].sort((a, b) => a.processGroupId - b.processGroupId);
  const content = Pm2ResourceContentSchema.parse({
    schema: 'pm2-predecessor-resources/v2',
    leader,
    processGroupId: pid,
    networkNamespace: ownNetwork,
    members,
    topology: owned,
    groups,
    scope: scope.identity,
    foreignMembers: foreign.map((record) => ({
      pid: record.pid,
      instance: { ...leader.instance, startId: record.startId },
    })),
    listeners: listeners
      .filter((listener) => sockets.has(listener.inode))
      .sort((a, b) => a.port - b.port || a.inode.localeCompare(b.inode)),
    capturedAt: new Date().toISOString(),
  });
  return Pm2PredecessorResourcesSchema.parse({
    ...content,
    digest: canonicalDigest(content),
  });
}
function assertGroupGone(group: number) {
  try {
    process.kill(-group, 0);
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ESRCH') return;
    refusePm2Resource('group-unavailable', cause);
  }
  refusePm2Resource('group-still-present');
}
async function assertCapturedGone(
  proof: Pm2PredecessorResources,
  readers: ResourceReaders,
) {
  if ((await readlink('/proc/self/ns/net')) !== proof.networkNamespace)
    refusePm2Resource('network-namespace-mismatch');
  for (const member of [
    proof.leader,
    ...proof.members.filter((one) => one.pid !== proof.leader.pid),
  ]) {
    const owner = await (readers.probe ?? probeProcessOwner)(member.pid, member.instance);
    const kind = member.pid === proof.leader.pid ? 'leader' : 'member';
    if (owner.identity !== 'pid-gone' || owner.liveness !== 'gone')
      refusePm2Resource(
        `${kind}-${owner.identity === 'matched' ? 'still-present' : 'epoch-unproven'}`,
        owner.cause,
      );
  }
  await (readers.scopeIdentity ?? assertResourceScopeIdentity)(proof.scope);
  const records = await resourceProcessTable(readers);
  for (const group of proof.groups) {
    if (records.some((record) => record.processGroupId === group.processGroupId))
      refusePm2Resource('group-still-present');
    assertGroupGone(group.processGroupId);
  }
  const listeners = await resourceListeningSockets(readers);
  if (
    listeners.some((listener) =>
      proof.listeners.some((captured) => captured.inode === listener.inode),
    )
  )
    refusePm2Resource('listener-still-present');
  for (const group of proof.groups) assertGroupGone(group.processGroupId);
}

/** Mint the zero point before SQL or successor start; every new remaining lifetime refuses. */
export async function assertPm2PredecessorResourcesReleased(
  input: Pm2PredecessorResources,
  readers: ResourceReaders = {},
  ownerDigest?: string,
  successor?: { pid: number; instance: Pm2PredecessorResources['leader']['instance'] },
): Promise<Pm2ResourceClosure> {
  assertLinux();
  const proof = Pm2PredecessorResourcesSchema.parse(input);
  await assertCapturedGone(proof, readers);
  if (successor) {
    const owner = await (readers.probe ?? probeProcessOwner)(
      successor.pid,
      successor.instance,
    );
    if (
      owner.identity !== 'matched' ||
      owner.liveness !== 'alive' ||
      proof.members.some((member) => member.pid === successor.pid) ||
      proof.foreignMembers.some((member) => member.pid === successor.pid) ||
      successor.instance.bootId !== proof.leader.instance.bootId ||
      successor.instance.namespace !== proof.leader.instance.namespace ||
      BigInt(successor.instance.startId) <= BigInt(proof.leader.instance.startId)
    )
      refusePm2Resource('successor-unproven', owner.cause);
  }
  for (let read = 0; read < 2; read++) {
    const scope = await (readers.scopeSnapshot ?? resourceScopeSnapshot)(proof.scope);
    const foreign = new Map(
      proof.foreignMembers.map((member) => [member.pid, member.instance.startId]),
    );
    if (successor) foreign.set(successor.pid, successor.instance.startId);
    refuseUnknownScopeMembers(scope, foreign);
  }
  await assertCapturedGone(proof, readers);
  const content = {
    schema: 'pm2-predecessor-resources-released/v2',
    proofDigest: proof.digest,
    ownerDigest: ownerDigest ?? proof.digest,
    observedAt: new Date().toISOString(),
    leaderGone: true,
    groupGone: true,
    membersRemaining: 0,
    listenersRemaining: 0,
    scopeUnknownRemaining: 0,
    admittedSuccessors: successor ? [successor] : [],
  };
  return Pm2ResourceClosureSchema.parse({ ...content, digest: canonicalDigest(content) });
}

/** A persisted owner checkpoint proves the earlier zero point; new successor births cannot revive it. */
export async function assertPm2PredecessorResourcesStillReleased(
  input: Pm2PredecessorResources,
  released: Pm2ResourceClosure,
  ownerDigest: string,
  readers: ResourceReaders = {},
) {
  assertLinux();
  const proof = Pm2PredecessorResourcesSchema.parse(input);
  const closure = Pm2ResourceClosureSchema.parse(released);
  if (
    closure.proofDigest !== proof.digest ||
    closure.ownerDigest !== ownerDigest ||
    closure.observedAt < proof.capturedAt
  )
    refusePm2Resource('closure-owner-mismatch');
  await assertCapturedGone(proof, readers);
}
