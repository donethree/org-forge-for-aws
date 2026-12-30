import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App';

const estimates = [
  {
    accountId: '111122223333',
    status: 'available',
    amountUsd: 14.52,
    observedAt: '2026-12-24T18:00:00Z',
  },
  {
    accountId: '222233334444',
    status: 'available',
    amountUsd: 0,
    observedAt: '2026-12-24T18:00:00Z',
  },
  { accountId: '333344445555', status: 'unavailable' },
];
const button = (name: string) => screen.getByRole('button', { name });
const get = (value: unknown) => Response.json(value);

function setup(cost = () => get(estimates)) {
  const fetch = vi.fn(async (path: string, _init?: RequestInit) => {
    const responses: Record<string, () => Response | Promise<Response>> = {
      '/api/projects': () =>
        get([{ key: 'app', name: 'Example project', environments: [] }]),
      '/api/pipelines': () =>
        get([
          { arn: 'example-pipeline', name: 'Deploy', status: 'unavailable' },
        ]),
      '/api/accounts': () =>
        get([
          {
            accountId: '111122223333',
            name: 'Member',
            state: 'ACTIVE',
            associations: [],
          },
        ]),
      '/api/cost': cost,
      '/auth/logout': () => new Response(null, { status: 204 }),
    };
    if (!responses[path]) throw new Error(`Unexpected endpoint: ${path}`);
    return responses[path]();
  });
  vi.stubGlobal('fetch', fetch);
  render(<App />);
  return fetch;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.cookie = '__Host-portal-csrf=; Max-Age=0; Path=/';
});

it('keeps the closed message and offers the same-origin canonical sign-in entry', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  render(<App />);
  expect(
    await screen.findByRole('heading', { name: 'Portal unavailable' }),
  ).toBeTruthy();
  expect(
    screen.getByRole('link', { name: 'Sign in' }).getAttribute('href'),
  ).toBe('/auth');
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/projects']);
});

it('shows four read-only sections and only requests Cost on opening or explicit refresh', async () => {
  const fetch = setup();
  await screen.findByText('Example project');
  const nav = within(screen.getByRole('navigation'));
  expect(
    nav.getAllByRole('button').map((element) => element.textContent),
  ).toEqual(['Projects', 'Pipelines', 'Accounts', 'Cost']);
  fireEvent.click(button('Pipelines'));
  await screen.findByText('Deploy');
  fireEvent.click(button('Accounts'));
  await screen.findByText('Member');
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    '/api/projects',
    '/api/pipelines',
    '/api/accounts',
  ]);

  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(button('Cost'));
  });
  expect(screen.getByText('$14.52')).toBeTruthy();
  expect(screen.getByText('$0.00')).toBeTruthy();
  expect(screen.getByText('Estimated month-to-date (USD)')).toBeTruthy();
  expect(screen.getAllByText('2026-12-24T18:00:00Z')).toHaveLength(2);
  expect(
    within(
      screen.getByText('333344445555').closest('tr') as HTMLTableRowElement,
    ).getByText('Unavailable'),
  ).toBeTruthy();
  expect(
    screen
      .getAllByRole('button')
      .map((element) => element.textContent)
      .sort(),
  ).toEqual([
    'Accounts',
    'Cost',
    'Pipelines',
    'Projects',
    'Refresh',
    'Sign out',
  ]);
  expect(
    fetch.mock.calls.filter(([path]) => path === '/api/cost'),
  ).toHaveLength(1);
  expect(fetch.mock.lastCall?.[1]).toMatchObject({
    credentials: 'same-origin',
    cache: 'no-store',
  });

  await act(async () => {
    fireEvent.click(button('Refresh'));
  });
  expect(screen.getByText('$14.52')).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(3_600_000));
  expect(
    fetch.mock.calls.filter(([path]) => path === '/api/cost'),
  ).toHaveLength(2);
});

it.each([401, 403])(
  'removes all dashboard data and controls on an unauthorized %i',
  async (status) => {
    let calls = 0;
    setup(() =>
      ++calls === 1 ? get(estimates) : new Response(null, { status }),
    );
    await screen.findByText('Example project');
    fireEvent.click(button('Cost'));
    await screen.findByText('$14.52');
    fireEvent.click(button('Refresh'));
    await screen.findByRole('link', { name: 'Sign in' });
    expect(screen.queryByText('$14.52')).toBeNull();
    expect(screen.queryByText('111122223333')).toBeNull();
    expect(screen.queryByRole('navigation')).toBeNull();
  },
);

it('signs out through the existing CSRF-protected POST and clears rows', async () => {
  const proof = 'a'.repeat(43);
  document.cookie = `__Host-portal-csrf=${proof}; Path=/; Secure`;
  const fetch = setup();
  await screen.findByText('Example project');
  fireEvent.click(button('Sign out'));
  await screen.findByText('You are signed out.');
  expect(fetch.mock.lastCall).toEqual([
    '/auth/logout',
    {
      method: 'POST',
      headers: { 'X-Portal-CSRF': proof },
      credentials: 'same-origin',
      cache: 'no-store',
    },
  ]);
  expect(screen.queryByText('Example project')).toBeNull();
});
