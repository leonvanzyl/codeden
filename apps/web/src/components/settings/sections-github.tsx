import {
  BUILTIN_GITHUB_PROVIDER,
  type ForgeProviderSummary,
  forgeDisplayName,
  projectForge,
  type SecretsStatus,
} from "@codeden/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CircleAlert, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useClient } from "@/lib/api";
import { useSnapshotData } from "@/lib/queries";
import { cn } from "@/lib/utils";
import {
  emptyRepoProviderEditor,
  RepoProviderDialog,
  type RepoProviderEditorState,
} from "./repo-provider-dialog";
import { useSecrets } from "./secret-field";
import { SettingRow, SettingsSection } from "./settings-ui";

function sourceLabel(
  source: string | null | undefined,
  secretBackend?: SecretsStatus["backend"],
): string {
  switch (source) {
    case "gh":
      return "the GitHub CLI";
    case "tea":
      return "the tea CLI config";
    case "keychain":
      return secretBackend === "file"
        ? "secrets.json (0600)"
        : secretBackend === "memory"
          ? "in-memory secret store"
          : "the OS keychain";
    case "env":
      return "the environment";
    default:
      return "credentials";
  }
}

/** Settings → Repo providers (§9): built-in GitHub plus user-configured Gitea instances. */
export function GithubSettings() {
  const client = useClient();
  const queryClient = useQueryClient();
  const projects = useSnapshotData((s) => s.projects, []);
  const configured = useSnapshotData((s) => s.settings.repoProviders, []);
  const [editor, setEditor] = useState<RepoProviderEditorState | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const secretsStatus = useSecrets();
  const secretBackend = secretsStatus.data?.backend;

  const { data, isFetching, refetch, error } = useQuery({
    queryKey: ["repo-providers", "list"],
    queryFn: () => client.repoProviders.list(true),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["repo-providers"] });
    void queryClient.invalidateQueries({ queryKey: ["github"] });
  };

  const save = useMutation({
    mutationFn: async (form: RepoProviderEditorState) => {
      if (form.mode === "create") {
        return client.repoProviders.create({
          name: form.name.trim(),
          type: "gitea",
          baseUrl: form.baseUrl.trim(),
          sshHost: form.sshHost.trim() || null,
          teaLogin: form.teaLogin.trim() || null,
          ...(form.token.trim() ? { token: form.token.trim() } : {}),
        });
      }
      if (!form.providerId) throw new Error("Missing provider id");
      if (form.builtIn) {
        return client.repoProviders.update(form.providerId, {
          ...(form.token.trim() ? { token: form.token.trim() } : {}),
          ...(form.clearToken ? { clearToken: true } : {}),
        });
      }
      return client.repoProviders.update(form.providerId, {
        name: form.name.trim(),
        baseUrl: form.baseUrl.trim(),
        sshHost: form.sshHost.trim() || null,
        teaLogin: form.teaLogin.trim() || null,
        ...(form.token.trim() ? { token: form.token.trim() } : {}),
        ...(form.clearToken ? { clearToken: true } : {}),
      });
    },
    onSuccess: (summary, form) => {
      invalidate();
      setEditor(null);
      const savedToken = Boolean(form.token.trim());
      const description =
        savedToken && secretBackend === "file"
          ? "No OS keychain is available, so the token was saved in <home>/secrets.json (0600, plaintext)."
          : savedToken && secretBackend === "memory"
            ? "No OS keychain is available, so the token lasts until the server restarts."
            : undefined;
      toast.success(
        summary.connection?.connected
          ? `Saved ${summary.config.name} (signed in as ${summary.connection.login})`
          : `Saved ${summary.config.name}`,
        description ? { description } : undefined,
      );
    },
    onError: (e) => toast.error("Couldn't save repo provider", { description: e.message }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => client.repoProviders.remove(id),
    onSuccess: () => {
      setConfirmRemoveId(null);
      invalidate();
      toast.success("Removed repo provider");
    },
    onError: (e) => toast.error("Couldn't remove repo provider", { description: e.message }),
  });

  const test = async (id: string) => {
    setTestingId(id);
    try {
      const conn = await client.repoProviders.test(id);
      invalidate();
      if (conn.connected) {
        toast.success(`Connected to ${conn.providerName} as ${conn.login ?? "authenticated user"}`);
      } else {
        toast.error(`Couldn't connect to ${conn.providerName}`, {
          description: conn.message ?? undefined,
        });
      }
    } catch (e) {
      toast.error("Connection check failed", {
        description: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setTestingId(null);
    }
  };

  const providers: ForgeProviderSummary[] = data?.providers ?? [
    { config: BUILTIN_GITHUB_PROVIDER, builtIn: true, hasStoredToken: false, connection: null },
    ...configured.map((config) => ({
      config,
      builtIn: false,
      hasStoredToken: false,
      connection: null,
    })),
  ];

  const nameById = new Map(providers.map((p) => [p.config.id, p.config.name]));

  const openEdit = (p: ForgeProviderSummary) =>
    setEditor({
      mode: "edit",
      providerId: p.config.id,
      builtIn: p.builtIn,
      name: p.config.name,
      baseUrl: p.config.baseUrl,
      initialBaseUrl: p.config.baseUrl,
      sshHost: p.config.sshHost ?? "",
      teaLogin: p.config.teaLogin ?? "",
      token: "",
      clearToken: false,
      hasStoredToken: p.hasStoredToken,
    });

  return (
    <div className="space-y-6">
      <SettingsSection
        title="Repository providers"
        description={
          secretBackend === "file"
            ? "Configure GitHub and self-hosted Gitea instances for issues, pull requests, checks, evidence and the software factory. No OS keychain is available on this host, so tokens are stored in plaintext inside <home>/secrets.json (mode 0600) and never in settings.json."
            : secretBackend === "memory"
              ? "Configure GitHub and self-hosted Gitea instances for issues, pull requests, checks, evidence and the software factory. No OS keychain is available, so tokens are kept in memory until the server restarts."
              : "Configure GitHub and self-hosted Gitea instances for issues, pull requests, checks, evidence and the software factory. Tokens live in the OS keychain and are never saved in settings.json."
        }
      >
        <div className="flex items-center justify-between gap-2 px-4 py-3">
          <p className="text-xs text-muted-foreground">
            {error
              ? error.message
              : `${providers.length} provider${providers.length === 1 ? "" : "s"} configured`}
          </p>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => void refetch()}
              disabled={isFetching}
            >
              <RefreshCw className={cn("size-3.5", isFetching && "animate-spin")} /> Re-check all
            </Button>
            <Button
              size="sm"
              onClick={() => setEditor(emptyRepoProviderEditor())}
              data-testid="add-repo-provider"
            >
              <Plus className="size-3.5" /> Add Gitea provider
            </Button>
          </div>
        </div>
        {providers.map((p) => {
          const conn = p.connection;
          const connected = conn?.connected ?? false;
          const help = conn
            ? connected
              ? `${p.config.baseUrl} · Signed in${conn.login ? ` as ${conn.login}` : ""} via ${sourceLabel(conn.source, secretBackend)}.`
              : `${p.config.baseUrl} · ${conn.message ?? "Not connected"}`
            : `${p.config.baseUrl} · Checking…`;
          return (
            <SettingRow
              key={p.config.id}
              label={`${p.config.name}${p.config.type === "gitea" ? " (Gitea)" : ""}`}
              help={help}
            >
              <div
                className="flex flex-wrap items-center gap-2"
                data-testid={p.builtIn ? "github-connection" : `repo-provider-${p.config.id}`}
              >
                <span
                  className={cn(
                    "inline-flex items-center gap-1 text-xs",
                    connected ? "text-status-done" : "text-status-waiting",
                  )}
                >
                  {connected ? (
                    <CheckCircle2 className="size-3.5" />
                  ) : (
                    <CircleAlert className="size-3.5" />
                  )}
                  {conn ? (connected ? "Connected" : "Not connected") : "…"}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void test(p.config.id)}
                  disabled={testingId === p.config.id}
                >
                  <RefreshCw
                    className={cn("size-3", testingId === p.config.id && "animate-spin")}
                  />{" "}
                  Test
                </Button>
                <Button size="sm" variant="ghost" onClick={() => openEdit(p)}>
                  <Pencil className="size-3" /> {p.builtIn ? "Token" : "Edit"}
                </Button>
                {!p.builtIn &&
                  (confirmRemoveId === p.config.id ? (
                    <span className="inline-flex items-center gap-1">
                      <Button
                        size="sm"
                        variant="destructive"
                        onClick={() => remove.mutate(p.config.id)}
                        disabled={remove.isPending}
                      >
                        Remove
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setConfirmRemoveId(null)}
                        disabled={remove.isPending}
                      >
                        Cancel
                      </Button>
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-destructive hover:text-destructive"
                      onClick={() => setConfirmRemoveId(p.config.id)}
                      disabled={remove.isPending}
                    >
                      <Trash2 className="size-3" />
                    </Button>
                  ))}
              </div>
            </SettingRow>
          );
        })}
      </SettingsSection>

      <SettingsSection
        title="Projects"
        description="Projects auto-detect their provider from git origin, or can be pinned in Project → Settings."
      >
        {projects.length === 0 ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">No projects added yet.</p>
        ) : (
          projects.map((p) => {
            const forge = projectForge(p);
            const providerLabel = forge
              ? (nameById.get(forge.providerId) ?? forgeDisplayName(forge.providerType))
              : null;
            return (
              <SettingRow
                key={p.id}
                label={p.name}
                help={
                  forge
                    ? `${providerLabel} · ${forge.owner}/${forge.repo}${forge.manual ? " (pinned)" : ""}`
                    : p.forgeMode === "local"
                      ? "Set to local-only"
                      : "No matching provider remote"
                }
              >
                <span className="text-2xs text-muted-foreground">
                  {forge ? "Issue & PR flow" : "Local only"}
                </span>
              </SettingRow>
            );
          })
        )}
      </SettingsSection>

      <RepoProviderDialog
        editor={editor}
        saving={save.isPending}
        secretBackend={secretBackend}
        onChange={setEditor}
        onSave={(form) => save.mutate(form)}
      />
    </div>
  );
}
