import type {
  AutonomyLevel,
  MessageSender,
  ProviderInfo,
  Role,
  Session,
  StartedBy,
} from "@codeden/contracts";
import { workStarter } from "./origin";

/** What decides whether a session may run Unrestricted: a session, or a request to start one. */
export interface LevelSubject {
  role: Role;
  /** Null only for the orchestrator. */
  projectId: string | null;
  startedBy: StartedBy;
  forkedFrom?: Session["forkedFrom"];
  /** A new session's first message, when someone other than the user wrote it. */
  input?: { from?: MessageSender };
}

/**
 * The projects whose switch "Agents may run Unrestricted in this project" is on
 * (`Settings.autonomy.agentsUnrestrictedProjects`). Read from Settings at each decision, so
 * turning it off holds from the next creation, launch or level change.
 */
export type AgentsUnrestrictedProjects = readonly string[];

/**
 * Why a session can't run Unrestricted, or null when it can (§11.2, #695). An agent session a
 * person started may. Sessions the factory, a PM, the orchestrator or an automation starts carry
 * text nobody reviewed (an issue, a brief), and so do a fork or handoff of their work
 * (`workStarter`) and a session a person starts on a brief an agent wrote (an accepted triage
 * decision): they may only in a project whose switch is on (`agentsUnrestricted`), which the
 * user turns on with a confirmation. The orchestrator and PMs are read-only roles and never get
 * it, whatever the project's or Settings' default.
 */
export function unrestrictedRefused(
  s: LevelSubject,
  agentsUnrestricted: AgentsUnrestrictedProjects,
): string | null {
  if (s.role !== "agent") return "The orchestrator and PMs never run Unrestricted";
  if (s.projectId !== null && agentsUnrestricted.includes(s.projectId)) return null;
  const brief = s.input?.from;
  if (workStarter(s).kind !== "user" || (brief !== undefined && brief !== "user")) {
    return "Only a session you start yourself can run Unrestricted: sessions the factory, a PM, the orchestrator or an automation starts, or that carry on their work, stay at Full or lower unless the project's settings let agents run Unrestricted";
  }
  return null;
}

/**
 * The level a session runs at: `level`, but Full where Unrestricted is refused. Applied when a
 * session is created and again whenever it is launched, so a row stored with it runs at Full.
 */
export function allowedLevel(
  level: AutonomyLevel,
  s: LevelSubject,
  agentsUnrestricted: AgentsUnrestrictedProjects,
): AutonomyLevel {
  return level === "unrestricted" && unrestrictedRefused(s, agentsUnrestricted) ? "full" : level;
}

/**
 * Why a session cannot use a permission level on a provider, or null when it can. The
 * `read_only` level needs a provider that enforces it natively (`capabilities.readOnly`,
 * §11.2); read-only roles (orchestrator, PMs) are read-only on every provider. An unknown
 * provider (the runner is not connected yet) is let through: the provider refuses at start.
 */
export function readOnlyUnsupported(
  role: Role,
  level: AutonomyLevel,
  provider: ProviderInfo | undefined,
): string | null {
  if (level !== "read_only" || role !== "agent" || !provider) return null;
  if (provider.capabilities.readOnly) return null;
  return `${provider.displayName} cannot run sessions with read-only permissions`;
}

/**
 * Why a session cannot use plan mode, or null when it can: agent sessions only, on a provider
 * that reports `capabilities.planMode` (never decided by provider id). An unknown provider
 * (the runner is not connected yet) is let through, as for `read_only`.
 */
export function planModeUnsupported(role: Role, provider: ProviderInfo | undefined): string | null {
  if (role !== "agent") return "Only agent sessions have plan mode";
  if (!provider || provider.capabilities.planMode) return null;
  return `${provider.displayName} has no plan mode`;
}
