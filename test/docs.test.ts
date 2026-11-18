import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { expect, test } from 'vitest';

function doc(path: string): string {
  expect(existsSync(path), `${path} exists`).toBe(true);
  return readFileSync(path, 'utf8');
}

const publicDocs = () => ['README.md',
  ...readdirSync('docs').filter((name) => name.endsWith('.md')).map((name) => `docs/${name}`)];

test('onboarding has two canonical guides and a feature-focused README', () => {
  const readme = doc('README.md');
  expect(readme).toContain('[Prerequisites](docs/PREREQUISITE.md)');
  expect(readme).toContain('[Getting started](docs/GETTING_STARTED.md)');
  expect(readme).not.toMatch(/```(?:bash|ini|ts)\b/);
  expect(doc('docs/GETTING_STARTED.md')).toContain('[Prerequisites](PREREQUISITE.md)');
  expect(doc('docs/GETTING_STARTED.md')).toContain('## 1. Clone and install');
  for (const old of ['PREREQUISITE.md', 'GETTING_STARTED.md', 'docs/QUICKSTART.md', 'docs/LIVE_TEST.md']) expect(existsSync(old)).toBe(false);
  expect(doc('docs/ACCOUNT_ACCESS.md')).not.toMatch(/```(?:bash|ini)\b/);
});

test('prerequisites explain management-account preparation and temporary credentials', () => {
  const prerequisites = doc('docs/PREREQUISITE.md');
  for (const required of ['root MFA', 'ALL features', 'SERVICE_CONTROL_POLICY', 'Single-Region instance',
    'AWS owned key', 'BootstrapAdministrator', 'AdministratorAccess', 'aws configure sso --profile management',
    'aws sso login --profile management', 'get-caller-identity', '11.10.0', '22.13', 'plus-address']) {
    expect(prerequisites, `prerequisites cover ${required}`).toContain(required);
  }
});

test('walkthrough retains setup, approval, verification and optional project delivery safeguards', () => {
  const guide = doc('docs/GETTING_STARTED.md');
  for (const required of ['git remote set-url --push origin disabled', 'projects: []', 'org-forge:preflight',
    'config:check', 'git diff --cached', 'awaiting-prerequisites', 'awaiting-approval', 'control-plane-installed',
    'ApproveFoundation', 'Reconcile', 'OrganizationAccountAccessRole', 'get-pipeline-execution',
    'OrgInfraAccountId', 'SourceAccountId', 'git remote get-url --push --all',
    'credential.UseHttpPath=true', 'HEAD:refs/heads/main', '--no-rebase', 'ParentZoneNameservers',
    'beta-admin', 'AuthorBridge', 'SourceDeploy', 'OrgForgeSourceDeploymentRoleArn',
    'identity.permissions.diagnostics', 'OrgForgeDiagnostics', 'management-debug', 'sso_session = org-forge-debug',
    '--trust <source-account-id>', '--profile project-source-deploy', '--profile project-source-author']) {
    expect(guide, `walkthrough covers ${required}`).toContain(required);
  }
  expect(guide).toMatch(/entire[^\n]*execution[^\n]*Succeeded/i);
  expect(guide).toMatch(/unchanged source/i);
  expect(guide).toMatch(/Author[^.]*cannot[^.]*SourceDeploy/);
  expect(guide).toMatch(/management credentials/i);
  expect(guide).toMatch(/each target[^.]*own[^.]*administrator/i);
});

test('project verification distinguishes repository, delivery and environment options', () => {
  const guide = doc('docs/GETTING_STARTED.md').replace(/\s+/g, ' ');
  expect(/For projects with a repository and delivery enabled/i.test(guide), 'scope foundation checks to enabled delivery').toBe(true);
  expect(/AuthorBridge roles are provided only for beta\/prod/i.test(guide), 'do not expect bridges in sandboxes').toBe(true);
  expect(/Account-only projects do not create a repository/i.test(guide), 'do not expect repositories for account-only projects').toBe(true);
});

test('public docs preserve budget, artifact encryption and shared-source authority warnings', () => {
  const prerequisites = doc('docs/PREREQUISITE.md').replace(/\s+/g, ' ');
  const guide = doc('docs/GETTING_STARTED.md').replace(/\s+/g, ' ');
  const architecture = doc('docs/ARCHITECTURE.md').replace(/\s+/g, ' ');
  const recovery = doc('docs/RECOVERY.md').replace(/\s+/g, ' ');
  expect(prerequisites).toMatch(/changing an existing budget's recipients.*replacement.*fail/i);
  expect(guide).toMatch(/SourceDeploy is intentionally administrative in the \*\*shared source account\*\*/i);
  expect(guide).toMatch(/not an enforced per-project isolation boundary/i);
  expect(architecture).toContain('AWS-managed `aws/s3`');
  expect(architecture).toContain('No customer-managed key or alias is provisioned');
  expect(recovery).toContain('old objects are not automatically re-encrypted');
  expect(recovery).toContain('Do not disable/delete the old key');
});

test('public docs describe users and real limitations, not internal test status', () => {
  for (const file of publicDocs()) {
    const contents = doc(file);
    expect(contents, file).not.toMatch(/acceptance (?:is still|remains) pending|R0[1-9]|R11|intermediate branch|deployment sign-off|No fresh organization bootstrap/);
    expect(contents, file).not.toMatch(/QUICKSTART\.md|LIVE_TEST\.md|README\.md#(?:create-the-management-profile|source-access-profiles|[1-5]-)/);
  }
});

test('reference docs retain access, ownership, cost and recovery boundaries', () => {
  const readme = doc('README.md');
  const architecture = doc('docs/ARCHITECTURE.md');
  const recovery = doc('docs/RECOVERY.md');
  for (const required of ['Identity Center', 'Control Tower', 'alertEmails', 'ECR']) expect(readme).toContain(required);
  for (const required of ['org-infra', 'source', 'GitOps', 'trust', 'management-owned permission set',
    'platform toolkit covers org-infra only', 'control-plane structure verified']) expect(architecture).toContain(required);
  expect(architecture).toMatch(/delegated[^.]*consumes (?:the )?owned|org-infra[^.]*consumes/i);
  expect(architecture).toMatch(/no separate[^.]*backend/i);
  for (const required of ['ROLLBACK', 'placeholder', '90-day', 'wrong account', 'CODE_ZIP',
    'closure-requested', 'already-requested', 'already-closed', '--decommissioned']) expect(recovery).toContain(required);
  expect(recovery).toMatch(/CloudFormation[^.]*authorit/i);
  expect(recovery).toMatch(/inactive[^.]*ownership|ownership[^.]*inactive/i);
});

function headingAnchors(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  const withoutCode = markdown.replace(/```[\s\S]*?```/g, '');
  for (const [, heading] of withoutCode.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const slug = heading.toLowerCase().replace(/[^\p{L}\p{N}_\-\s]/gu, '').replace(/\s/g, '-');
    const count = seen.get(slug) ?? 0;
    anchors.add(count ? `${slug}-${count}` : slug);
    seen.set(slug, count + 1);
  }
  return anchors;
}

test('public documentation links point to existing local files and headings', () => {
  for (const file of publicDocs()) {
    for (const [, link] of doc(file).matchAll(/\[[^\]]*\]\(([^\s)]+)\)/g)) {
      if (/^(?:https?:|mailto:)/.test(link)) continue;
      const [relative, anchor] = link.split('#');
      const target = relative ? resolve(dirname(file), decodeURIComponent(relative)) : resolve(file);
      expect(existsSync(target), `${file} → ${link}`).toBe(true);
      if (anchor && target.endsWith('.md')) {
        expect(headingAnchors(readFileSync(target, 'utf8')).has(decodeURIComponent(anchor)), `${file} → ${link}`).toBe(true);
      }
    }
  }
});
