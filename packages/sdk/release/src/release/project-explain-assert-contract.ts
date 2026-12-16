import type { RouteExposure } from '../contract/routing.ts';
import type { TrafficSwitchingExplanation } from '../contract/traffic-switching.ts';
import type { ReleaseExplainReader } from './project-explain-schema.ts';

export interface ReleasePlanCommandExpectation {
  readonly executable?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly phase?: 'prepare' | 'validate';
  readonly execution?: 'source' | 'target';
}

export interface ReleasePlanRoleExpectation {
  readonly kind?: 'systemd' | 'docker' | 'static' | 'process';
  readonly process?: string | null;
  readonly unit?: string | null;
  readonly executable?: string | null;
  readonly cwd?: string | null;
  readonly launcher?: string | null;
  readonly launcherArgs?: readonly string[];
  readonly args?: readonly string[];
  readonly portEnv?: readonly string[];
  readonly singleInstance?: boolean | { readonly maxPauseMs: number } | null;
  readonly exclusiveResource?: string | null;
  readonly dependsOn?: readonly string[];
  readonly probes?: readonly string[];
}

export interface ReleasePlanComponentExpectation {
  readonly inputsInclude?: readonly string[];
  readonly outputs?: readonly string[];
  readonly dependencies?: readonly string[];
  readonly gates?: readonly string[];
  readonly builds?: readonly string[];
  readonly probes?: readonly string[];
}

export interface ReleasePlanProbeExpectation {
  readonly phase?: 'pre-activation' | 'post-activation' | 'public';
  readonly process?: string;
}

export interface ReleasePlanRouteExpectation {
  readonly targetId?: string;
  readonly pathPrefix?: string;
  readonly exposure?: RouteExposure | null;
  readonly loggingOwner?: string;
}

export interface ReleasePlanTrafficSwitchingExpectation {
  readonly strategy?: 'disruptive' | 'zero-downtime';
  readonly release?: TrafficSwitchingExplanation['release'];
  readonly routes?: readonly string[];
  readonly roleModes?: Readonly<Record<string, 'overlap' | 'pause' | 'unrouted'>>;
  readonly refusalCode?: string | null;
}

/** Semantic expectations for a `release-explain/v1` plan, immune to additive DevKit fields. */
export interface ReleasePlanExpectation {
  readonly id?: string;
  readonly branch?: string;
  readonly environment?: string | null;
  readonly deploymentId?: string | null;
  readonly buildMode?: string;
  readonly buildSite?: string;
  readonly roles?:
    | Readonly<Record<string, ReleasePlanRoleExpectation>>
    | readonly string[];
  readonly exactRoles?: boolean;
  readonly components?:
    | Readonly<Record<string, ReleasePlanComponentExpectation>>
    | readonly string[];
  readonly exactComponents?: boolean;
  readonly universalGates?: readonly string[];
  readonly universalProbes?: readonly string[];
  readonly commands?: Readonly<
    Partial<
      Record<
        'gates' | 'install' | 'sourceInstall' | 'generate' | 'build' | 'preflight',
        ReleasePlanCommandExpectation
      >
    >
  >;
  readonly gates?:
    | Readonly<Record<string, ReleasePlanCommandExpectation>>
    | readonly string[];
  readonly exactGates?: boolean;
  readonly builds?:
    | Readonly<Record<string, ReleasePlanCommandExpectation>>
    | readonly string[];
  readonly exactBuilds?: boolean;
  readonly probes?:
    | Readonly<Record<string, ReleasePlanProbeExpectation>>
    | readonly string[];
  readonly exactProbes?: boolean;
  readonly routes?:
    | Readonly<Record<string, ReleasePlanRouteExpectation>>
    | readonly string[];
  readonly exactRoutes?: boolean;
  readonly environmentNames?: {
    readonly required?: readonly string[];
    readonly ports?: readonly string[];
    readonly database?: readonly string[];
  };
  readonly migrations?: {
    readonly engine?: string;
    readonly root?: string;
    readonly lockFile?: string;
    readonly squashedMigrations?: readonly string[];
  } | null;
  readonly trafficSwitching?: ReleasePlanTrafficSwitchingExpectation | null;
}

export interface ReleasePlanViolation {
  readonly path: string;
  readonly expected: unknown;
  readonly actual: unknown;
  readonly message: string;
}

export interface ReleasePlanCheckResult {
  readonly ok: boolean;
  readonly explain: ReleaseExplainReader;
  readonly violations: readonly ReleasePlanViolation[];
}
