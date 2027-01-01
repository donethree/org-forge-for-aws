/**
 * Operation details for PortalApi
 */
export const OPERATION_DETAILS = {
  accounts: {
    path: '/api/accounts',
    method: 'GET',
  },
  acsClosed: {
    path: '/auth/saml/acs',
    method: 'POST',
  },
  apiClosed: {
    path: '/api',
    method: 'GET',
  },
  authClosed: {
    path: '/auth',
    method: 'GET',
  },
  cost: {
    path: '/api/cost',
    method: 'GET',
  },
  loginClosed: {
    path: '/auth/login',
    method: 'GET',
  },
  pipelines: {
    path: '/api/pipelines',
    method: 'GET',
  },
  portalClosed: {
    path: '/',
    method: 'GET',
  },
  projects: {
    path: '/api/projects',
    method: 'GET',
  },
} as const;

/**
 * Type for all operation names as a string union
 */
export type Operations = keyof typeof OPERATION_DETAILS;
