import { HarnessError } from "../errors.js";
import {
  SESSION_FORMAT_VERSION,
  type AssistantMessageEvent,
  type SafetyModeChangedEvent,
  type SessionEvent,
  type SessionStartEvent,
} from "./event-log.js";

export interface SessionMigrationResult {
  events: SessionEvent[];
  fromVersion: number;
  toVersion: number;
  migrated: boolean;
}

type Migration = (events: SessionEvent[]) => SessionEvent[];

function migrateV0ToV1(events: SessionEvent[]): SessionEvent[] {
  const migrated = events.map((event) => ({ ...event })) as SessionEvent[];
  const header = migrated[0] as SessionStartEvent & { v?: number };
  header.v = 1;

  for (let index = 0; index < migrated.length; index += 1) {
    const event = migrated[index]!;
    if (event.type === "assistant_message" && event.usage) {
      const assistant = event as AssistantMessageEvent;
      migrated[index] = {
        ...assistant,
        usage: {
          ...assistant.usage,
          cacheReadTokens: assistant.usage.cacheReadTokens ?? 0,
          cacheWriteTokens: assistant.usage.cacheWriteTokens ?? 0,
        },
      };
    } else if (event.type === "safety_mode_changed") {
      const safety = event as SafetyModeChangedEvent & { source?: SafetyModeChangedEvent["source"] };
      migrated[index] = { ...safety, source: safety.source ?? "default" };
    }
  }
  return migrated;
}

const MIGRATIONS = new Map<number, Migration>([[0, migrateV0ToV1]]);

/**
 * Upgrade an event stream in memory to the current session format.
 * Migrations are sequential and deterministic; unknown future versions fail closed.
 */
export function migrateSessionEvents(events: SessionEvent[]): SessionMigrationResult {
  const header = events[0];
  if (!header || header.type !== "session") {
    throw new HarnessError("session log has no session header", "session_corrupt");
  }

  const rawVersion = (header as SessionStartEvent & { v?: unknown }).v;
  const fromVersion = rawVersion === undefined ? 0 : rawVersion;
  if (typeof fromVersion !== "number" || !Number.isInteger(fromVersion) || fromVersion < 0) {
    throw new HarnessError("session log has an invalid format version", "session_version_invalid");
  }
  if (fromVersion > SESSION_FORMAT_VERSION) {
    throw new HarnessError(
      `session format version ${fromVersion} is newer than supported version ${SESSION_FORMAT_VERSION}`,
      "session_version_unsupported",
    );
  }

  let version = fromVersion;
  let migratedEvents = events;
  while (version < SESSION_FORMAT_VERSION) {
    const migration = MIGRATIONS.get(version);
    if (!migration) {
      throw new HarnessError(`no session migration registered from version ${version}`, "session_migration_missing");
    }
    migratedEvents = migration(migratedEvents);
    version += 1;
  }

  return {
    events: migratedEvents,
    fromVersion,
    toVersion: version,
    migrated: version !== fromVersion,
  };
}
