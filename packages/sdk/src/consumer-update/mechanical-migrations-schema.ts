import { z } from 'zod';

/** Identifiers of automatic, idempotent mechanical migrations run by `devkit consumer-update`. */
export const ConsumerMechanicalMigrationIdSchema = z.enum([
  'rerender-quality-plugins',
  'migrate-lint-to-universal-gates',
  'align-passport',
  'retire-boilerplate-release-runner',
]);
export type ConsumerMechanicalMigrationId = z.infer<
  typeof ConsumerMechanicalMigrationIdSchema
>;

/** Outcome of one mechanical migration step (`planned` in dry-run, `applied` on mutation, `warning` when kept for manual review). */
export const ConsumerMechanicalMigrationStatusSchema = z.enum([
  'applied',
  'planned',
  'warning',
]);
export type ConsumerMechanicalMigrationStatus = z.infer<
  typeof ConsumerMechanicalMigrationStatusSchema
>;

/** One recorded mechanical migration action or warning from `devkit consumer-update`. */
export const ConsumerMechanicalMigrationSchema = z.strictObject({
  id: ConsumerMechanicalMigrationIdSchema,
  status: ConsumerMechanicalMigrationStatusSchema,
  files: z.array(z.string().min(1)),
  detail: z.string().min(1),
});
export type ConsumerMechanicalMigration = z.infer<
  typeof ConsumerMechanicalMigrationSchema
>;
