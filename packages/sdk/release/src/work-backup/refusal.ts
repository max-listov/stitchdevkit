import { CodedError } from '../../../src/coded-error.ts';

export type WorkBackupRefusalCode =
  | 'work-backup-not-set'
  | 'work-backup-no-projects-folder'
  | 'work-backup-tool-missing'
  | 'work-backup-key-unusable'
  | 'work-backup-running'
  | 'work-backup-store-unreachable'
  | 'work-backup-store-failed'
  | 'work-backup-store-damaged'
  | 'work-backup-disk-short'
  | 'work-backup-quota'
  | 'work-backup-snapshot-unknown'
  | 'work-backup-folder-unknown'
  | 'work-backup-into-not-empty';

export class WorkBackupRefusal extends CodedError<WorkBackupRefusalCode> {
  constructor(code: WorkBackupRefusalCode, said: string, options?: ErrorOptions) {
    super(code, `${code}: ${said}`, options);
  }
}
