import { BwrapBackend } from "./bwrap.js";
import { RestrictedDirectBackend } from "./restricted-direct.js";
import { WindowsJobObjectBackend } from "./windows-job.js";
import type { SandboxBackend } from "./types.js";

/** Selects the strongest available native backend without pretending a partial backend is full. */
export function createDefaultSandboxBackend(workspace: string): SandboxBackend {
  if (process.platform === "linux" && BwrapBackend.isAvailable()) return new BwrapBackend({ workspace });
  if (process.platform === "win32" && WindowsJobObjectBackend.isAvailable()) return new WindowsJobObjectBackend({ workspace });
  return new RestrictedDirectBackend({ workspace });
}
