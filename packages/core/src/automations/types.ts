import type { CostInfo } from "../cost.js";

export type AutomationSpec =
  | { kind: "interval"; minutes: number }
  | { kind: "daily"; at: string; offsetMinutes: number };

export interface AutomationRecord {
  id: string;
  prompt: string;
  spec: AutomationSpec;
  enabled: boolean;
  lastRunAt?: string;
  nextRunAt: string;
  runningSince?: string;
  /** Thread created by the last run, kept so `auto status` can point at its log. */
  lastRunThreadId?: string;
  /** Cost of the last run; absent until a run finishes. */
  lastRunCost?: CostInfo;
}

export type AutomationEvent =
  | { type: "automation_fired"; id: string; at: string; nextRunAt: string }
  | { type: "automation_skipped"; id: string; at: string; reason: string }
  | { type: "automation_caught_up"; id: string; at: string; missed: number }
  | { type: "automation_interrupted"; id: string; at: string; startedAt: string; reason: string };

export interface AutomationTickResult {
  fired: string[];
  skipped: string[];
  caughtUp: string[];
}
