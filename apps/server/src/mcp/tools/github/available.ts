import { isForgeProject } from "@codeden/contracts";
import type { AppServices } from "../../../services/container";
import type { ToolAvailabilityContext } from "../../define";

/**
 * Forge tools are listed only for callers in a forge project (GitHub or Gitea; §9: local-only
 * projects get no issue, PR or evidence flow). Without a caller context they stay listed.
 */
export function inGithubProject(services: AppServices, caller?: ToolAvailabilityContext): boolean {
  if (!caller) return true;
  if (!caller.projectId) return false;
  try {
    return isForgeProject(services.projects.get(caller.projectId));
  } catch {
    return false;
  }
}
