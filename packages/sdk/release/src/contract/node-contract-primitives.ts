import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { contractObject, contractPrimitive, openEnum } from './node-contract-shape.ts';

export const contractString = (
  options: { min?: number; max?: number; pattern?: RegExp } = {},
) => {
  let schema = z.string();
  if (options.min !== undefined) schema = schema.min(options.min);
  if (options.max !== undefined) schema = schema.max(options.max);
  if (options.pattern !== undefined) schema = schema.regex(options.pattern);
  return contractPrimitive(schema, {
    type: 'string',
    ...(options.min !== undefined ? { minLength: options.min } : {}),
    ...(options.max !== undefined ? { maxLength: options.max } : {}),
    ...(options.pattern !== undefined ? { pattern: options.pattern.source } : {}),
  });
};

export const contractNonEmptyString = (max = 512) => contractString({ min: 1, max });

export const contractInt = (options: { min?: number; max?: number } = {}) => {
  let schema = z.number().int();
  if (options.min !== undefined) schema = schema.min(options.min);
  if (options.max !== undefined) schema = schema.max(options.max);
  return contractPrimitive(schema, {
    type: 'integer',
    ...(options.min !== undefined ? { minimum: options.min } : {}),
    ...(options.max !== undefined ? { maximum: options.max } : {}),
  });
};

export const contractNonNegInt = (max?: number) =>
  contractInt({ min: 0, ...(max !== undefined ? { max } : {}) });

export const contractNumber = (options: { min?: number; max?: number } = {}) => {
  let schema = z.number().finite();
  if (options.min !== undefined) schema = schema.min(options.min);
  if (options.max !== undefined) schema = schema.max(options.max);
  return contractPrimitive(schema, {
    type: 'number',
    ...(options.min !== undefined ? { minimum: options.min } : {}),
    ...(options.max !== undefined ? { maximum: options.max } : {}),
  });
};

export const contractBoolean = () => contractPrimitive(z.boolean(), { type: 'boolean' });

export const contractUtcInstant = () =>
  contractPrimitive(UtcInstantSchema, { type: 'string', minLength: 20 });

export const contractSha256Hex = () =>
  contractPrimitive(Sha256HexSchema, { type: 'string', minLength: 64, maxLength: 64 });

export const contractGitSha = () =>
  contractPrimitive(GitShaSchema, { type: 'string', minLength: 40, maxLength: 40 });

export const contractUnknownRecord = () =>
  contractPrimitive(z.record(z.string(), z.unknown()), {
    type: 'object',
    additionalProperties: true,
  });

/**
 * Metric availability evidence: when a metric cannot be observed (for example cgroup I/O
 * accounting is disabled or a scope exited), its value MUST be `null` and its evidence status
 * `unavailable`, never fabricated as `0`.
 */
export const MetricEvidenceStatusContract = openEnum([
  'available',
  'unavailable',
  'not-applicable',
]);

export const MetricEvidenceContract = contractObject({
  status: MetricEvidenceStatusContract,
  reason: contractString({ min: 1, max: 128 }),
});
export const MetricEvidenceSchema = MetricEvidenceContract.reader;
export type MetricEvidence = z.infer<typeof MetricEvidenceSchema>;

export const ContractDeploymentIdentityContract = contractObject({
  schemaVersion: contractInt({ min: 1, max: 1 }),
  projectId: contractNonEmptyString(128),
  deploymentId: contractNonEmptyString(128),
  environment: contractNonEmptyString(64),
});
