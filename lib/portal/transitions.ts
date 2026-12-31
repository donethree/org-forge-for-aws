import type { PortalConfig } from '../config/portal.js';

export type PortalTransition = 'none' | 'close' | 'serve-default' | 'prepare-zone' | 'await-delegation' | 'stage-alias' | 'activate-custom' | 'restore-default';

type SubscriptionReadback = {
  outcome: 'observed'; region: string; arn: string; status: string; currentTier: string; resourceArns: readonly string[];
} | { outcome: 'missing' | 'failed' | 'quota' | 'region-denied' };
type Alias = { hostname: string; hostedZoneId: string; certificateArn: string };
type CanonicalHistory = { state: 'known'; host: string } | { state: 'never-opened' } | { state: 'unknown' };
type Ingress = {
  mode: 'closed'; boundDistributionArn?: string;
  /** Verified durable history for this installation/distribution; omission means unknown, not first install. */
  canonicalHistory?: CanonicalHistory;
} | { mode: 'open'; canonicalHost: string; boundDistributionArn: string };
type Installed = {
  installation: 'installed'; orgInfraAccountId: string; homeRegion: string;
  edge?: { distributionArn: string; webAclArn: string; subscriptionArn: string; defaultHost: string; alias?: Alias };
  ingress: Ingress;
  subscription?: SubscriptionReadback;
  zone?: { hostname: string; id: string; nameServers: readonly string[] };
  certificate?: { arn: string; hostname: string; hostedZoneId: string; status: string };
  delegation?: { outcome: 'observed'; hostname: string; nameServers: readonly string[] } | { outcome: 'withdrawn'; hostname: string } | { outcome: 'unknown' };
  https: readonly { host: string; distributionArn: string }[];
  registeredAcsUrl?: string;
  closure?: { mode: 'closed'; durable: boolean; apiDenied: boolean; signInDenied: boolean };
};

/** Trusted, same-installation readbacks only. This planner does not produce or authenticate them. */
export type PortalDeploymentEvidence = { installation: 'absent' } | { installation: 'unknown' } | Installed;

const EDGE_REGION = 'us-east-1';
const acs = (host: string) => `https://${host}/auth/saml/acs`;
const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && new Set(a).size === a.length && new Set(b).size === b.length && a.every((v) => b.includes(v));
const normalizeNs = (servers: readonly string[]) => servers.map((ns) => ns.toLowerCase().replace(/\.$/, ''));
const idSuffix = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';

function hasOwnedBinding(live: Installed): boolean {
  const { edge, orgInfraAccountId: id, ingress } = live;
  if (!edge || !/^\d{12}$/.test(id) || !/^[a-z]{2}(?:-[a-z0-9]+)+-[0-9]+$/.test(live.homeRegion)) return false;
  return new RegExp(`^arn:aws:cloudfront::${id}:distribution/E[A-Z0-9]{1,31}$`).test(edge.distributionArn) &&
    new RegExp(`^arn:aws:wafv2:${EDGE_REGION}:${id}:global/webacl/[A-Za-z0-9_-]{1,128}/${idSuffix}$`).test(edge.webAclArn) &&
    new RegExp(`^arn:aws:pricingplanmanager:${EDGE_REGION}:${id}:subscription/[A-Za-z0-9-]{1,128}$`).test(edge.subscriptionArn) &&
    /^d[a-z0-9]{1,62}\.cloudfront\.net$/.test(edge.defaultHost) && ingress.boundDistributionArn === edge.distributionArn;
}

function validZone(live: Installed, hostname: string): boolean {
  const zone = live.zone;
  return !!zone && zone.hostname === hostname && /^Z[A-Z0-9]{1,31}$/.test(zone.id) &&
    zone.nameServers.length === 4 && new Set(normalizeNs(zone.nameServers)).size === 4 &&
    normalizeNs(zone.nameServers).every((ns) => /^ns-[0-9]+\.awsdns-[0-9]+\.(?:com|net|org|co\.uk)$/.test(ns));
}

function hasExactFreeSubscription(live: Installed): boolean {
  const { edge, subscription } = live;
  if (!edge || subscription?.outcome !== 'observed' || subscription.region !== EDGE_REGION || subscription.arn !== edge.subscriptionArn ||
      subscription.status !== 'ACTIVE' || subscription.currentTier !== 'FREE') return false;
  const arns = [edge.distributionArn, edge.webAclArn];
  if (edge.alias) {
    if (!validZone(live, edge.alias.hostname) || live.zone!.id !== edge.alias.hostedZoneId || edge.defaultHost === edge.alias.hostname) return false;
    arns.push(`arn:aws:route53:::hostedzone/${live.zone!.id}`);
  }
  return sameSet(subscription.resourceArns, arns);
}

function exactDelegation(live: Installed, hostname: string): boolean {
  const d = live.delegation;
  return validZone(live, hostname) && d?.outcome === 'observed' && d.hostname === hostname &&
    sameSet(normalizeNs(d.nameServers), normalizeNs(live.zone!.nameServers));
}

function verifiedHttps(live: Installed, host: string): boolean {
  const matches = live.https.filter((proof) => proof.host === host);
  return matches.length === 1 && matches[0].distributionArn === live.edge?.distributionArn;
}

function healthyCustom(live: Installed, hostname: string): boolean {
  const alias = live.edge?.alias;
  const cert = live.certificate;
  return !!alias && !!cert && alias.hostname === hostname && cert.hostname === hostname && cert.status === 'ISSUED' &&
    cert.hostedZoneId === alias.hostedZoneId && cert.arn === alias.certificateArn &&
    new RegExp(`^arn:aws:acm:${EDGE_REGION}:${live.orgInfraAccountId}:certificate/${idSuffix}$`).test(cert.arn) &&
    exactDelegation(live, hostname) && verifiedHttps(live, hostname);
}

function durablyClosed(live: Installed): boolean {
  return live.ingress.mode === 'closed' && live.closure?.mode === 'closed' && live.closure.durable === true &&
    live.closure.apiDenied === true && live.closure.signInDenied === true;
}

/** A pure decision, not an executor. No new host, paid tier, replacement, fallback or deletion is inferred. */
export function planPortalTransition(config: PortalConfig, live: PortalDeploymentEvidence): PortalTransition {
  if (live.installation === 'unknown') throw new Error('portal installation readback is unavailable');
  if (live.installation === 'absent') return config.enabled && !config.suspended ? 'close' : 'none';
  if (!config.enabled) {
    if (!durablyClosed(live)) throw new Error('portal removal requires durable closure of API and sign-in');
    return 'none';
  }
  if (config.suspended) return durablyClosed(live) ? 'none' : 'close';
  if (!live.edge || !hasOwnedBinding(live) || !hasExactFreeSubscription(live) || !verifiedHttps(live, live.edge.defaultHost)) return 'close';

  const { defaultHost, alias } = live.edge;
  const { ingress } = live;
  let canonical: string | undefined;
  if (ingress.mode === 'open') canonical = ingress.canonicalHost;
  else if (ingress.canonicalHistory?.state === 'known' && typeof ingress.canonicalHistory.host === 'string') canonical = ingress.canonicalHistory.host;
  else if (ingress.canonicalHistory?.state !== 'never-opened') return 'close';
  const hostname = config.hostname?.toLowerCase();
  const defaultAcsReady = live.registeredAcsUrl === acs(defaultHost);
  if (canonical !== undefined && canonical !== defaultHost && canonical !== alias?.hostname) return 'close';
  if (hostname && ((live.zone && live.zone.hostname !== hostname) || (alias && alias.hostname !== hostname))) {
    throw new Error('restore the default portal and retire the previous alias before selecting a new hostname');
  }

  if (canonical && canonical !== defaultHost) {
    if (!hostname && defaultAcsReady) return 'restore-default';
    if (!healthyCustom(live, canonical) || live.registeredAcsUrl !== acs(canonical)) return 'close';
    if (ingress.mode === 'open') return 'none';
    return hostname === canonical ? 'activate-custom' : 'close';
  }
  if (hostname && alias && healthyCustom(live, hostname) && live.registeredAcsUrl === acs(hostname)) return 'activate-custom';
  if (canonical === defaultHost && !defaultAcsReady) return 'close';
  if (ingress.mode === 'closed' && defaultAcsReady) return 'serve-default';
  if (!hostname) return canonical === defaultHost ? 'none' : 'close';
  if (!live.zone) return 'prepare-zone';
  if (!exactDelegation(live, hostname)) return 'await-delegation';
  return alias ? (canonical === defaultHost ? 'none' : 'close') : 'stage-alias';
}

/** Detach the alias/zone subscription binding only; this never authorizes zone deletion. */
export function canDetachPortalAlias(config: PortalConfig, live: PortalDeploymentEvidence): boolean {
  if (!config.enabled || config.suspended || config.hostname || live.installation !== 'installed' || !live.edge?.alias) return false;
  const { defaultHost, alias } = live.edge;
  return live.ingress.mode === 'open' && live.ingress.canonicalHost === defaultHost && live.registeredAcsUrl === acs(defaultHost) &&
    hasOwnedBinding(live) && hasExactFreeSubscription(live) && verifiedHttps(live, defaultHost) &&
    live.delegation?.outcome === 'withdrawn' && live.delegation.hostname === alias.hostname;
}
