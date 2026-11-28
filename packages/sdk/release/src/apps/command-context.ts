import type { AppsOperator } from './resident-authority.ts';
export interface AppsCommandContext {
  args: string[];
  interactive: boolean;
  write: (text: string) => void;
  operator: () => Promise<AppsOperator>;
  columns?: () => number;
  rows?: () => number;
  readKey?: () => string | null;
  refreshMs?: number;
  maxRefreshes?: number;
}
