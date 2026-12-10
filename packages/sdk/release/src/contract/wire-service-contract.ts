import { z } from 'zod';
import { normalizePosixPath } from '../../../src/posix-path.ts';
import { RelativePathSchema } from './paths.ts';
import { EnvironmentNameSchema } from './primitives.ts';

/**
 * Pure browser-safe shape matching `@stitchwire/client/contracts`
 * `ServiceBindingSchema.shape.endpointPath` (`OwnerRoutePathSchema`), pinned by parity test.
 */
export const WireServiceEndpointPathSchema = z
  .string()
  .max(512)
  .regex(/^\/[a-zA-Z0-9._/-]+$/)
  .refine(
    (routePath) =>
      !routePath.endsWith('/') &&
      !routePath.includes('//') &&
      !routePath.split('/').some((segment) => segment === '.' || segment === '..'),
    'route path must have no empty, "." or ".." segment and no trailing "/"',
  );

/** The application names its service and socket variable; the node owns callers and placement. */
export const WireServiceSchema = z.strictObject({
  id: z
    .string()
    .max(128)
    .regex(/^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/),
  descriptor: RelativePathSchema.refine(
    (value) => normalizePosixPath(value) === value && !value.includes('\\'),
    { error: 'wire descriptor must be a canonical relative path' },
  ),
  /** The route the application serves its service on: the Wire agent's own rule for a binding. */
  endpointPath: WireServiceEndpointPathSchema,
  socketEnvironment: EnvironmentNameSchema,
});
export type WireService = z.infer<typeof WireServiceSchema>;

const KitNameSchema = z
  .string()
  .max(214)
  .regex(/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/);

/** The project a kit's service is `<projectId>.<suffix>` of. */
export const WireKitProjectIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

/**
 * A service a product asks for by the installed package that serves it. The kit's own
 * `package.json` names the rest, so products stop writing the same path, variable and
 * descriptor script by hand.
 */
export const WireKitServiceSchema = z.strictObject({
  kit: KitNameSchema,
  /**
   * The project the service is `<projectId>.<suffix>` of. Absent in a declaration means the release
   * project's own id; the define functions write it in, so a recorded generation names its service
   * without the project beside it. A second id serves one more tenant from the same kit.
   */
  projectId: WireKitProjectIdSchema.optional(),
});

/** A service a process serves: spelled out, or asked for by its kit. */
export const WireServiceRequestSchema = z.union([
  WireServiceSchema,
  WireKitServiceSchema,
]);
export type WireServiceRequest = z.infer<typeof WireServiceRequestSchema>;

export const WIRE_KIT_PROJECT_ID = '{projectId}';
export const WIRE_KIT_OUT = '{out}';

/** What a kit declares under `stitchdevkit.wireService` in its `package.json`. */
export const WireKitManifestSchema = z.strictObject({
  /** The service is `<project id>.<serviceSuffix>`. */
  serviceSuffix: z
    .string()
    .max(63)
    .regex(/^[a-z0-9][a-z0-9-]*$/),
  endpointPath: WireServiceEndpointPathSchema,
  /** The variable the kit reads its socket path from. */
  socketEnvironment: EnvironmentNameSchema,
  /** One of the kit's own `bin` entries and its arguments; the build runs it to write the descriptor. */
  descriptor: z
    .strictObject({
      bin: z.string().min(1),
      args: z.array(z.string()).min(2).max(32),
    })
    .refine(
      ({ args }) =>
        [WIRE_KIT_PROJECT_ID, WIRE_KIT_OUT].every(
          (placeholder) => args.filter((arg) => arg === placeholder).length === 1,
        ),
      {
        error: `descriptor args name ${WIRE_KIT_PROJECT_ID} and ${WIRE_KIT_OUT} once each`,
      },
    ),
});
export type WireKitManifest = z.infer<typeof WireKitManifestSchema>;
