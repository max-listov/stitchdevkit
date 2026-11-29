import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ServiceBindingSchema } from '@stitchwire/client/contracts';
import { z } from 'zod';
import { type WireService, WireServiceSchema } from './wire-service.ts';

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
  endpointPath: ServiceBindingSchema.shape.endpointPath,
  /** The variable the kit reads its socket path from. */
  socketEnvironment: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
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

const KitPackageSchema = z.looseObject({
  name: z.string(),
  version: z.string(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  stitchdevkit: z.object({ wireService: z.unknown() }).partial().optional(),
});

const PRIOR_KIT_MANIFEST_KEY_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Resolve a wire-kit declaration from its package manifest, allowing a single prior
 * tool-namespace key only when inspecting an authenticated historical release.
 */
function declaredWireServiceManifest(
  pkg: z.infer<typeof KitPackageSchema>,
  label: string,
  allowPriorManifestKey: boolean,
): unknown {
  if (pkg.stitchdevkit?.wireService !== undefined) return pkg.stitchdevkit.wireService;
  if (!allowPriorManifestKey) return undefined;
  const priorMatches: unknown[] = [];
  for (const [key, value] of Object.entries(pkg)) {
    if (key === 'stitchdevkit' || !PRIOR_KIT_MANIFEST_KEY_PATTERN.test(key)) continue;
    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.hasOwn(value, 'wireService')
    ) {
      const candidate = Reflect.get(value, 'wireService');
      if (candidate !== undefined) priorMatches.push(candidate);
    }
  }
  if (priorMatches.length > 1)
    throw new Error(
      `wire-kit-manifest-ambiguous: ${label} declares multiple prior wireService manifests`,
    );
  return priorMatches[0];
}

export interface WireKit {
  name: string;
  version: string;
  manifest: WireKitManifest;
  /** The descriptor command's script, inside the installed kit. */
  binFile: string;
}

/**
 * The kit as installed for the package at `from`, looked up the way Node resolves it, but never above
 * `boundary`: the release a generation runs is the only authority on which kit it serves.
 */
export function readWireKit(
  kit: string,
  from: string,
  boundary: string,
  options?: { allowPriorManifestKey?: boolean },
): WireKit {
  const relative = path.relative(boundary, from);
  if (relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error(`wire-kit-outside-release: ${from} is not inside ${boundary}`);
  let directory = from;
  for (;;) {
    const file = path.join(directory, 'node_modules', kit, 'package.json');
    if (existsSync(file))
      return parseWireKit(kit, file, options?.allowPriorManifestKey === true);
    if (directory === boundary)
      throw new Error(
        `wire-kit-not-installed: ${kit} is not installed for ${relative || '.'} of the release`,
      );
    directory = path.dirname(directory);
  }
}

function parseWireKit(kit: string, file: string, allowPriorManifestKey = false): WireKit {
  const pkg = KitPackageSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  const label = `${kit}@${pkg.version}`;
  if (pkg.name !== kit)
    throw new Error(`wire-kit-name-differs: ${file} is ${pkg.name}, not ${kit}`);
  const declared = declaredWireServiceManifest(pkg, label, allowPriorManifestKey);
  if (declared === undefined)
    throw new Error(
      `wire-kit-manifest-absent: ${label} declares no stitchdevkit.wireService`,
    );
  const parsed = WireKitManifestSchema.safeParse(declared);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw new Error(
      `wire-kit-manifest-invalid: ${label}: ${issue ? `${issue.path.join('.') || 'wireService'}: ${issue.message}` : 'not a manifest'}`,
    );
  }
  const manifest = parsed.data;
  const bins =
    typeof pkg.bin === 'string'
      ? { [kit.split('/').pop() ?? kit]: pkg.bin }
      : (pkg.bin ?? {});
  const bin = bins[manifest.descriptor.bin];
  const root = path.dirname(file);
  const binFile = bin === undefined ? undefined : path.resolve(root, bin);
  if (binFile === undefined || !binFile.startsWith(`${root}${path.sep}`))
    throw new Error(
      `wire-kit-bin-absent: ${label} has no bin ${manifest.descriptor.bin} inside the package`,
    );
  return { name: kit, version: pkg.version, manifest, binFile };
}

/**
 * Where a kit's descriptor is written: `.wire/<service>.json` inside `home`, the output that holds
 * the process. `.` is the root the descriptor is read against itself.
 */
export function wireKitDescriptorPath(home: string, service: string): string {
  return `${home === '.' ? '' : `${home}/`}.wire/${service}.json`;
}

/** The release process fields a kit service is resolved against. */
export interface WireServiceProcess {
  name: string;
  cwd: string;
  executable: string;
  outputs: readonly string[];
  wireServices?: readonly WireServiceRequest[];
}

/** The output directory holding the process's executable; a kit's descriptor is written there. */
export function wireKitHome(process: WireServiceProcess): string {
  const home = process.outputs.find((output) =>
    process.executable.startsWith(`${path.posix.normalize(output).replace(/\/$/, '')}/`),
  );
  if (home === undefined)
    throw new Error(
      `wire-kit-descriptor-home-absent: ${process.name} has no output directory holding ${process.executable}`,
    );
  return path.posix.normalize(home).replace(/\/$/, '');
}

export interface ResolvedWireKitService {
  service: WireService;
  kit: WireKit;
  projectId: string;
  /** The output the descriptor is written into. */
  home: string;
}

/**
 * Every service a process serves, in the form the node declares: a kit is read from the release the
 * process runs from. The same release always gives the same answer, so a socket keyed by the service
 * is the same at start, declaration and withdrawal.
 */
export function resolveProcessWireServices(
  input: { releaseRoot: string; allowPriorManifestKey?: boolean },
  process: WireServiceProcess,
): WireService[] {
  return resolveProcessWireKits(input, process).map((entry) =>
    'kit' in entry ? entry.service : entry,
  );
}

/** As `resolveProcessWireServices`, keeping the installed kit beside each service it resolved. */
export function resolveProcessWireKits(
  input: { releaseRoot: string; allowPriorManifestKey?: boolean },
  process: WireServiceProcess,
): Array<WireService | ResolvedWireKitService> {
  return (process.wireServices ?? []).map((request) => {
    if (!('kit' in request)) return request;
    if (request.projectId === undefined)
      throw new Error(
        `wire-kit-project-unnamed: ${request.kit} of ${process.name} was not declared through a define function`,
      );
    return resolveWireKitService({
      kit: request.kit,
      projectId: request.projectId,
      from: path.resolve(input.releaseRoot, process.cwd),
      boundary: path.resolve(input.releaseRoot),
      home: () => wireKitHome(process),
      owner: process.name,
      allowPriorManifestKey: input.allowPriorManifestKey,
    });
  });
}

/**
 * One kit as the service it serves for one project: read from the package at `from`, never above
 * `boundary`, with the descriptor placed in `home` (resolved after the kit is found, so a kit that
 * is not installed is named before a missing home).
 */
export function resolveWireKitService(input: {
  kit: string;
  projectId: string;
  from: string;
  boundary: string;
  home: () => string;
  /** Who the service is for, named in a refusal. */
  owner: string;
  allowPriorManifestKey?: boolean;
}): ResolvedWireKitService {
  const kit = readWireKit(input.kit, input.from, input.boundary, {
    allowPriorManifestKey: input.allowPriorManifestKey,
  });
  const id = `${input.projectId}.${kit.manifest.serviceSuffix}`;
  const home = input.home();
  const service = WireServiceSchema.safeParse({
    id,
    descriptor: wireKitDescriptorPath(home, id),
    endpointPath: kit.manifest.endpointPath,
    socketEnvironment: kit.manifest.socketEnvironment,
  });
  if (!service.success)
    throw new Error(
      `wire-kit-service-invalid: ${kit.name}@${kit.version} for ${input.owner}: ${service.error.issues[0]?.message ?? 'not a service'}`,
    );
  return { service: service.data, kit, projectId: input.projectId, home };
}

/** A declaration's kit services with the project they belong to written in. */
export function withWireKitProject<T extends WireServiceRequest>(
  services: readonly T[] | undefined,
  projectId: string,
): T[] | undefined {
  return services?.map((service) =>
    'kit' in service && service.projectId === undefined
      ? { ...service, projectId }
      : service,
  );
}
