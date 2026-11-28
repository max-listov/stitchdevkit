import { z } from 'zod';

/** One explicit service unit name; a pattern would let one declaration act on many units. */
export const SystemdUnitSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$/)
  .refine((unit) => !unit.includes('*') && !unit.includes('?'), {
    error: 'systemd unit must be one explicit service unit',
  });
