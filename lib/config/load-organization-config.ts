import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The starter has no deployable config; load only the organization-owned file. */
export async function loadOrganizationConfig(): Promise<unknown> {
  const extension = extname(fileURLToPath(import.meta.url));
  const entry = new URL(`../../config/organization.config${extension}`, import.meta.url);
  try {
    await stat(entry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error('Missing config/organization.config.ts. Run `cp config/organization.config.example.ts config/organization.config.ts`, then configure and commit it for your organization.');
  }
  // An import failure inside the user's config is not a missing entrypoint.
  const { default: config } = await import(entry.href);
  return config;
}
