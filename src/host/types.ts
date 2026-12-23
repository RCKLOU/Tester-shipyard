export type HostId = 'claude' | 'codex';

export interface HostCheck {
  id: string;
  status: 'PASS' | 'WARN';
  detail: string;
}

export interface InstallPlan {
  /** `extra` are directory copies made after the skill copy. */
  skill: { from: string; to: string; extra?: Array<{ from: string; to: string }> };
  agents: Array<{ role: string; to: string; content: string }>;
}

export interface HostAdapter {
  id: HostId;
  buildPlan(home: string): InstallPlan;
  findConflicts(plan: InstallPlan): string[];
  applyPlan(plan: InstallPlan): void;
  checks(home: string): HostCheck[];
  /** doctor shows this host's checks only when true. */
  detected(home: string): boolean;
  /** Extra result fields install prints. Never written to disk. */
  suggestions(): Record<string, unknown>;
}
