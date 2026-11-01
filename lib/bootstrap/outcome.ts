/** Installation progress, not a workload/user-enrollment/live-acceptance verdict. */
export interface BootstrapOutcome {
  status: 'awaiting-prerequisites' | 'awaiting-approval' | 'control-plane-installed';
  pending: string[];
}
