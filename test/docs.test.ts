import { existsSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

function doc(path: string): string {
  expect(existsSync(path), `${path} exists`).toBe(true);
  return readFileSync(path, 'utf8');
}

test('docs cover manual steps, costs, and recovery', () => {
  const readme = doc('README.md');
  for (const required of [
    'root MFA',
    'ALL features',
    'Identity Center',
    'registrar',
    'Control Tower',
    'org-forge:preflight',
    'org-forge:retire-account',
  ]) {
    expect(readme, `README names ${required}`).toContain(required);
  }
  const quickstart = doc('docs/QUICKSTART.md');
  for (const required of ['organization.config', 'config:check', 'preflight', 'bootstrap', 'first project']) {
    expect(quickstart, `QUICKSTART names ${required}`).toContain(required);
  }
  const architecture = doc('docs/ARCHITECTURE.md');
  for (const required of ['org-infra', 'source', 'GitOps', 'trust']) {
    expect(architecture, `ARCHITECTURE names ${required}`).toContain(required);
  }
  const recovery = doc('docs/RECOVERY.md');
  for (const required of ['ROLLBACK', 'placeholder', '90-day', 'wrong account']) {
    expect(recovery, `RECOVERY names ${required}`).toContain(required);
  }
  expect(readme, 'README names direct email delivery').toMatch(/directly|no confirmation/i);
  expect(readme, 'README names alertEmails').toContain('alertEmails');
  expect(readme, 'README names manual nameserver step').toMatch(/nameserver/i);
  expect(quickstart + architecture, 'docs name createHostedZone').toContain('createHostedZone');
  expect(readme, 'README names ECR publishing').toMatch(/docker push|push.*ECR|ECR.*push/i);
  for (const stale of ['delegated child', 'dns mode', 'DNS without a parent', 'topLevelAlias', 'autoDelegate']) {
    expect(readme, `README drops ${stale}`).not.toContain(stale);
    expect(quickstart, `QUICKSTART drops ${stale}`).not.toContain(stale);
    expect(architecture, `ARCHITECTURE drops ${stale}`).not.toContain(stale);
  }
  expect(quickstart, 'QUICKSTART assigns approver actions on org-infra').toContain('Approval actions are assigned on org-infra');
  expect(architecture, 'ARCHITECTURE names management-owned permission sets').toContain('management-owned permission set');
  expect(architecture, 'ARCHITECTURE says delegated org-infra consumes owned ARNs').toMatch(/delegated[^.]*consumes (?:the )?owned|org-infra[^.]*consumes/i);
  expect(architecture, 'ARCHITECTURE scopes the platform toolkit to org-infra only').toMatch(/platform toolkit covers org-infra only/);
  expect(readme, 'README documents the admin-run first install').toMatch(/admin-run first install/i);
  expect(readme, 'README says the platform provisions no project toolkits').toContain('provisions no project CDK toolkits');
  expect(readme, 'README runbook includes cross-account bootstrap trust').toContain('--trust');
  expect(readme, 'README states cross-project isolation is administrative').toMatch(/not a platform guarantee/);
  expect(recovery, 'RECOVERY covers native authority in CODE_ZIP').toMatch(/CODE_ZIP/);
  expect(recovery, 'RECOVERY treats native ownership as durable authority').toMatch(/CloudFormation[^.]*authorit/i);
  expect(architecture, 'ARCHITECTURE needs no separate application-state backend').toMatch(/no separate[^.]*backend/i);
  expect(recovery, 'inactive resources retain ownership rather than being orphaned').toMatch(/inactive[^.]*ownership|ownership[^.]*inactive/i);
  for (const state of ['closure-requested', 'already-requested', 'already-closed', '--decommissioned']) expect(recovery).toContain(state);
  expect(readme).toContain('ParentZoneNameservers');
  expect(architecture).toContain('control-plane structure verified'); expect(architecture).toContain('live acceptance');
  expect(readme).toContain('org-forge:package');
  expect(readme, 'README covers delegated administration as automated by bootstrap').toMatch(/delegated administration/i);
});
