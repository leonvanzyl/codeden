# Repository providers and Gitea

CodeDen supports both **GitHub** (built in) and any number of self-hosted or local **Gitea** instances with the same issue, pull request, diff, evidence, automation, and software/dark factory workflows.

## Configuring providers

Open **Settings → Repo providers**:

- **GitHub** is built in and uses your `gh auth login` session by default (with an optional OS keychain fallback token via **Token**).
- Click **Add Gitea provider** to add a Gitea server:
  - **Display name:** e.g. `Local Gitea`
  - **Base URL:** e.g. `http://localhost:3000` or `https://git.example.com/gitea`
  - **Personal Access Token:** stored in your OS keychain (`forge.<id>.token`), never written to `settings.json`
  - **SSH host alias (optional):** if your git SSH remotes use a different host or `~/.ssh/config` alias than the web URL
  - **tea CLI login name (optional):** if no keychain token is stored, CodeDen can inherit a login from `~/.config/tea/config.yml` (matching by login name or base URL) or `GITEA_TOKEN` + `GITEA_URL`

Use **Test** on any provider to verify connectivity and see the authenticated username.

## Selecting a provider per project

- **Auto-detect (default):** Adding a local folder or cloning a repository matches `git remote get-url origin` against GitHub and all configured Gitea providers (HTTP/HTTPS with ports or subpaths, `ssh://`, and `git@host:owner/repo.git`).
- **Explicit selection:** In **Project → Settings → Repository provider** (or in the **Add project** dialog), choose **Auto-detect**, **Select provider** (pinning the project to GitHub or any configured Gitea provider with optional `owner`/`repo` coordinates), or **Local only**.

## Feature parity with GitHub

Gitea projects support the full CodeDen flow:

- **Issues and PR sync:** issues, comments, labels (names are resolved to numeric Gitea label IDs and created automatically when missing), pull requests, commits, reviews, requested reviewers, and combined commit statuses (Gitea Actions or external CI).
- **PR details, diffs, and merging:** unified diffs combined from `/pulls/{index}/files` and `/pulls/{index}.diff`, squash/merge/rebase merging, and branch updates.
- **Trust checks:** collaborator write-access resolution (`GET /repos/{owner}/{repo}/collaborators/{user}/permission`) for PR review feedback, issue triage, and factory trust gates.
- **Evidence:** screenshots and test logs committed to `codeden/evidence` via the Gitea Contents API and linked inline (`<baseUrl>/<owner>/<repo>/raw/commit/<sha>/<path>`), including authenticated loading of images from local/LAN Gitea servers.
- **Agent MCP tools:** agents on both GitHub and Gitea projects have `create_pull_request`, `attach_evidence`, `comment_on_issue`, `get_pr_status`, `list_issues`, `get_issue`, `create_issue`, `list_pull_requests`, plus Actions CI tools (`list_ci_runs`, `get_ci_run`, `get_ci_logs`, `download_ci_artifact`, `rerun_ci_run`), so sessions work end-to-end without needing `gh` or `tea` installed.
- **CI observability and control:** inspect workflow runs, individual job step details, execution logs, downloadable workflow artifacts (saved into CodeDen's managed artifact folder), and rerun failed jobs, individual jobs, or whole runs on both GitHub Actions and Gitea Actions.
- **Software and dark factory:** intake, classification, building, reviewing, merge queue, vision PRs (`codeden/vision`), CI checks, and automatic squash-merge reverts.
- **Docker sandboxes:** per-operation brokered git credentials scoped strictly to the configured Gitea provider's origin.

## Forgejo and Codeberg

Forgejo and Codeberg implement the Gitea REST API v1 surface, so adding them as a **Gitea** provider should work for core issue, pull request, and status flows. Only Gitea has been tested directly; Forgejo-specific API differences (particularly in Actions endpoints or newer Forgejo-only fields) are not yet verified.
