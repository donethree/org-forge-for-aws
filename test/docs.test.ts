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
  expect(readme).toContain('[Git access](docs/GIT_ACCESS.md)');
  expect(readme).not.toMatch(/```(?:bash|ini|ts)\b/);
  expect(doc('docs/GETTING_STARTED.md')).toContain('[Prerequisites](PREREQUISITE.md)');
  expect(doc('docs/GETTING_STARTED.md')).toContain('## 1. Clone and install');
  for (const old of ['PREREQUISITE.md', 'GETTING_STARTED.md', 'docs/QUICKSTART.md', 'docs/LIVE_TEST.md']) expect(existsSync(old)).toBe(false);
  expect(doc('docs/GETTING_STARTED.md')).toContain('ORG_ACCOUNT_ACCESS.md#foundation-account-cli-setup');
  expect(doc('docs/GETTING_STARTED.md')).toContain('PROJECT_ACCOUNT_ACCESS.md#project-account-cli-setup');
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
    'ApproveFoundation', 'Reconcile', 'OrganizationAccountAccessRole',
    'git remote get-url --push --all',
    'ParentZoneNameservers',
    'identity.permissions.diagnostics', 'OrgForgeDiagnostics',
    'feature-branch pushes', 'A project does not need a pipeline',
    'GIT_ACCESS.md#organization-repository', 'GIT_ACCESS.md#project-repositories']) {
    expect(guide, `walkthrough covers ${required}`).toContain(required);
  }
  expect(guide).toMatch(/entire[^\n]*execution[^\n]*Succeeded/i);
  expect(guide).toMatch(/unchanged source/i);
  expect(guide).toMatch(/management credentials/i);
  expect(guide).not.toContain('## Admin-run first install');
});

test('Git Access owns organization and project Git workflows and pipeline approvals', () => {
  const git = doc('docs/GIT_ACCESS.md');
  const guide = doc('docs/GETTING_STARTED.md');
  const orgStart = git.indexOf('## Organization repository');
  const projectStart = git.indexOf('## Project repositories');
  expect(orgStart).toBeGreaterThan(-1);
  expect(projectStart).toBeGreaterThan(orgStart);
  const org = git.slice(orgStart, projectStart);
  const project = git.slice(projectStart);
  expect(git).toContain('pip install git-remote-codecommit');
  expect(git).not.toContain('credential.helper=');
  for (const required of ['--profile org-infra-admin', 'codecommit::${HOME_REGION}://org-infra-admin@organization',
    'HEAD:refs/heads/main', '--no-rebase', 'OrgForgeOrganizationPipeline', 'ApproveFoundation',
    'Reconcile', 'pnpm pipeline status --org', 'pnpm pipeline logs --org',
    'config/organization.generated.ts', 'ORG_ACCOUNT_ACCESS.md#choose-the-access-path-for-your-task']) expect(org, required).toContain(required);
  for (const required of ['--profile "$PROJECT_GIT_PROFILE"', 'git switch -c',
    'HEAD:refs/heads/feature/', 'codecommit::${REPO_REGION}://${PROJECT_GIT_PROFILE}@${PROJECT_REPOSITORY}', 'pull request', 'delivery.branch',
    'pnpm pipeline status --project', 'pnpm pipeline logs --project', 'pipelineDiagnostics',
    'PROJECT_ACCOUNT_ACCESS.md#project-account-cli-setup']) expect(project, required).toContain(required);
  for (const file of ['docs/ORG_ACCOUNT_ACCESS.md', 'docs/PROJECT_ACCOUNT_ACCESS.md', 'docs/GETTING_STARTED.md']) expect(doc(file), file).toContain('GIT_ACCESS.md#');
  expect(guide).not.toContain('credential.helper=');
  for (const anchor of ['approve-the-named-execution', 'change-review-and-push',
    'pull-updates-without-rewriting-history', 'clone-the-project-repository']) expect(headingAnchors(guide).has(anchor), anchor).toBe(true);
});

test('Git instructions preserve remote, branch and project approval boundaries', () => {
  const git = doc('docs/GIT_ACCESS.md').replace(/\s+/g, ' ');
  expect(git).toMatch(/origin[^.]*CodeCommit/i);
  expect(git).toMatch(/origin[^.]*starter/i);
  expect(git).toContain('git remote get-url --push --all');
  expect(git).toMatch(/Never[^.]*force-push/i);
  expect(git).toMatch(/Never[^.]*rebase published commits/i);
  expect(git).toMatch(/generated[^.]*AWS-managed values/i);
  expect(git).toMatch(/Git profile[^.]*push[^.]*feature\/\*/i);
  expect(git).toMatch(/Git profile[^.]*does not grant[^.]*pipeline/i);
  expect(git).toMatch(/pull request[^.]*not[^.]*pipeline approval/i);
  expect(git).toMatch(/ReleaseApprover[^.]*only[^.]*organization pipeline/i);
  expect(git).toMatch(/project[^.]*authorized[^.]*approver/i);
  expect(git).toMatch(/A project does not need a pipeline/i);
  expect(git).toMatch(/no[^.]*manual approval[^.]*do not/i);
  expect(git).toMatch(/entire[^.]*execution[^.]*Succeeded/i);
  expect(git).toMatch(/Do not[^.]*Release change/i);
  expect(git).not.toMatch(/\b\d{12}\b|https:\/\/d-[a-z0-9]+\.awsapps\.com/);
});

test('organization push recovery records the successfully published revision after any merge', () => {
  const git = doc('docs/GIT_ACCESS.md');
  const recovery = git.slice(git.indexOf('A rejected non-fast-forward push'),
    git.indexOf('### 5. Access, review and approve the organization pipeline'));
  expect(recovery).toContain('ORGANIZATION_COMMIT="$(git rev-parse HEAD)"');
  expect(recovery.replace(/\s+/g, ' ')).toMatch(/after[^.]*successful push/i);
});

test('maintainer can approve and squash-merge only into the configured delivery branch', () => {
  const git = doc('docs/GIT_ACCESS.md');
  const review = git.slice(git.indexOf('### 3. Review and merge the pull request'),
    git.indexOf('### 4. Find and inspect the project pipeline')).replace(/\s+/g, ' ');
  expect(review).toContain('of-<alias>-merge');
  expect(review).toMatch(/squash-merge only into the configured delivery branch/i);
  expect(review).toMatch(/does not grant direct pushes, approval-rule overrides or deployment/i);
});

test('CLI setup is canonical in separate organization and project access guides', () => {
  const foundation = doc('docs/ORG_ACCOUNT_ACCESS.md');
  const project = doc('docs/PROJECT_ACCOUNT_ACCESS.md');
  const guide = doc('docs/GETTING_STARTED.md');
  expect(foundation).toContain('## Foundation account CLI setup');
  expect(project).toContain('## Project account CLI setup');
  for (const required of ['PREREQUISITE.md#5-create-the-management-profile',
    'pnpm profiles setup --org', 'management-debug', 'org-infra-debug', 'source-debug',
    'pnpm profiles setup --org-debug', 'management-sso', '--no-browser', 'sso:account:access',
    'AWSReservedSSO_OrgForgeDiagnostics_', 'org-infra-admin', 'source-admin',
    'OrgForgeOrganizationPipeline', 'dns-debug']) expect(foundation, required).toContain(required);
  expect(foundation).not.toContain('[profile app-beta-debug]');
  for (const required of ['pnpm profiles setup --project', 'pnpm profiles setup --project-debug',
    'of-<alias>-<env>-admin', 'of-<alias>-<env>-debug', 'of-<alias>-git', 'of-<alias>-merge',
    '--source-account', '--env-account', '--sso-session', '--sso-start-url', '--sso-region', 'ORG_FORGE_PROJECT_PROFILE_BINDING']) expect(project, required).toContain(required);
  expect(project).not.toContain('--binding');
  expect(guide).not.toMatch(/\[profile |\[sso-session |aws configure (?:sso|set)\b/);
  for (const anchor of ['configure-member-cli-profiles', 'org-infra-admin', 'source-admin',
    'diagnostics-profiles-read-only', 'source-access-profiles']) expect(headingAnchors(guide).has(anchor), anchor).toBe(true);
});

test('standalone import access is discoverable and profiles precede concrete tasks', () => {
  expect(doc('README.md')).toContain('docs/IMPORTED_ACCOUNT_ACCESS.md');
  expect(doc('docs/GETTING_STARTED.md')).toContain('IMPORTED_ACCOUNT_ACCESS.md');
  const imported = doc('docs/IMPORTED_ACCOUNT_ACCESS.md');
  for (const phrase of ['`ouName` is required', 'share a root-level OU', 'Existing imports stay in their recorded OUs', 'does not deploy to other accounts in that OU']) {
    expect(imported).toContain(phrase);
  }
  expect(imported).toMatch(/Freeze organization topology changes[\s\S]+If the account or OU was moved during an interruption, stop for review before retrying/);
  const setup = imported.indexOf('## Set up imported account profiles');
  const usage = imported.indexOf('## Use the profiles');
  expect(setup).toBeGreaterThan(0);
  expect(usage).toBeGreaterThan(setup);
  for (const flag of ['--import <key>', '--import-debug <key>']) expect(imported.slice(setup, usage)).toContain(flag);
});

test('account setup preserves SSO, sandbox and credential-boundary safeguards', () => {
  const access = `${doc('docs/ORG_ACCOUNT_ACCESS.md')} ${doc('docs/PROJECT_ACCOUNT_ACCESS.md')}`.replace(/\s+/g, ' ');
  expect(access).toMatch(/do not overwrite[^.]*unrelated/i);
  expect(access).toMatch(/reuse[^.]*management-debug/i);
  expect(access).toMatch(/Identity Center region[^.]*differ[^.]*workload region/i);
  expect(access).toMatch(/including `prod1` and `prod-2`[^.]*production grant/i);
  expect(access).toMatch(/profile name alone[^.]*not prove/i);
  expect(access).toContain('assumed-role/OrganizationAccountAccessRole/');
  expect(access).toContain('AWSReservedSSO_OrgForgeDiagnostics_');
  expect(access).toMatch(/Never put management credentials into project code/i);
  expect(access).not.toMatch(/\b\d{12}\b|https:\/\/d-[a-z0-9]+\.awsapps\.com/);
});

test('project verification does not depend on an installed pipeline or bridge', () => {
  const guide = doc('docs/GETTING_STARTED.md').replace(/\s+/g, ' ');
  expect(guide).toMatch(/A project does not need a pipeline/i);
  expect(guide).not.toContain('OrgForgeSourceDeploymentRoleArn');
  expect(/Account-only projects do not create a repository/i.test(guide), 'do not expect repositories for account-only projects').toBe(true);
});

test('public docs preserve budget, artifact encryption and shared-source authority warnings', () => {
  const prerequisites = doc('docs/PREREQUISITE.md').replace(/\s+/g, ' ');
  const guide = doc('docs/GETTING_STARTED.md').replace(/\s+/g, ' ');
  const architecture = doc('docs/ARCHITECTURE.md').replace(/\s+/g, ' ');
  const recovery = doc('docs/RECOVERY.md').replace(/\s+/g, ' ');
  expect(prerequisites).toMatch(/changing an existing budget's recipients.*replacement.*fail/i);
  const projectAccess = doc('docs/PROJECT_ACCOUNT_ACCESS.md').replace(/\s+/g, ' ');
  expect(projectAccess).toMatch(/full.admin grants cover only the assigned account, subject to organization guardrails/i);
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

test('public guides keep live feature acceptance and rollout testing private', () => {
  const rolloutTesting = /live acceptance|canary[- ]test|verify before importing production accounts|start with a non-production project OU|after rollout, verify|before enabling live grants|verify feature-only and mixed-ref behavior/gi;
  for (const file of [...publicDocs(), 'lib/project-access/policy-contract.md']) {
    expect(doc(file).replace(/\s+/g, ' ').match(rolloutTesting) ?? [], file).toEqual([]);
  }
});

test('reference docs retain access, ownership, cost and recovery boundaries', () => {
  const readme = doc('README.md');
  const architecture = doc('docs/ARCHITECTURE.md');
  const recovery = doc('docs/RECOVERY.md');
  for (const required of ['Identity Center', 'Control Tower', 'alertEmails', 'ECR']) expect(readme).toContain(required);
  for (const required of ['org-infra', 'source', 'GitOps', 'trust', 'management-owned permission set',
    'platform toolkit covers org-infra only', 'control-plane structure verified']) expect(architecture).toContain(required);
  expect(architecture.replace(/\s+/g, ' ')).toMatch(/Management executes all its assignments[^.]*project accounts/i);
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
