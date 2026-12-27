import { z } from 'zod';
import {
  defaultGateDeclaration,
  missingDefaultGateScripts,
  missingDefaultGateScriptsReason,
} from '../../../src/accountability/default-gate.ts';
import {
  CONSUMER_GATE_DECLARATION_PATH,
  type ConsumerGateDeclaration,
  ConsumerGateDeclarationSchema,
  gateCommandStep,
} from '../../../src/accountability/schemas.ts';
import { PackageScriptNameSchema } from '../../../src/package-scripts.ts';
import { createStaticSupervisor } from '../adapters/static.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import type { ReleaseGateCommand } from '../contract/commands.ts';
import { refuseNodeFactsInDeclaration } from '../contract/node-facts-in-declaration.ts';
import { KebabIdentifierSchema, PortSchema } from '../contract/primitives.ts';
import {
  defineReleaseProject,
  type RepositoryReleaseProject,
} from '../contract/project.ts';
import { DeploymentRouteRoleSchema } from '../contract/routing.ts';
import { StaticServingSchema } from '../contract/static-site-contract.ts';
import {
  type ManagedApplicationProjectShorthand,
  withManagedApplicationProjectDefaults,
} from '../managed-application/managed-application-project-defaults.ts';
import { type ComponentGraph, ComponentGraphSchema } from '../plan/component-plan.ts';
import {
  createStaticSiteProbe,
  SiteAddressSchema,
  type StaticSiteProbeInput,
} from '../probes/static-site.ts';

/** The id of the gate that runs `script`: a `package.json` name, in the letters an id is made of. */
function gateStepName(script: string): string {
  return script
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * What a site's gates are derived from when its repository keeps no gate declaration
 * (`CONSUMER_GATE_DECLARATION_PATH`): the `package.json` scripts and the passport, each imported
 * by the declaration as JSON so the runner carries them to the node. The gates are the default gate an update derives from the same files.
 */
const DerivedSiteGateSchema = z.strictObject({
  /** The `scripts` of the repository's `package.json`. */
  packageScripts: z.record(z.string(), z.string()),
  /** The repository's `.passport.json`, when it has one: rules in it owe the quality step. */
  passport: z.unknown().optional(),
});

/** The gate declaration a site's `gate` stands for: the file as written, or the default of its scripts. */
function siteGateDeclaration(
  gate: z.infer<typeof DerivedSiteGateSchema> | ConsumerGateDeclaration,
): ConsumerGateDeclaration {
  if (!('packageScripts' in gate)) return gate;
  const missing = missingDefaultGateScripts(gate.packageScripts);
  if (missing.length > 0)
    throw new Error(
      `static-site-gate-underivable: ${missingDefaultGateScriptsReason(missing)}`,
    );
  return defaultGateDeclaration({
    scripts: gate.packageScripts,
    passportText: gate.passport === undefined ? null : JSON.stringify(gate.passport),
  });
}

/** The one probe of a site. */
const SITE_PROBE = 'site-pages';

/** The state directories every release writes under: its reports, and the logs of its run. */
const STATE_DIRECTORIES = ['logs', 'runtime'];

/**
 * A site of ready files, as its repository declares it.
 *
 * What the site is made from and by which scripts, which directory the build leaves, how that
 * directory is served, on what certificate, and which addresses prove it after the switch. Nothing
 * here says where the site answers: its names are the passport's (`domain.sites[]`, a site with this
 * `target` and no port), and the server in front of it is the node's.
 */
const StaticSiteDeclarationSchema = z.strictObject({
  id: KebabIdentifierSchema,
  /** The site as its passport names it: the `target` of its `domain.sites[]`. */
  target: KebabIdentifierSchema.default('site'),
  /** The directory of the repository the scripts run in. */
  packageRoot: z.string().min(1).default('.'),
  /** The paths a change to which is a change to the site. */
  inputs: z.array(z.string().min(1)).min(1),
  /** The `package.json` script whose build leaves the site. */
  scripts: z.strictObject({ build: PackageScriptNameSchema }),
  /**
   * The gates, as the repository has them for every proof of itself: its gate declaration
   * (`CONSUMER_GATE_DECLARATION_PATH`), imported by the declaration as JSON (`with { type: 'json' }`)
   * so the runner carries it to the node and both machines plan the same gates; or, for a
   * repository without that file, its `package.json` scripts and passport, from which the release
   * derives the default gate as an update does. Each command is a `bun run <script>` or the quality
   * step. Read as `unknown` and parsed here: TypeScript widens the literals of an imported JSON
   * file, and its `schemaVersion` would not be the literal `1`.
   */
  gate: z.union([DerivedSiteGateSchema, z.unknown().pipe(ConsumerGateDeclarationSchema)]),
  serving: StaticServingSchema,
  /**
   * Addresses the live site answers at that this site takes away on purpose. Before its files
   * travel a release compares the pages the node serves with the candidate's, and an address that
   * would stop answering refuses it unless it is named here; a new page needs no word.
   */
  retiredAddresses: z.array(SiteAddressSchema).default([]),
  /** How the site's one route is exposed and whose certificate it carries; the route itself is implied. */
  route: DeploymentRouteRoleSchema.pick({ exposure: true, tls: true, logging: true })
    .partial()
    .extend({ id: DeploymentRouteRoleSchema.shape.id.default('web') })
    .prefault({}),
  /**
   * What proves the site after the switch, asked of the node's own listener: the name to ask
   * under, the pages (a list, a sitemap in the site, or both) and a sample of files held to the
   * length the release holds. TLS follows the route: a route with a certificate is asked over it.
   */
  verification: z.strictObject({
    domain: z.string().min(1),
    pages: z.array(z.string().min(1)).default([]),
    sitemap: z.string().min(1).optional(),
    files: z.array(z.string().min(1)).default([]),
    /** The node's listener when it is not the loopback: a route bound to one address alone. */
    address: z.string().min(1).optional(),
    port: PortSchema.optional(),
    certificateAuthorityFile: z.string().startsWith('/').optional(),
  }),
});
type StaticSiteDeclaration = z.infer<typeof StaticSiteDeclarationSchema>;

type StaticSiteProductReleaseInput = Omit<
  NonNullable<ManagedApplicationProjectShorthand['productRelease']>,
  'unit'
> & {
  unit: Omit<
    NonNullable<ManagedApplicationProjectShorthand['productRelease']>['unit'],
    'shippingPaths'
  > & {
    /** Defaults to literal paths derived from `site.inputs` when every entry is a literal or trailing `/**` / `/*`. */
    shippingPaths?: string[];
  };
};

function deriveStaticSiteShippingPaths(inputs: readonly string[]): string[] {
  const derived: string[] = [];
  for (const raw of inputs) {
    const trimmed = raw
      .replace(/^\.\//, '')
      .replace(/\/\*\*$/, '')
      .replace(/\/\*$/, '')
      .replace(/\/+$/, '');
    if (trimmed.length === 0 || /[*?[\]{}]/.test(trimmed)) {
      throw new Error(
        `static-site-product-shipping-paths-required: site.inputs entry "${raw}" uses glob syntax that cannot be mapped to a literal shippingPath; declare project.productRelease.unit.shippingPaths explicitly`,
      );
    }
    if (!derived.includes(trimmed)) derived.push(trimmed);
  }
  return derived;
}

export interface DefineStaticSiteReleaseInput {
  site: z.input<typeof StaticSiteDeclarationSchema>;
  /**
   * The project half, as a managed application writes it: the branch, optional `productRelease` and what its defaults do not answer. A site
   * reads no log, so `runtimeErrorSignals` may be left out.
   */
  project: Omit<
    ManagedApplicationProjectShorthand,
    'runtimeErrorSignals' | 'stateDirectories' | 'productRelease' | 'probes'
  > & {
    runtimeErrorSignals?: ManagedApplicationProjectShorthand['runtimeErrorSignals'];
    /** Beside the two every release writes its reports and the logs of its run under. */
    stateDirectories?: string[];
    /**
     * Product release contract (CalVer or SemVer in root `package.json` by default). When
     * `unit.shippingPaths` is omitted, literal paths are derived from `site.inputs`.
     */
    productRelease?: StaticSiteProductReleaseInput;
  };
  /** Absent means the primary production deployment. */
  observation?: { deploymentId: string; environment: string };
  /** Probes beside the site's own, by the phases the engine runs. */
  probes?: readonly ReleaseProbe[];
}

export interface StaticSiteRelease {
  declaration: StaticSiteDeclaration;
  project: RepositoryReleaseProject;
  componentGraph: ComponentGraph;
}

/**
 * The release of a site of files, from its declaration.
 *
 * The result is an ordinary release project: the static supervisor and no process, one `static`
 * target, one route to it and the probe that asks the node for the site once the link is switched.
 * It is released, verified, returned and retained by the same engine as an application; what a
 * site does not have — a process, a port, a log, a readiness of its own — is absent, not stubbed.
 */
export function defineStaticSiteRelease(
  input: DefineStaticSiteReleaseInput,
): StaticSiteRelease {
  refuseNodeFactsInDeclaration(input, 'site');
  const site = StaticSiteDeclarationSchema.parse(input.site);
  const script = (name: string) => ({
    executable: 'bun',
    args: ['run', name],
    cwd: site.packageRoot,
    dependsOn: [],
  });
  const gates: Record<string, ReleaseGateCommand> = {};
  for (const command of siteGateDeclaration(site.gate).commands) {
    const step = gateCommandStep(command);
    const id = `${site.id}-${gateStepName(step.name)}`;
    if (gates[id])
      throw new Error(
        `gate-command-repeated: ${CONSUMER_GATE_DECLARATION_PATH} names the gate ${id} twice, the second time as ${command}`,
      );
    /* A gate runs where DevKit's own update runs it: at the repository root. */
    gates[id] = {
      executable: 'bun',
      args: [...step.args],
      cwd: '.',
      dependsOn: [],
      phase: 'validate',
    };
  }
  const build = `${site.id}-build`;
  const builds = { [build]: script(site.scripts.build) };
  const tls = (site.route.tls?.owner ?? 'none') !== 'none';
  const verification: StaticSiteProbeInput = {
    id: SITE_PROBE,
    phase: 'post-activation',
    targetId: site.target,
    domain: site.verification.domain,
    tls,
    pages: site.verification.pages,
    files: site.verification.files,
    ...(site.verification.sitemap ? { sitemap: site.verification.sitemap } : {}),
    ...(site.verification.address ? { address: site.verification.address } : {}),
    ...(site.verification.port ? { port: site.verification.port } : {}),
    ...(site.verification.certificateAuthorityFile
      ? { certificateAuthorityFile: site.verification.certificateAuthorityFile }
      : {}),
  };
  const probes = [createStaticSiteProbe(verification), ...(input.probes ?? [])];
  const {
    runtimeErrorSignals,
    stateDirectories,
    productRelease: declaredProductRelease,
    ...shorthand
  } = input.project;
  const resolvedProductRelease = declaredProductRelease
    ? {
        ...declaredProductRelease,
        unit: {
          ...declaredProductRelease.unit,
          shippingPaths:
            declaredProductRelease.unit.shippingPaths ??
            deriveStaticSiteShippingPaths(site.inputs),
        },
      }
    : undefined;
  const projectInput = withManagedApplicationProjectDefaults(
    {
      ...shorthand,
      ...(resolvedProductRelease ? { productRelease: resolvedProductRelease } : {}),
      /*
       * What the node binds into the candidate's seal from the tree: the lockfile every Bun project
       * has at its root. A site has no package of its own under `scripts/release/`, and the node
       * neither installs from nor restores anything into the release of a site.
       */
      candidate: { identityFiles: ['bun.lock'], ...shorthand.candidate },
      /* A site installs its own dependencies and nothing beside them: no boundary script to keep. */
      commands: {
        install: { executable: 'bun', args: ['install', '--frozen-lockfile'] },
        ...shorthand.commands,
      },
      runtimeErrorSignals: runtimeErrorSignals ?? { errorLog: [], combinedLog: [] },
      stateDirectories: [
        ...new Set([...STATE_DIRECTORIES, ...(stateDirectories ?? [])]),
      ].sort(),
    },
    {
      id: site.id,
      build: script(site.scripts.build),
      test: Object.values(gates)[0] ?? script(site.scripts.build),
    },
  );
  const project = defineReleaseProject({
    ...projectInput,
    id: site.id,
    observation: {
      enabled: true,
      ...(input.observation ?? { deploymentId: 'primary', environment: 'production' }),
    },
    processSupervisor: createStaticSupervisor(),
    processes: [],
    /*
     * Built where it is deployed, and delivered: a site's sources hold what a node does not —
     * media in Git LFS, the toolchain of the machine that writes it — and its files are the same
     * bytes on every machine, so the node receives them and builds nothing.
     */
    buildMode: 'portable-artifact',
    buildSite: 'producer',
    componentCommands: { gates, builds },
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          kind: 'static',
          id: site.target,
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [SITE_PROBE],
          serving: site.serving,
        },
      ],
      routes: [{ targetId: site.target, ...site.route }],
    },
    hostApps: { enabled: true },
    probes,
  });
  const componentGraph = ComponentGraphSchema.parse({
    schemaVersion: 2,
    ignoredPaths: project.impact?.ignoredPaths ?? [],
    universalGates: [],
    universalProbes: probes.map((probe) => probe.id).sort(),
    databaseInputs: [],
    components: [
      {
        id: site.id,
        inputs: site.inputs,
        dependencies: [],
        gates: Object.keys(gates).sort(),
        builds: [build],
        outputs: [site.serving.root],
        processes: [],
        probes: [],
      },
    ],
  });
  return { declaration: site, project, componentGraph };
}
