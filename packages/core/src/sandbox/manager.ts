import { HarnessError } from "../errors.js";
import type { SandboxBackend, SandboxEnforcement, SandboxExecRequest, SandboxExecResult } from "./types.js";

const RANK: Record<SandboxEnforcement, number> = { none: 0, partial: 1, full: 2 };

export class SandboxPolicyError extends HarnessError {
  constructor(message: string) {
    super(message, "sandbox_policy");
    this.name = "SandboxPolicyError";
  }
}

/** Enforces requested isolation before dispatch; it never silently substitutes a weaker backend. */
export class SandboxManager implements SandboxBackend {
  readonly name: string;
  readonly capabilities: SandboxBackend["capabilities"];

  constructor(private readonly backend: SandboxBackend) {
    this.name = `managed:${backend.name}`;
    this.capabilities = backend.capabilities;
  }

  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    const minimum = request.minimumEnforcement ?? "none";
    const actual = this.backend.capabilities.enforcement;
    if (RANK[actual] < RANK[minimum]) {
      throw new SandboxPolicyError(`sandbox backend ${this.backend.name} provides ${actual}; ${minimum} enforcement is required`);
    }
    if (request.network === "deny" && this.backend.capabilities.network === "none") {
      throw new SandboxPolicyError(`sandbox backend ${this.backend.name} cannot enforce network denial`);
    }
    return this.backend.exec(request);
  }
}
