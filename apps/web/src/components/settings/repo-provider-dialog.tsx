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

export interface RepoProviderEditorState {
  mode: "create" | "edit";
  providerId?: string;
  builtIn?: boolean;
  name: string;
  baseUrl: string;
  initialBaseUrl?: string;
  sshHost: string;
  teaLogin: string;
  token: string;
  clearToken: boolean;
  hasStoredToken: boolean;
}

export const emptyRepoProviderEditor = (): RepoProviderEditorState => ({
  mode: "create",
  name: "Local Gitea",
  baseUrl: "http://localhost:3000",
  sshHost: "",
  teaLogin: "",
  token: "",
  clearToken: false,
  hasStoredToken: false,
});

interface RepoProviderDialogProps {
  editor: RepoProviderEditorState | null;
  saving: boolean;
  onChange: (next: RepoProviderEditorState | null) => void;
  onSave: (form: RepoProviderEditorState) => void;
}

/** Add/edit modal for repository providers (built-in GitHub fallback token or Gitea servers). */
export function RepoProviderDialog({ editor, saving, onChange, onSave }: RepoProviderDialogProps) {
  return (
    <Dialog open={editor !== null} onOpenChange={(open) => !open && onChange(null)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {editor?.mode === "create"
              ? "Add Gitea repository provider"
              : editor?.builtIn
                ? "GitHub fallback token"
                : `Edit ${editor?.name}`}
          </DialogTitle>
          <DialogDescription>
            {editor?.builtIn
              ? "GitHub normally uses your `gh auth login` session. Set an optional OS keychain Personal Access Token as a fallback."
              : "Connect a self-hosted or local Gitea server. Personal Access Tokens are stored in your OS keychain and never written to settings.json."}
          </DialogDescription>
        </DialogHeader>
        {editor && (
          <div className="space-y-3">
            {!editor.builtIn && (
              <>
                <div className="space-y-1">
                  <label className="text-xs font-medium" htmlFor="rp-name">
                    Display name
                  </label>
                  <Input
                    id="rp-name"
                    value={editor.name}
                    onChange={(e) => onChange({ ...editor, name: e.target.value })}
                    placeholder="Local Gitea"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium" htmlFor="rp-url">
                    Base URL
                  </label>
                  <Input
                    id="rp-url"
                    value={editor.baseUrl}
                    onChange={(e) => onChange({ ...editor, baseUrl: e.target.value })}
                    placeholder="http://localhost:3000 or https://git.example.com"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-xs font-medium" htmlFor="rp-ssh">
                      SSH host alias (optional)
                    </label>
                    <Input
                      id="rp-ssh"
                      value={editor.sshHost}
                      onChange={(e) => onChange({ ...editor, sshHost: e.target.value })}
                      placeholder="e.g. git.local"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium" htmlFor="rp-tea">
                      tea CLI login name (optional)
                    </label>
                    <Input
                      id="rp-tea"
                      value={editor.teaLogin}
                      onChange={(e) => onChange({ ...editor, teaLogin: e.target.value })}
                      placeholder="Falls back to URL match"
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
              </>
            )}
            <div className="space-y-1">
              <label className="text-xs font-medium" htmlFor="rp-token">
                Personal Access Token{" "}
                {editor.hasStoredToken
                  ? "(leave blank to keep current)"
                  : "(stored in OS keychain)"}
              </label>
              <Input
                id="rp-token"
                type="password"
                autoComplete="off"
                value={editor.token}
                onChange={(e) => onChange({ ...editor, token: e.target.value, clearToken: false })}
                placeholder={editor.hasStoredToken ? "••••••••" : "Paste Personal Access Token"}
                className="font-mono text-xs"
              />
              {editor.hasStoredToken && !editor.token && (
                <label className="mt-1 flex items-center gap-2 text-2xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={editor.clearToken}
                    onChange={(e) => onChange({ ...editor, clearToken: e.target.checked })}
                  />
                  Remove stored token from keychain
                </label>
              )}
              {editor.mode === "edit" &&
                !editor.builtIn &&
                editor.hasStoredToken &&
                !editor.token.trim() &&
                editor.initialBaseUrl &&
                editor.baseUrl.trim().replace(/\/+$/, "").toLowerCase() !==
                  editor.initialBaseUrl.trim().replace(/\/+$/, "").toLowerCase() && (
                  <p className="text-2xs text-status-waiting">
                    Changing the Base URL clears the existing stored token so it is never sent to
                    the new server. Paste a token for the new URL if needed.
                  </p>
                )}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onChange(null)}>
            Cancel
          </Button>
          <Button
            disabled={
              !editor ||
              saving ||
              (editor.builtIn
                ? !editor.token.trim() && !editor.clearToken
                : !editor.name.trim() || !editor.baseUrl.trim())
            }
            onClick={() => editor && onSave(editor)}
            data-testid="save-repo-provider"
          >
            {saving ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
