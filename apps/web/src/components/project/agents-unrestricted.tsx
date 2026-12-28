import type { Project } from "@codeden/contracts";
import { useState } from "react";
import { SettingRow, useSettings } from "@/components/settings/settings-ui";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Switch } from "@/components/ui/switch";

/** Why the switch needs a confirmation (§11.2), shown before it is turned on. */
export const AGENTS_UNRESTRICTED_WARNING =
  "Sessions that agents start in this project, by the factory, its project manager, the orchestrator and automations, plus accepted triage decisions and forks or hand-offs of their work, will skip every approval, also outside their worktrees, whenever this project's level is Unrestricted. Only CodeDen's own home and credentials, the agent CLIs' logins and the agents' own allow-lists still ask. Text in the issues, briefs and automation prompts they read could steer them into changing anything on this machine your account can. Turn it on only for a project where you write every issue, on a machine you can afford to lose.";

/**
 * Project page > Settings: whether sessions agents start in this project may run Unrestricted
 * (`Settings.autonomy.agentsUnrestrictedProjects`, §11.2). Off by default. Turning it on asks for
 * one confirmation; turning it off applies at once, and the server moves the project's open agent
 * work to Full.
 */
export function AgentsUnrestrictedRow({ project }: { project: Project }) {
  const { settings, update } = useSettings();
  const ids = settings.autonomy.agentsUnrestrictedProjects;
  const on = ids.includes(project.id);
  const [asking, setAsking] = useState(false);
  const set = (next: boolean) =>
    update({
      autonomy: {
        agentsUnrestrictedProjects: next
          ? [...ids, project.id]
          : ids.filter((id) => id !== project.id),
      },
    });
  return (
    <SettingRow
      label="Agents may run Unrestricted in this project"
      help="Off: sessions the factory, a PM, the orchestrator or an automation starts here run at Full at most. On: they get this project's level, Unrestricted included."
    >
      <Switch
        aria-label="Agents may run Unrestricted in this project"
        checked={on}
        className="data-checked:bg-destructive"
        onCheckedChange={(next) => (next ? setAsking(true) : set(false))}
      />
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent data-testid="agents-unrestricted-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Let agents run Unrestricted in {project.name}?</AlertDialogTitle>
            <AlertDialogDescription>{AGENTS_UNRESTRICTED_WARNING}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => set(true)}>
              Let agents run Unrestricted
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingRow>
  );
}
