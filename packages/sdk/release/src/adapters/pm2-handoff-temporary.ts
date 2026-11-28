import { z } from 'zod';
import { canonicalDigest } from '../../../src/index.ts';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import { parsePm2Jlist } from '../foreign-text/pm2.ts';
import {
  type Pm2TemporaryProcessCapabilities,
  Pm2TemporaryProcessDeclarationSchema,
  type Pm2TemporaryProcessEvidence,
  Pm2TemporaryProcessEvidenceSchema,
  type Pm2TemporaryProcessRegistration,
  Pm2TemporaryProcessRegistrationSchema,
} from '../process/pm2-temporary-process-contract.ts';

const NativeRowSchema = z.looseObject({
  name: z.string(),
  pm_id: z.number().int().nonnegative(),
  pid: z.number().int().nonnegative(),
  pm2_env: z.looseObject({
    created_at: z.number().int().positive(),
    pm_uptime: z.number().int().nonnegative(),
    DEVKIT_RELEASE_SHA: z.string(),
    DEVKIT_RELEASE_ROOT: z.string(),
  }),
});

function sameRegistration(
  left: Pm2TemporaryProcessRegistration,
  right: Pm2TemporaryProcessRegistration,
) {
  const identity = (value: Pm2TemporaryProcessRegistration) => ({
    pmId: value.pmId,
    createdAt: value.createdAt,
    releaseSha: value.releaseSha,
    releaseRoot: value.releaseRoot,
  });
  return canonicalDigest(identity(left)) === canonicalDigest(identity(right));
}

/** The existing activation checkpoint is the durable writer, including partial starts. */
export function createPm2TemporaryProcessTracker<Context>(input: {
  process: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  capabilities: Pm2TemporaryProcessCapabilities<Context>;
  context: () => Context;
  checkpoint: () => Promise<void>;
}) {
  const activation = input.process.activation;
  if (!activation) throw new Error('temporary-pm2-activation-identity-unavailable');
  const declarations = z
    .array(Pm2TemporaryProcessDeclarationSchema)
    .max(128)
    .parse(input.capabilities.declarations(input.context()));
  const selected = Object.keys(input.activation.actions)
    .filter((name) => input.activation.actions[name] !== 'skip')
    .sort();
  const logical = declarations.map((entry) => entry.logicalProcess).sort();
  const physical = declarations.map((entry) => entry.processName);
  if (
    canonicalDigest(selected) !== canonicalDigest(logical) ||
    new Set(physical).size !== physical.length ||
    physical.some((name) => Object.hasOwn(input.activation.actions, name))
  )
    throw new Error('temporary-pm2-declarations-differ');
  const declaredAt = new Date().toISOString();
  const evidence: Pm2TemporaryProcessEvidence = {
    schema: 'pm2-temporary-process-lifecycle/v1',
    activation,
    declaredAt,
    entries: declarations.map((entry) => ({
      ...entry,
      state: 'planned',
      registration: null,
      observedAt: declaredAt,
      cleanupStartedAt: null,
      absentAt: null,
    })),
  };
  async function read() {
    const stdout = await input.capabilities.readInventory(input.context());
    if (Buffer.byteLength(stdout) > 4_194_304)
      throw new Error('temporary-pm2-inventory-limit-exceeded');
    return z.array(z.looseObject({ name: z.string() })).parse(parsePm2Jlist(stdout));
  }
  async function observe(mode: 'before-start' | 'active' | 'before-cleanup' | 'retired') {
    const at = new Date().toISOString();
    try {
      const rows = await read();
      for (const entry of evidence.entries) {
        const matches = rows.filter((row) => row.name === entry.processName);
        if (matches.length > 1) throw new Error('temporary-pm2-registration-conflict');
        const raw = matches[0];
        if (mode === 'before-start') {
          if (raw) throw new Error('temporary-pm2-registration-already-present');
          continue;
        }
        if (!raw) {
          entry.observedAt = at;
          if (mode === 'retired' && entry.registration && entry.cleanupStartedAt) {
            entry.state = 'retired';
            entry.absentAt = at;
          } else if (mode !== 'retired' || !entry.registration) {
            entry.state = 'unavailable';
          }
          continue;
        }
        if (mode === 'retired') throw new Error('temporary-pm2-cleanup-readback');
        const row = NativeRowSchema.parse(raw);
        const registration = Pm2TemporaryProcessRegistrationSchema.parse({
          pmId: row.pm_id,
          createdAt: row.pm2_env.created_at,
          pid: row.pid,
          startedAt: row.pm2_env.pm_uptime,
          releaseSha: row.pm2_env.DEVKIT_RELEASE_SHA,
          releaseRoot: row.pm2_env.DEVKIT_RELEASE_ROOT,
        });
        const binding = input.activation.bindings[entry.logicalProcess];
        if (
          !binding ||
          registration.releaseSha !== binding.sha ||
          registration.releaseRoot !== binding.releaseRoot ||
          (entry.registration && !sameRegistration(entry.registration, registration))
        )
          throw new Error('temporary-pm2-registration-conflict');
        entry.registration ??= registration;
        entry.observedAt = at;
        entry.state = 'active';
      }
      if (mode === 'before-cleanup')
        for (const entry of evidence.entries) entry.cleanupStartedAt = at;
    } catch (error) {
      for (const entry of evidence.entries)
        if (entry.state !== 'retired') entry.state = 'unavailable';
      await input.checkpoint();
      throw error;
    }
    await input.checkpoint();
    if (mode === 'active' && evidence.entries.some((entry) => entry.state !== 'active'))
      throw new Error('temporary-pm2-registration-unavailable');
  }
  return {
    evidence: () => Pm2TemporaryProcessEvidenceSchema.parse(evidence),
    observe,
  };
}
