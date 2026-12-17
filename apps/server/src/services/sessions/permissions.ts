import type { AutonomyLevel, ProviderInfo, Role, StartedBy } from "@codeden/contracts";

/**
 * Why a session can't run Unrestricted, or null when it can (§11.2, #695). Only an agent
 * session a person started may: sessions the factory, a PM, the orchestrator or an automation
 * starts carry text nobody reviewed (an issue, a brief), and the orchestrator and PMs are
 * read-only roles, so none of them ever gets it, whatever the project's or Settings' default.
 */
export function unrestrictedRefused(s: { role: Role; startedBy: StartedBy }): string | null {
  if (s.role !== "agent") return "The orchestrator and PMs never run Unrestricted";
  if (s.startedBy.kind !== "user") {
    return "Only a session you start yourself can run Unrestricted: sessions the factory, a PM, the orchestrator or an automation starts stay at Full or lower";
  }
  return null;
}

/**
 * The level a session runs at: `level`, but Full where Unrestricted is refused. Applied when a
 * session is created and again whenever it is launched, so a row stored with it runs at Full.
 */
export function allowedLevel(
  level: AutonomyLevel,
  s: { role: Role; startedBy: StartedBy },
): AutonomyLevel {
  return level === "unrestricted" && unrestrictedRefused(s) ? "full" : level;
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
