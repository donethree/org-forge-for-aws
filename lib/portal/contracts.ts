/** Verified installation identifiers; names and desired configuration are not authorization evidence. */
export type PortalEntitlement = {
  identityStoreId: string;
  instanceArn: string;
  groupId: string;
  permissionSetArn: string;
  orgInfraAccountId: string;
  identityCenterRegion: string;
};

export type PortalSamlBinding = {
  registeredAcsUrl: string;
  issuer: string;
  entryPoint: string;
  signingCertificates: string[];
  subjectAttribute: string;
};

/** Backend-only versioned projection. T6 must own proof of every included identity. */
export type PortalDataBinding = {
  version: 1;
  managementAccountId: string;
  orgInfraAccountId: string;
  homeRegion: string;
  organizationPipelineArn: string;
  projects: readonly {
    key: string;
    name: string;
    sourceAccountId?: string;
    environments: readonly { key: string; accountId: string }[];
  }[];
  projectPipelines: readonly {
    projectKey: string;
    arn: string;
    /** Explicitly registered and ownership-verified; required only for cross-account targets. */
    readRoleArn?: string;
  }[];
};

export type PortalReleaseCoordinates = {
  installationId: string;
  orgInfraAccountId: string;
  homeRegion: string;
  revision: string;
};

export type PortalReleaseManifest = PortalReleaseCoordinates & {
  version: 1;
  templates: {
    regionalClosed: 'templates/regional-closed.json';
    regionalBoundClosed: 'templates/regional-bound-closed.json';
    regionalPayerClosed: 'templates/regional-payer-closed.json';
    regionalDefault: 'templates/regional-default.json';
    edgeDefault: 'templates/edge-default.json';
    managementReaders: 'templates/management-readers.json';
    custom?: {
      zone: 'templates/zone.json';
      certificate: 'templates/certificate.json';
      edgeStaged: 'templates/edge-staged.json';
      edgeActive: 'templates/edge-active.json';
      regionalCustom: 'templates/regional-custom.json';
    };
  };
  artifacts: { path: string; sha256: string }[];
};

export type PortalClosedFoundationData = Omit<PortalDataBinding, 'projects' | 'projectPipelines'> & {
  projects: readonly Pick<PortalDataBinding['projects'][number], 'key' | 'name' | 'environments'>[];
  projectPipelines: [];
};

/** Closed candidate only. Neither a foundation projection nor an empty map attests to portal ownership, absence, or durable closure. */
export type PortalDeploymentBindings = PortalReleaseCoordinates & {
  version: 1;
  mode: 'closed';
  ownedStacks: Record<string, never>;
  data: PortalClosedFoundationData;
};
