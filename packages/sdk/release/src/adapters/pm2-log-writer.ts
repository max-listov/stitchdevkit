/** PM2 formats fork-mode lines in the daemon's timezone; Z records its actual offset. */
const PM2_LOG_DATE_FORMAT = 'YYYY-MM-DDTHH:mm:ss.SSSZ';

export const PM2_LOG_WRITER_CONFIGURATION = {
  exec_mode: 'fork',
  log_date_format: PM2_LOG_DATE_FORMAT,
};

export function hasCanonicalPm2LogWriter(environment: {
  exec_mode?: string;
  log_date_format?: string;
  time?: boolean;
  log_type?: string;
}): boolean {
  return (
    environment.exec_mode === 'fork_mode' &&
    environment.log_date_format === PM2_LOG_DATE_FORMAT &&
    environment.time !== true &&
    environment.log_type !== 'json'
  );
}
