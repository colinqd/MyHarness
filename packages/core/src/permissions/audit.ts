import { existsSync, lstatSync, mkdirSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AuditRecord } from "./engine.js";

function ensureDirectory(path: string): void {
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`audit path is not a real directory: ${path}`);
    }
    return;
  }
  mkdirSync(path, { mode: 0o700 });
}

/**
 * Local append-only permission audit sink.
 * Records contain decision metadata only; tool inputs and secret values are never written.
 * Any write failure is intentionally propagated so authorization fails closed.
 */
export class JsonlAuditSink {
  readonly path: string;

  constructor(workspace: string, filePath?: string) {
    const root = resolve(workspace);
    const harnessDir = join(root, ".harness");
    const auditDir = join(harnessDir, "audit");
    ensureDirectory(harnessDir);
    ensureDirectory(auditDir);
    this.path = filePath ? resolve(filePath) : join(auditDir, "permissions.jsonl");
    if (existsSync(this.path)) {
      const stat = lstatSync(this.path);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`audit log is not a regular file: ${this.path}`);
      }
    }
  }

  append(record: AuditRecord): void {
    const line = JSON.stringify({ v: 1, ...record }) + "\n";
    appendFileSync(this.path, line, { encoding: "utf8", mode: 0o600, flag: "a" });
  }
}
