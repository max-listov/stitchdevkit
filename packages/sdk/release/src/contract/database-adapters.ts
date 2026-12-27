import type {
  DatabaseMaintenanceOperatorInput,
  DatabaseMaintenanceOperatorValidation,
  DatabaseMaintenanceRecoveryValidation,
  DatabaseMaintenanceUnchangedValidation,
} from '../deployment/database-maintenance-recovery-contract.ts';
import type { ReleaseCommand } from './command-schema.ts';
import type { ReleaseObservationIdentity } from './observation.ts';
import type { ReleaseProject } from './project.ts';

export interface DatabaseStatus {
  ready: boolean;
  pending: string[];
  details: string;
}

/**
 * Why one pending migration is allowed to run against the production database, as an adapter reports it.
 * The release records it as `MigrationSafetyEvidence` (engine/database-evidence-schema.ts), where the
 * compatibility fields are required.
 *
 * `sql-scan` means the migration SQL matched no unsafe pattern; `maintenance-verdict`
 * means a human reviewed exactly these bytes and recorded a checksum-bound reason.
 * The release receipt carries this list, so an operator reading an attempt can see
 * on what grounds each migration was admitted — not merely that it was.
 */
export interface AdapterMigrationSafety {
  migration: string;
  basis: 'sql-scan' | 'maintenance-verdict' | 'compatibility-verdict';
  reason: string | null;
  /** Optional for source compatibility with adapters written before compatibility evidence. */
  compatibility?: 'legacy-undetermined' | 'online-compatible' | 'maintenance-required';
  /** Exact migration bytes judged by a compatibility verdict. */
  sha256?: string | null;
}

/**
 * What an adapter knows about dangerous migrations, exposed so the same judgement
 * can be made before the release spends anything.
 *
 * The verdict itself never moves: production stays authoritative because only it
 * knows what is still pending. This is the part that does not need a database —
 * the SQL and the reviewed verdicts both live in the repository, and a migration
 * that matches the pattern without a verdict is refused on production every time.
 */
export interface MigrationSafetyPolicy {
  migrationsRoot: string;
  migrationFile: string;
  unsafeSqlPattern: string;
  /*
   * Names only. Whether a verdict still matches the reviewed bytes is asked
   * where the file can be read exactly, so the hash and the reason are not
   * surface anyone outside the adapter reads.
   */
  reviewedMigrations: string[];
  /**
   * Whether every incoming migration needs a compatibility or maintenance verdict, as production
   * demands once the adapter declares compatibility verdicts. Absent: only unsafe SQL needs one.
   */
  compatibilityVerdictsRequired?: boolean;
  /**
   * Migration IDs removed locally after a historical squash whose rows remain in the database
   * ledger and are admitted only as an exact set during diverged status inspection.
   */
  squashedMigrations?: string[];
}

/**
 * Where a database adapter looks, and which database it reaches when it looks.
 *
 * It used to receive a path and nothing else, which left the connection to
 * whatever the surrounding process happened to have in its environment. On a
 * node running a preview with a database of its own that is the wrong database:
 * the deployment was separated from production everywhere except in the tool
 * that inspects it and judges whether its migrations are safe to apply.
 *
 * The environment is the release's own, assembled from the node binding, so an
 * adapter that runs a command runs it against the database this deployment was
 * issued.
 */
export interface ReleaseDatabaseInspectionContext {
  releaseRoot: string;
  environment: Readonly<Record<string, string>>;
}

export interface ReleaseDatabaseAdapter {
  id: string;
  inspect(context: ReleaseDatabaseInspectionContext): Promise<DatabaseStatus>;
  assertSafe(
    context: ReleaseDatabaseInspectionContext,
    status: DatabaseStatus,
  ): Promise<AdapterMigrationSafety[]>;
  /** How a migration of the source is judged; null when the source holds none the release applies. */
  safetyPolicy(): MigrationSafetyPolicy | null;
}

/** An adapter of a source that always holds the migrations the release applies. */
export interface JudgingDatabaseAdapter extends ReleaseDatabaseAdapter {
  safetyPolicy(): MigrationSafetyPolicy;
}

export interface DatabaseMaintenanceInspection {
  surface: 'active' | 'inactive';
  processes: Record<string, 'running' | 'stopped'>;
  details: string;
}

export interface DatabaseBackupEvidence {
  id: string;
  digest: string;
}

/**
 * The releases whose maintenance backups must stay once a release activated and verified.
 *
 * `keep` names the release that just activated, its production predecessor (the release that
 * served when it was prepared: the automatic and the default `devkit rollback` target), and every
 * release whose maintenance window is not closed. A backup of any other release is no rollback's.
 */
export interface DatabaseBackupRetention {
  keep: readonly string[];
}

/** What one retention pass did; a backup it could not remove is a failure, not a refusal. */
export interface DatabaseBackupRetentionReport {
  /** Releases whose backup the pass removed. */
  removed: string[];
  /** Backups that were to go and are still there, each with its cause. */
  failures: { sha: string; reason: string }[];
}

export interface ReleaseDatabaseMaintenanceContext {
  project: ReleaseProject;
  sha: string;
  releaseRoot: string;
  stateRoot: string;
  environment: Readonly<Record<string, string>>;
  pendingMigrations: string[];
  processes: string[];
  /**
   * Name a step of the project's own work inside a maintenance step (`verify-backup/restore`):
   * the operator watching the window reads it as it starts and ends, and the stage's account of
   * its time names it. Outside a release stage the action simply runs.
   */
  step<T>(id: string, action: () => Promise<T>): Promise<T>;
}

/**
 * Consumer-owned production mechanics for a database maintenance boundary.
 *
 * DevKit owns ordering and durable evidence. The consumer owns how its public
 * maintenance surface, process supervisor and database backup are implemented.
 */
export interface ReleaseDatabaseMaintenanceCapability {
  id: string;
  processes: string[];
  inspect(
    context: ReleaseDatabaseMaintenanceContext,
  ): Promise<DatabaseMaintenanceInspection>;
  enter(context: ReleaseDatabaseMaintenanceContext): Promise<void>;
  quiesce(context: ReleaseDatabaseMaintenanceContext): Promise<void>;
  /** Idempotent by release SHA: retry returns the same logical backup evidence. */
  backup(context: ReleaseDatabaseMaintenanceContext): Promise<DatabaseBackupEvidence>;
  verifyBackup(
    context: ReleaseDatabaseMaintenanceContext,
    backup: DatabaseBackupEvidence,
  ): Promise<void>;
  /**
   * Read-only recovery proof after mutation: authenticate the retained backup,
   * applied migration inventory and actual target schema. The pre-mutation
   * verifyBackup may require stopped writers and must not be reused here.
   */
  verifyRecovery?(
    context: ReleaseDatabaseMaintenanceContext,
    backup: DatabaseBackupEvidence,
  ): Promise<DatabaseMaintenanceRecoveryValidation>;
  /**
   * Read-only proof while writers remain stopped after a migration command refused. Authenticate
   * the retained backup and compare the complete protected state: schema, data and migration
   * history. Pending migration names or row counts alone cannot establish this equality.
   */
  verifyUnchanged?(
    context: ReleaseDatabaseMaintenanceContext,
    backup: DatabaseBackupEvidence,
  ): Promise<DatabaseMaintenanceUnchangedValidation>;
  /** Authenticate an explicitly selected owner-authorized external restoration. Read-only;
   * this never substitutes for a stopped-writer database equality proof. */
  verifyOperatorRecovery?(
    context: ReleaseDatabaseMaintenanceContext,
    input: DatabaseMaintenanceOperatorInput,
  ): Promise<DatabaseMaintenanceOperatorValidation>;
  /**
   * Idempotently restore the exact pre-maintenance surface and process state.
   * Used before migration entry, or after verifyUnchanged positively proves a refused command
   * left the protected database untouched. Command failure alone never authorizes restoration.
   */
  recoverBeforeMutation(
    context: ReleaseDatabaseMaintenanceContext,
    previous: DatabaseMaintenanceInspection,
  ): Promise<void>;
  exit(context: ReleaseDatabaseMaintenanceContext): Promise<void>;
  /**
   * Remove the backups of earlier windows that `retention.keep` does not name. Called once a
   * release whose window exited is verified; whatever it throws or reports as a failure is said in
   * the release output and recorded on the window, and never fails the release.
   */
  retainBackups?(
    context: ReleaseDatabaseMaintenanceContext,
    retention: DatabaseBackupRetention,
  ): Promise<DatabaseBackupRetentionReport>;
}

/** Which deployment an ephemeral database belongs to, and where it may write. */
export interface ReleaseEphemeralDatabaseContext {
  identity: ReleaseObservationIdentity;
  /** The names the project declared for it; a value outside this set is refused. */
  environmentNames: readonly string[];
  stateRoot: string;
}

/** What the database says about the product data a release needs to exist. */
export type ReleaseSeedState = 'present' | 'absent';

export interface ReleaseSeedInspectionContext {
  project: ReleaseProject;
  sha: string;
  releaseRoot: string;
  stateRoot: string;
  environment: Readonly<Record<string, string>>;
}

/**
 * `ordering` places the migrate stage relative to candidate builds.
 *
 * `build-before-migrate` (the default) proves the candidate buildable before any
 * production mutation. `migrate-before-build` exists for projects whose build reads
 * the database — a prerendering frontend cannot compile against a column that does
 * not exist yet. In that mode the safety scan and maintenance verdicts are the only
 * protection for the still-running old code, so `assertSafe` remains mandatory and
 * runs on the exact-SHA worktree before the migrate command.
 */
export interface ReleaseDatabaseCapability {
  adapter: ReleaseDatabaseAdapter;
  migrate: ReleaseCommand;
  seed?: ReleaseCommand;
  /**
   * Whether the product data is already there — asked of the database itself.
   *
   * The seed decision used to be "is there an active release", which answers a
   * different question: *has anything ever been deployed here*. The two agree
   * until the moment they matter, which is when a database is recreated under a
   * live release. Then the engine sees a release, concludes the data is present,
   * and activates a candidate whose verification depends on data nobody put
   * there — and the only supported path left to an operator is to run the seed
   * command by hand inside a prepared release directory.
   *
   * Declared by the consumer because only the consumer knows what "seeded"
   * means for its product; a capability that does not declare it keeps the
   * previous behaviour exactly, so this reaches nobody who did not ask.
   */
  inspectSeed?: (context: ReleaseSeedInspectionContext) => Promise<ReleaseSeedState>;
  /**
   * How this project gives an ephemeral deployment a database of its own.
   *
   * The node decides *whether* — a preview gets one, a persistent deployment
   * keeps the one it was pointed at — and the consumer decides *how*, because
   * only the consumer knows its engine. Declared as a pair, because a database
   * that can be created and not dropped is a leak with a schedule: the node
   * takes the binding back at the same moment it takes the port back.
   *
   * A capability that declares none gives previews no database of their own,
   * which is exactly what every project had before this and is said by absence
   * rather than by a default that quietly shares production.
   */
  ephemeral?: {
    /** Values for the names the project declared, for exactly this deployment. */
    provision: (
      context: ReleaseEphemeralDatabaseContext,
    ) => Promise<Record<string, string>>;
    /** Idempotent: a database dropped twice is dropped once. */
    release: (context: ReleaseEphemeralDatabaseContext) => Promise<void>;
  };
  /**
   * The application applies its own tables when it opens the database, so no release can say
   * whether something is pending. The restore point is then taken before every release that
   * touches the database, and not only before a pending migration.
   */
  appliedByApplication?: boolean;
  ordering?: 'build-before-migrate' | 'migrate-before-build';
  /** Additive opt-in; absent consumers retain the pre-compatibility lifecycle. */
  maintenance?: ReleaseDatabaseMaintenanceCapability;
}
