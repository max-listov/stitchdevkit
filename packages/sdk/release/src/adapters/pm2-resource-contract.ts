import { z } from 'zod';
import { canonicalDigestPure } from '../../../src/canonical-digest-pure.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ObservedProcessInstanceSchema } from '../process/process-instance-contract.ts';

export const ResourcePidSchema = z
  .number()
  .int()
  .positive()
  .max(2 ** 31 - 1);
export const ResourceDecimalSchema = z.string().regex(/^\d+$/);
export const ResourceMemberSchema = z.strictObject({
  pid: ResourcePidSchema,
  instance: ObservedProcessInstanceSchema.extend({ platform: z.literal('linux') }),
});
export const ResourceProcessSchema = z.strictObject({
  pid: ResourcePidSchema,
  parentPid: z.number().int().nonnegative(),
  processGroupId: z
    .number()
    .int()
    .nonnegative()
    .max(2 ** 31 - 1),
  sessionId: z
    .number()
    .int()
    .nonnegative()
    .max(2 ** 31 - 1),
  startId: ResourceDecimalSchema,
  command: z.string().max(64),
  exited: z.boolean(),
});
export type ResourceProcess = z.infer<typeof ResourceProcessSchema>;
export const ResourceScopeSchema = z.strictObject({
  path: z
    .string()
    .startsWith('/')
    .max(4096)
    .refine((value) => !value.split('/').some((part) => part === '.' || part === '..')),
  device: ResourceDecimalSchema,
  inode: ResourceDecimalSchema,
  cgroupNamespace: z.string().min(1),
  mountNamespace: z.string().min(1),
});
export type ResourceScope = z.infer<typeof ResourceScopeSchema>;
export const ResourceListenerSchema = z.strictObject({
  inode: ResourceDecimalSchema,
  port: z.number().int().min(1).max(65535),
});
export const Pm2ResourceContentSchema = z.strictObject({
  schema: z.literal('pm2-predecessor-resources/v2'),
  leader: ResourceMemberSchema,
  processGroupId: ResourcePidSchema,
  networkNamespace: z.string().min(1),
  members: z.array(ResourceMemberSchema).min(1).max(16384),
  topology: z.array(ResourceProcessSchema).min(1).max(16384),
  groups: z
    .array(
      z.strictObject({ processGroupId: ResourcePidSchema, sessionId: ResourcePidSchema }),
    )
    .min(1)
    .max(16384),
  scope: ResourceScopeSchema,
  foreignMembers: z.array(ResourceMemberSchema).max(16384),
  listeners: z.array(ResourceListenerSchema).max(16384),
  capturedAt: UtcInstantSchema,
});

/** A current forest plus its inherited cgroup; migration out of that boundary is unsupported. */
export const Pm2PredecessorResourcesSchema = Pm2ResourceContentSchema.extend({
  digest: Sha256HexSchema,
}).superRefine((proof, context) => {
  const { digest, ...content } = proof;
  const refuse = (message: string) => context.addIssue({ code: 'custom', message });
  if (canonicalDigestPure(content) !== digest) refuse('Resource proof checksum differs');
  if (proof.processGroupId !== proof.leader.pid)
    refuse('Predecessor must lead its isolated process group');
  const leader = proof.members.find((member) => member.pid === proof.leader.pid);
  if (!leader || canonicalDigestPure(leader) !== canonicalDigestPure(proof.leader))
    refuse('Captured forest does not contain its exact leader');
  for (const members of [proof.members, proof.foreignMembers])
    if (
      members.some(
        (member, index) =>
          member.pid <= (members[index - 1]?.pid ?? 0) ||
          member.instance.bootId !== proof.leader.instance.bootId ||
          member.instance.namespace !== proof.leader.instance.namespace,
      )
    )
      refuse('Captured members must be unique, ordered and in the leader namespace');
  const owned = new Set(proof.members.map((member) => member.pid));
  if (proof.foreignMembers.some((member) => owned.has(member.pid)))
    refuse('Owned and foreign lifetimes overlap');
  if (
    proof.topology.length !== proof.members.length ||
    proof.topology.some(
      (record, index) =>
        record.pid !== proof.members[index]?.pid ||
        record.startId !== proof.members[index]?.instance.startId ||
        record.exited,
    )
  )
    refuse('Resource topology and native lifetimes differ');
  const groups = new Map(
    proof.groups.map((group) => [group.processGroupId, group.sessionId]),
  );
  const root = proof.topology.find((record) => record.pid === proof.leader.pid);
  if (!root || root.processGroupId !== proof.leader.pid)
    refuse('Root topology must lead its captured process group');
  if (
    proof.groups.some(
      (group, index) =>
        group.processGroupId <= (proof.groups[index - 1]?.processGroupId ?? 0),
    )
  )
    refuse('Captured groups must be unique and ordered');
  if (
    proof.topology.some(
      (record) => groups.get(record.processGroupId) !== record.sessionId,
    ) ||
    proof.groups.some(
      (group) =>
        !proof.topology.some((record) => record.processGroupId === group.processGroupId),
    )
  )
    refuse('Resource group inventory differs');
  for (const group of proof.groups) {
    const anchor = proof.topology.find((record) => record.pid === group.processGroupId);
    if (
      !anchor ||
      anchor.processGroupId !== group.processGroupId ||
      anchor.sessionId !== group.sessionId
    )
      refuse('Captured group has no exact live leader');
    if (
      group.processGroupId !== proof.leader.pid &&
      group.sessionId !== group.processGroupId
    )
      refuse('Additional group must lead its own session');
  }
  for (const record of proof.topology.filter((one) => one.pid !== proof.leader.pid)) {
    const seen = new Set<number>();
    let next: ResourceProcess | undefined = record;
    while (next && next.pid !== proof.leader.pid && !seen.has(next.pid)) {
      seen.add(next.pid);
      const parent = proof.topology.find((one) => one.pid === next?.parentPid);
      if (parent && BigInt(parent.startId) > BigInt(next.startId))
        refuse('Captured parent lifetime starts after its child');
      next = parent;
    }
    if (!next || next.pid !== proof.leader.pid)
      refuse('Captured member ancestry is unproven');
  }
  if (
    new Set(proof.listeners.map((listener) => listener.inode)).size !==
    proof.listeners.length
  )
    refuse('Captured listener inodes must be unique');
});
export type Pm2PredecessorResources = z.infer<typeof Pm2PredecessorResourcesSchema>;

const ClosureContentSchema = z.strictObject({
  schema: z.literal('pm2-predecessor-resources-released/v2'),
  proofDigest: Sha256HexSchema,
  ownerDigest: Sha256HexSchema,
  observedAt: UtcInstantSchema,
  leaderGone: z.literal(true),
  groupGone: z.literal(true),
  membersRemaining: z.literal(0),
  listenersRemaining: z.literal(0),
  scopeUnknownRemaining: z.literal(0),
  admittedSuccessors: z.array(ResourceMemberSchema).max(1),
});
export const Pm2ResourceClosureSchema = ClosureContentSchema.extend({
  digest: Sha256HexSchema,
}).superRefine((proof, context) => {
  const { digest, ...content } = proof;
  if (canonicalDigestPure(content) !== digest)
    context.addIssue({ code: 'custom', message: 'Resource closure checksum differs' });
});
export type Pm2ResourceClosure = z.infer<typeof Pm2ResourceClosureSchema>;

export function refusePm2Resource(code: string, cause?: unknown): never {
  throw new Error(`pm2-predecessor-resources-${code}`, { cause });
}
