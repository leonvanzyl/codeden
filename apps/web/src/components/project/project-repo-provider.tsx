import {
  BUILTIN_GITHUB_PROVIDER,
  forgeDisplayName,
  isFactoryMode,
  type Project,
  type ProjectForgeSelection,
  projectForge,
} from "@codeden/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Segmented, SettingRow, SettingsSection } from "@/components/settings/settings-ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useClient } from "@/lib/api";
import { useSnapshotData } from "@/lib/queries";

type Mode = "auto" | "pinned" | "local";

/**
 * Project page → Settings → Repository provider (§9):
 * Choose whether this project auto-detects its repo provider from git `origin`, pins to a
 * specific configured provider (GitHub or a Gitea instance) with optional owner/repo, or runs
 * local-only.
 */
export function ProjectRepoProvider({ project }: { project: Project }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const configured = useSnapshotData((s) => s.settings.repoProviders, []);
  const allProviders = [BUILTIN_GITHUB_PROVIDER, ...configured];
  const currentForge = projectForge(project);
  const currentMode: Mode = currentForge?.manual
    ? "pinned"
    : project.forgeMode === "local"
      ? "local"
      : "auto";

  const [mode, setMode] = useState<Mode>(currentMode);
  const [providerId, setProviderId] = useState<string>(
    currentForge?.providerId ?? allProviders[0]?.id ?? "github",
  );
  const [owner, setOwner] = useState<string>(currentForge?.owner ?? "");
  const [repo, setRepo] = useState<string>(currentForge?.repo ?? "");

  const forgeProviderId = currentForge?.providerId ?? null;
  const forgeOwner = currentForge?.owner ?? null;
  const forgeRepoName = currentForge?.repo ?? null;

  useEffect(() => {
    setMode(currentMode);
    if (forgeProviderId && forgeOwner && forgeRepoName) {
      setProviderId(forgeProviderId);
      setOwner(forgeOwner);
      setRepo(forgeRepoName);
    } else {
      setProviderId(BUILTIN_GITHUB_PROVIDER.id);
      setOwner("");
      setRepo("");
    }
  }, [currentMode, forgeProviderId, forgeOwner, forgeRepoName]);

  const update = useMutation({
    mutationFn: (repoProvider: ProjectForgeSelection) =>
      client.updateProject(project.id, { repoProvider }),
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: ["github"] });
      const next = projectForge(updated);
      toast.success(
        next
          ? `Connected to ${forgeDisplayName(next.providerType)} (${next.owner}/${next.repo})`
          : "Updated project repository provider",
      );
    },
    onError: (e) => toast.error("Couldn't update repository provider", { description: e.message }),
  });

  const factoryActive = isFactoryMode(project.autonomyMode);
  const providerName = currentForge
    ? (allProviders.find((p) => p.id === currentForge.providerId)?.name ??
      forgeDisplayName(currentForge.providerType))
    : null;

  const onModeChange = (nextMode: Mode) => {
    setMode(nextMode);
    if (nextMode === "auto") {
      update.mutate({ mode: "auto" });
    } else if (nextMode === "local") {
      if (factoryActive) {
        toast.error("Switch autonomy mode to Manual or Assisted before switching to local-only");
        setMode(currentMode);
        return;
      }
      update.mutate({ mode: "local" });
    }
  };

  return (
    <SettingsSection
      title="Repository provider"
      description="Choose whether this project auto-detects its repository from git origin or uses a specific configured GitHub or Gitea provider."
    >
      <SettingRow
        label="Current connection"
        help={
          currentForge ? (
            <>
              Using <strong>{providerName}</strong> ({currentForge.owner}/{currentForge.repo}) at{" "}
              <span className="font-mono">{currentForge.baseUrl}</span>. Configure providers in{" "}
              <Link
                to="/settings/$section"
                params={{ section: "github" }}
                className="underline underline-offset-2 hover:text-foreground"
              >
                Settings → Repo providers
              </Link>
              .
            </>
          ) : (
            <>
              Local-only project. Configure GitHub or Gitea servers in{" "}
              <Link
                to="/settings/$section"
                params={{ section: "github" }}
                className="underline underline-offset-2 hover:text-foreground"
              >
                Settings → Repo providers
              </Link>
              .
            </>
          )
        }
      >
        <span className="text-2xs text-muted-foreground">
          {currentForge
            ? currentForge.manual
              ? "Pinned"
              : "Auto-detected"
            : project.forgeMode === "local"
              ? "Local only (pinned)"
              : "Local only"}
        </span>
      </SettingRow>

      <SettingRow
        label="Provider selection"
        help="Auto-detect matches git origin against GitHub and your configured Gitea providers."
        stacked
      >
        <Segmented<Mode>
          value={mode}
          onChange={onModeChange}
          options={[
            { value: "auto", label: "Auto-detect" },
            { value: "pinned", label: "Select provider" },
            { value: "local", label: "Local only" },
          ]}
        />
        {mode === "pinned" && (
          <div className="mt-3 space-y-3 rounded-lg border border-border bg-muted/20 p-3">
            <div className="space-y-1">
              <label className="text-xs font-medium" htmlFor="proj-rp-select">
                Repository provider
              </label>
              <select
                id="proj-rp-select"
                className="h-9 w-full rounded-md border border-border bg-background px-2.5 text-xs"
                value={providerId}
                onChange={(e) => setProviderId(e.target.value)}
                data-testid="project-repo-provider-select"
              >
                {allProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.type === "gitea" ? `Gitea · ${p.baseUrl}` : "github.com"})
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-xs font-medium" htmlFor="proj-rp-owner">
                  Owner / org
                </label>
                <Input
                  id="proj-rp-owner"
                  value={owner}
                  onChange={(e) => setOwner(e.target.value)}
                  placeholder="Leave blank to infer from origin"
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium" htmlFor="proj-rp-repo">
                  Repository
                </label>
                <Input
                  id="proj-rp-repo"
                  value={repo}
                  onChange={(e) => setRepo(e.target.value)}
                  placeholder="Leave blank to infer from origin"
                  className="font-mono text-xs"
                />
              </div>
            </div>
            <div className="flex justify-end">
              <Button
                size="sm"
                disabled={update.isPending}
                onClick={() =>
                  update.mutate({
                    mode: "pinned",
                    providerId,
                    ...(owner.trim() ? { owner: owner.trim() } : {}),
                    ...(repo.trim() ? { repo: repo.trim() } : {}),
                  })
                }
                data-testid="project-repo-provider-save"
              >
                {update.isPending ? "Saving…" : "Apply provider"}
              </Button>
            </div>
          </div>
        )}
      </SettingRow>
    </SettingsSection>
  );
}
