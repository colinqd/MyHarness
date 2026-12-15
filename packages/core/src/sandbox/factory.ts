import { BwrapBackend } from "./bwrap.js";
import { RestrictedDirectBackend } from "./restricted-direct.js";
import type { SandboxBackend } from "./types.js";

/**
 * Prefer an available Linux namespace backend. Other platforms retain the explicitly
 * partial direct backend; callers that require full isolation must use SandboxManager.
 */
export function createDefaultSandboxBackend(workspace: string): SandboxBackend {
  if (process.platform === "linux" && BwrapBackend.isAvailable()) return new BwrapBackend({ workspace });
  return new RestrictedDirectBackend({ workspace });
}
