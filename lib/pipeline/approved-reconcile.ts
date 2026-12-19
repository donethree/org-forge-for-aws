/** The CodeCommit action's CommitId must be the full, exact revision CodeBuild checked out. */
export function assertApprovedReconcileRevision(env: NodeJS.ProcessEnv): string {
  const revision = env.ORG_FORGE_ACCESS_REVISION;
  if (!revision || !/^[a-f0-9]{40}$/.test(revision) || revision !== env.CODEBUILD_RESOLVED_SOURCE_VERSION) {
    throw new Error('Reconcile requires the approved source revision to match the CodeBuild input');
  }
  return revision;
}
