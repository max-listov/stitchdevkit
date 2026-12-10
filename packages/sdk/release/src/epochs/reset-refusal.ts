/**
 * Why a reset is refused before the first file changes. The node maps each code to
 * `epoch-reset-<code>` in `node-epoch-refusal/v1`.
 */
type ResetRefusalCode = 'deploy-lock-held' | 'blocked-files' | 'inventory-drift';

export class EpochResetRefusal extends Error {
  readonly code: ResetRefusalCode;
  constructor(code: ResetRefusalCode, detail: string) {
    super(detail);
    this.name = 'EpochResetRefusal';
    this.code = code;
  }
}
