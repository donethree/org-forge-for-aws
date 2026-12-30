export interface ProjectRow {
  key: string;
  name: string;
  sourceAccountId?: string;
  environments: { key: string; accountId: string }[];
}

export interface PipelineRow {
  arn: string;
  name: string;
  projectKey?: string;
  status: 'available' | 'unavailable';
  executionStatus?: string;
  updatedAt?: string;
  stages?: { name: string; status?: string }[];
}

export interface AccountRow {
  accountId: string;
  name: string;
  state: string;
  associations: {
    projectKey: string;
    kind: 'source' | 'environment';
    environmentKey?: string;
  }[];
}

export type CostRow = { accountId: string } & (
  | { status: 'available'; amountUsd: number; observedAt: string }
  | { status: 'unavailable'; amountUsd?: never; observedAt?: never }
);

export const signInPath = '/auth';

export class PortalUnauthorized extends Error {}

async function read<T>(path: string, signal: AbortSignal): Promise<T[]> {
  const response = await fetch(path, {
    signal,
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (response.status === 401 || response.status === 403)
    throw new PortalUnauthorized();
  if (!response.ok) throw new Error('Portal data unavailable');
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error('Portal data unavailable');
  return rows;
}

export const portalApi = {
  projects: (signal: AbortSignal) => read<ProjectRow>('/api/projects', signal),
  pipelines: (signal: AbortSignal) =>
    read<PipelineRow>('/api/pipelines', signal),
  accounts: (signal: AbortSignal) => read<AccountRow>('/api/accounts', signal),
  cost: (signal: AbortSignal) => read<CostRow>('/api/cost', signal),
  async signOut(): Promise<void> {
    const proof = document.cookie
      .split(/;\s*/)
      .map(
        (cookie) =>
          /^__Host-portal-csrf=([A-Za-z0-9_-]{43})$/.exec(cookie)?.[1],
      )
      .filter(Boolean);
    if (proof.length !== 1 || !proof[0])
      throw new Error('Sign-out could not be confirmed.');
    const response = await fetch('/auth/logout', {
      method: 'POST',
      headers: { 'X-Portal-CSRF': proof[0] },
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (response.status !== 204)
      throw new Error('Sign-out could not be confirmed.');
  },
};
