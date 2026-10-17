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
  expect(quickstart + architecture, 'docs name AMI sharing').toMatch(/AMI|amiShares/i);
  expect(quickstart, 'QUICKSTART warns sweep revokes manual grants').toMatch(/revok/i);
  for (const stale of ['delegated child', 'dns mode', 'DNS without a parent', 'topLevelAlias', 'autoDelegate']) {
    expect(readme, `README drops ${stale}`).not.toContain(stale);
    expect(quickstart, `QUICKSTART drops ${stale}`).not.toContain(stale);
    expect(architecture, `ARCHITECTURE drops ${stale}`).not.toContain(stale);
  }
  expect(quickstart, 'QUICKSTART assigns approver actions on org-infra').toContain('Approval actions are assigned on org-infra');
  expect(architecture, 'ARCHITECTURE names management-owned permission sets').toContain('management-owned permission set');
  expect(architecture, 'ARCHITECTURE says delegated org-infra consumes owned ARNs').toMatch(/delegated[^.]*consumes (?:the )?owned|org-infra[^.]*consumes/i);
  expect(architecture, 'ARCHITECTURE says every enabled region is bootstrapped').toMatch(/every enabled region/);
  expect(recovery, 'RECOVERY gates renames on Git checkout enforcement').toMatch(/Git[- ]checkout/);
  expect(recovery, 'RECOVERY says CODE_ZIP warns and skips').toMatch(/CODE_ZIP/);
  expect(recovery, 'RECOVERY keeps durable last-applied state as a known gap').toMatch(/last-applied/);
  expect(readme, 'README covers delegated administration as automated by bootstrap').toMatch(/delegated administration/i);
});
