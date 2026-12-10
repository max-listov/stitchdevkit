import { z } from 'zod';

/** Lowercase kebab identifier (`^[a-z0-9-]+$`). */
export const KebabIdentifierSchema = z.string().regex(/^[a-z0-9-]+$/);

/** Lowercase kebab identifier starting with a letter or digit (`^[a-z0-9][a-z0-9-]*$`). */
export const LeadingAlnumIdentifierSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);

/** Uppercase POSIX environment variable name (`^[A-Z][A-Z0-9_]*$`). */
export const EnvironmentNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]*$/);

/** Explicit systemd `.service` unit name (`^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$`). */
export const ServiceUnitSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$/);

/** TCP/UDP port number (`1..65535`). */
export const PortSchema = z.number().int().min(1).max(65_535);

/** Package script identifier (`^[a-zA-Z0-9:_-]+$`). */
export const PackageScriptSchema = z.string().regex(/^[a-zA-Z0-9:_-]+$/);
