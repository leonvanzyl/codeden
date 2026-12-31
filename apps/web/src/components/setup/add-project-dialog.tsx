import {
  BUILTIN_GITHUB_PROVIDER,
  type CreateProjectRequest,
  forgeDisplayName,
  type ProjectForgeSelection,
  type Snapshot,
} from "@codeden/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { FolderOpen, GitBranch } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useClient } from "@/lib/api";
import { platform } from "@/lib/platform";
import { snapshotKey, useSnapshotData } from "@/lib/queries";
import { withCreatedProject } from "@/lib/snapshot-reducer";
import { cn } from "@/lib/utils";
import { useUiStore } from "@/stores/ui";
import { FolderBrowser } from "./folder-browser";
import { NativeFolderField } from "./native-folder-field";

const CLONE_URL_RE =
  /^(?:https?:\/\/[^\s/]+\/[^\s]+\/[^\s]+|ssh:\/\/[^\s/]+\/[^\s]+\/[^\s]+|[\w.-]+@[\w.-]+:[^\s]+\/[^\s]+|[\w.-]+\/[\w.-]+)$/i;

/** Pick a local folder (server-side picker) or clone from GitHub / Gitea. Shared by setup and sidebar. */
export function ProjectSourcePicker({
  onCreated,
  submitLabel = "Add project",
}: {
  onCreated: (projectId: string) => void;
  submitLabel?: string;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const configured = useSnapshotData((s) => s.settings.repoProviders, []);
  const allProviders = [BUILTIN_GITHUB_PROVIDER, ...configured];

  const [source, setSource] = useState<"folder" | "clone">("folder");
  const [folder, setFolder] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [cloneProviderId, setCloneProviderId] = useState<string>(BUILTIN_GITHUB_PROVIDER.id);
  const [folderProviderChoice, setFolderProviderChoice] = useState<string>("auto");
  const [folderOwner, setFolderOwner] = useState("");
  const [folderRepo, setFolderRepo] = useState("");

  const selectedCloneProvider =
    allProviders.find((p) => p.id === cloneProviderId) ?? BUILTIN_GITHUB_PROVIDER;

  const create = useMutation({
    mutationFn: (input: CreateProjectRequest) => client.createProject(input),
    onSuccess: ({ project, detected }) => {
      // Known before its live event arrives, so the page `onCreated` opens never says "not found".
      queryClient.setQueryData<Snapshot>(snapshotKey, (s) =>
        s ? withCreatedProject(s, project) : s,
      );
      const forge =
        detected.forge ??
        (detected.github
          ? {
              providerType: "github" as const,
              owner: detected.github.owner,
              repo: detected.github.repo,
            }
          : null);
      const facts = [
        forge ? `${forgeDisplayName(forge.providerType)} ${forge.owner}/${forge.repo}` : null,
        detected.packageManager ? `Detected ${detected.packageManager}` : null,
        detected.suggestedSetupCommands.length
          ? `suggested setup: ${detected.suggestedSetupCommands.join(" && ")}`
          : null,
      ].filter(Boolean);
      toast.success(`Added ${project.name}`, {
        description: facts.length ? facts.join(" · ") : undefined,
      });
      onCreated(project.id);
    },
    onError: (e) => toast.error("Couldn't add the project", { description: e.message }),
  });
  const valid = source === "folder" ? Boolean(folder) : CLONE_URL_RE.test(url.trim());

  const submit = () => {
    if (source === "folder") {
      const repoProvider: ProjectForgeSelection | undefined =
        folderProviderChoice === "auto"
          ? undefined
          : folderProviderChoice === "local"
            ? { mode: "local" }
            : {
                mode: "pinned",
                providerId: folderProviderChoice,
                ...(folderOwner.trim() ? { owner: folderOwner.trim() } : {}),
                ...(folderRepo.trim() ? { repo: folderRepo.trim() } : {}),
              };
      create.mutate({
        source: { type: "local", path: folder ?? "" },
        ...(repoProvider ? { repoProvider } : {}),
      });
      return;
    }
    create.mutate({
      source: {
        type: "clone",
        url: url.trim(),
        providerId: selectedCloneProvider.id,
      },
    });
  };

  return (
    // In a height-capped dialog the sources scroll and the submit row stays in view.
    <div className="flex min-h-0 flex-col gap-4">
      <div className="-mx-1 min-h-0 space-y-4 overflow-y-auto px-1 py-px scroll-thin">
        <div className="grid grid-cols-2 gap-2">
          {(
            [
              [
                "folder",
                FolderOpen,
                "Local folder",
                "Choose or create a folder. Its work stays on this computer until origin matches GitHub or a configured Gitea provider.",
              ],
              [
                "clone",
                GitBranch,
                "Clone repository",
                "Clone from GitHub or any configured Gitea server by URL or owner/repo.",
              ],
            ] as const
          ).map(([id, Icon, title, desc]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSource(id)}
              className={cn(
                // Phones: a compact one-line choice; the dialog's blurb already explains both.
                "flex items-center gap-2 rounded-xl border p-3 text-left transition-colors sm:block",
                source === id
                  ? "border-primary/50 bg-primary/[0.06]"
                  : "border-border hover:bg-accent/40",
              )}
            >
              <Icon
                className={cn(
                  "size-4 shrink-0 sm:mb-2",
                  source === id ? "text-primary" : "text-muted-foreground",
                )}
              />
              <div className="text-[13px] font-medium">{title}</div>
              <div className="mt-0.5 hidden text-2xs leading-snug text-muted-foreground sm:block">
                {desc}
              </div>
            </button>
          ))}
        </div>
        {source === "folder" ? (
          <div className="space-y-3">
            {platform.capabilities.folderPicker ? (
              <NativeFolderField value={folder} onChange={setFolder} />
            ) : (
              <FolderBrowser value={folder} onChange={setFolder} />
            )}
            {allProviders.length > 1 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <label className="text-xs text-muted-foreground" htmlFor="add-folder-provider">
                    Repository provider
                  </label>
                  <select
                    id="add-folder-provider"
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs"
                    value={folderProviderChoice}
                    onChange={(e) => setFolderProviderChoice(e.target.value)}
                  >
                    <option value="auto">Auto-detect from origin</option>
                    {allProviders.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.type === "gitea" ? "Gitea" : "GitHub"})
                      </option>
                    ))}
                    <option value="local">Local only</option>
                  </select>
                </div>
                {folderProviderChoice !== "auto" && folderProviderChoice !== "local" && (
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      value={folderOwner}
                      onChange={(e) => setFolderOwner(e.target.value)}
                      placeholder="Owner / org (optional if origin set)"
                      className="font-mono text-xs"
                    />
                    <Input
                      value={folderRepo}
                      onChange={(e) => setFolderRepo(e.target.value)}
                      placeholder="Repo name (optional if origin set)"
                      className="font-mono text-xs"
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-2.5">
            {allProviders.length > 1 && (
              <div className="flex items-center justify-between gap-3">
                <label className="text-xs text-muted-foreground" htmlFor="clone-provider">
                  Provider for owner/repo shorthand
                </label>
                <select
                  id="clone-provider"
                  className="h-8 rounded-md border border-border bg-background px-2 text-xs"
                  value={cloneProviderId}
                  onChange={(e) => setCloneProviderId(e.target.value)}
                  data-testid="clone-provider-select"
                >
                  {allProviders.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.baseUrl})
                    </option>
                  ))}
                </select>
              </div>
            )}
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={`${selectedCloneProvider.baseUrl}/owner/repo or owner/repo`}
              className="font-mono text-[13px]"
              autoFocus
            />
          </div>
        )}
      </div>
      <div className="flex shrink-0 justify-end">
        <Button disabled={!valid || create.isPending} onClick={submit}>
          {create.isPending ? (source === "clone" ? "Cloning…" : "Adding…") : submitLabel}
        </Button>
      </div>
    </div>
  );
}

export function AddProjectDialog() {
  const open = useUiStore((s) => s.addProjectOpen);
  const setOpen = useUiStore((s) => s.setAddProjectOpen);
  const navigate = useNavigate();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {/* dvh, not vh: on phones the browser's toolbar must not hide the Add button. */}
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-xl">
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>Add a project</DialogTitle>
          <DialogDescription>
            A folder on this computer or a repository on GitHub or Gitea. Factories work with all of
            them.
          </DialogDescription>
        </DialogHeader>
        <ProjectSourcePicker
          onCreated={(projectId) => {
            setOpen(false);
            // A new project's next step is a session: open its New session view.
            void navigate({ to: "/projects/$projectId/new", params: { projectId } });
          }}
        />
        <DialogFooter className="hidden" />
      </DialogContent>
    </Dialog>
  );
}
