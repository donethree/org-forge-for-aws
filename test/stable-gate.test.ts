import { expect, test, vi } from 'vitest';
import { checkStableAgainstRevision } from '../lib/bootstrap/stable-gate.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import example from '../config/organization.config.example.js';

test('stable gate loudly warns when source history is unavailable', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await checkStableAgainstRevision({ run: vi.fn().mockRejectedValue(new Error('not a git checkout')) }, { workdir: '/nonexistent', current: validateOrganizationConfig(example) });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/rename.*skipped.*history/i));
  } finally { warn.mockRestore(); }
});
