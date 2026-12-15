/**
 * Type declarations for the JavaScript helpers shared by the CLI and e2e scripts.
 * Keep the runtime implementation in e2e-provider.mjs.
 */
export function providerForE2E(options?: Record<string, unknown>): Promise<any>;
export function providerLine(setup: any, real: boolean): string;
export function explainProviderFailure(text: unknown): string;
export function modelFromArgv(argv: string[]): string | undefined;
