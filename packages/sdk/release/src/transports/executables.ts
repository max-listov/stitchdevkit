export interface TransportExecutables {
  ssh: string;
  scp: string;
  gh: string;
  bash: string;
}

export const defaultTransportExecutables: TransportExecutables = {
  ssh: 'ssh',
  scp: 'scp',
  gh: 'gh',
  bash: 'bash',
};
