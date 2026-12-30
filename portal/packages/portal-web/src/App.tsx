import { useCallback, useEffect, useRef, useState } from 'react';
import AppLayout from './components/AppLayout';
import { portalApi, PortalUnauthorized, signInPath } from './portal-api';

const sections = ['Projects', 'Pipelines', 'Accounts', 'Cost'] as const;
type Section = (typeof sections)[number];

async function readSection(section: Section, signal: AbortSignal) {
  switch (section) {
    case 'Projects':
      return { section, rows: await portalApi.projects(signal) };
    case 'Pipelines':
      return { section, rows: await portalApi.pipelines(signal) };
    case 'Accounts':
      return { section, rows: await portalApi.accounts(signal) };
    case 'Cost':
      return { section, rows: await portalApi.cost(signal) };
  }
}

type SectionData = Awaited<ReturnType<typeof readSection>>;
type View =
  | {
      kind:
        | 'checking'
        | 'closed'
        | 'signing-out'
        | 'signed-out'
        | 'sign-out-failed';
    }
  | { kind: 'loading' | 'unavailable'; section: Section }
  | ({ kind: 'ready' } & SectionData);

const usd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
});

function SectionRows(data: SectionData) {
  if (!data.rows.length) {
    return (
      <p>
        No{' '}
        {data.section === 'Cost'
          ? 'member accounts'
          : data.section.toLowerCase()}{' '}
        to display.
      </p>
    );
  }
  switch (data.section) {
    case 'Projects':
      return (
        <ul className="dashboard-list">
          {data.rows.map(({ key, name, sourceAccountId, environments }) => (
            <li key={key}>
              <h2>{name}</h2>
              <p>Project key: {key}</p>
              {sourceAccountId && <p>Source account: {sourceAccountId}</p>}
              {environments.length ? (
                <ul>
                  {environments.map((env) => (
                    <li key={env.key}>
                      {env.key}: {env.accountId}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>No environments registered.</p>
              )}
            </li>
          ))}
        </ul>
      );
    case 'Pipelines':
      return (
        <ul className="dashboard-list">
          {data.rows.map(
            ({
              arn,
              name,
              projectKey,
              status,
              executionStatus,
              updatedAt,
              stages,
            }) => (
              <li key={arn}>
                <h2>{name}</h2>
                <p>
                  {projectKey
                    ? `Project: ${projectKey}`
                    : 'Organization pipeline'}
                </p>
                <p>
                  {status === 'unavailable'
                    ? 'Unavailable'
                    : (executionStatus ?? 'No execution reported')}
                </p>
                {updatedAt && (
                  <p>
                    Last update: <time dateTime={updatedAt}>{updatedAt}</time>
                  </p>
                )}
                {!!stages?.length && (
                  <ul>
                    {stages.map((stage) => (
                      <li key={stage.name}>
                        {stage.name}: {stage.status ?? 'No status reported'}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ),
          )}
        </ul>
      );
    case 'Accounts':
      return (
        <ul className="dashboard-list">
          {data.rows.map(({ accountId, name, state, associations }) => (
            <li key={accountId}>
              <h2>{name}</h2>
              <p>
                {accountId} · {state}
              </p>
              {associations.length ? (
                <ul>
                  {associations.map(({ projectKey, kind, environmentKey }) => (
                    <li key={`${projectKey}:${kind}:${environmentKey ?? ''}`}>
                      {projectKey}:{' '}
                      {kind === 'source' ? 'Source' : environmentKey}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>No project association.</p>
              )}
            </li>
          ))}
        </ul>
      );
    case 'Cost':
      return (
        <div className="dashboard-table-wrap">
          <table className="dashboard-table">
            <thead>
              <tr>
                <th scope="col">Member account</th>
                <th scope="col">Estimated month-to-date (USD)</th>
                <th scope="col">Sample time (UTC)</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row) => (
                <tr key={row.accountId}>
                  <th scope="row">{row.accountId}</th>
                  {row.status === 'available' ? (
                    <>
                      <td>{usd.format(row.amountUsd)}</td>
                      <td>
                        <time dateTime={row.observedAt}>{row.observedAt}</time>
                      </td>
                    </>
                  ) : (
                    <>
                      <td>Unavailable</td>
                      <td>—</td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

export function App() {
  const [view, setView] = useState<View>({ kind: 'checking' });
  const pending = useRef<AbortController | null>(null);

  const load = useCallback(async (section: Section, initial = false) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    // Never retain previous rows on a retry, navigation, or denied request.
    setView(initial ? { kind: 'checking' } : { kind: 'loading', section });
    try {
      const result = await readSection(section, controller.signal);
      if (!controller.signal.aborted) setView({ kind: 'ready', ...result });
    } catch (error) {
      if (!controller.signal.aborted) {
        setView(
          error instanceof PortalUnauthorized
            ? { kind: 'closed' }
            : { kind: 'unavailable', section },
        );
      }
    }
  }, []);

  useEffect(() => {
    void load('Projects', true);
    return () => pending.current?.abort();
  }, [load]);

  const signOut = async () => {
    pending.current?.abort();
    setView({ kind: 'signing-out' });
    try {
      await portalApi.signOut();
      setView({ kind: 'signed-out' });
    } catch {
      setView({ kind: 'sign-out-failed' });
    }
  };

  if (view.kind === 'checking' || view.kind === 'signing-out') {
    return (
      <AppLayout>
        <p role="status">
          {view.kind === 'checking'
            ? 'Checking portal access…'
            : 'Signing out…'}
        </p>
      </AppLayout>
    );
  }
  if (!('section' in view)) {
    return (
      <AppLayout>
        <h1>Portal unavailable</h1>
        {view.kind === 'signed-out' && <p>You are signed out.</p>}
        {view.kind === 'sign-out-failed' && (
          <p role="alert">Sign-out could not be confirmed.</p>
        )}
        <a className="dashboard-control" href={signInPath}>
          Sign in
        </a>
      </AppLayout>
    );
  }

  const section = view.section;
  return (
    <AppLayout>
      <div className="dashboard-bar">
        <nav aria-label="Dashboard sections" className="dashboard-nav">
          {sections.map((name) => (
            <button
              type="button"
              className="dashboard-control"
              key={name}
              aria-current={name === section ? 'true' : undefined}
              onClick={() => {
                if (name !== section) void load(name);
              }}
            >
              {name}
            </button>
          ))}
        </nav>
        <button type="button" className="dashboard-control" onClick={signOut}>
          Sign out
        </button>
      </div>
      <div className="dashboard-heading">
        <h1>{section}</h1>
        <button
          type="button"
          className="dashboard-control"
          disabled={view.kind === 'loading'}
          onClick={() => void load(section)}
        >
          Refresh
        </button>
      </div>
      {section === 'Cost' && (
        <p>Current UTC month. Estimates can lag and are not final charges.</p>
      )}
      {view.kind === 'loading' && <p role="status">Loading…</p>}
      {view.kind === 'unavailable' && (
        <p role="alert">{section} data unavailable.</p>
      )}
      {view.kind === 'ready' && <SectionRows {...view} />}
    </AppLayout>
  );
}
