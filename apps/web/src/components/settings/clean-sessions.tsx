import type { Project } from "@codeden/contracts";
import { Switch } from "@/components/ui/switch";
import { SettingRow, useSettings } from "./settings-ui";
import { useCoveredProviders } from "./token-saver";

/** Project page > Settings: start this project's sessions without hooks and plugins. */
export function ProjectCleanSessionsRow({ project }: { project: Project }) {
  const { settings, update } = useSettings();
  const covered = useCoveredProviders("cleanSessions");
  return (
    <SettingRow
      label="Clean agent sessions"
      help={`Start sessions here without your personal Claude hooks and plugins; this repository's own hooks are off too, also ones that guard something. Your CLAUDE.md instructions and permission rules still apply. Works with: ${covered}. Applies to sessions started or resumed after a change.`}
    >
      <Switch
        aria-label="Clean agent sessions"
        checked={settings.cleanSessions[project.id] ?? false}
        onCheckedChange={(on) => update({ cleanSessions: { [project.id]: on } })}
      />
    </SettingRow>
  );
}
