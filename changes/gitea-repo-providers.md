---
section: added
---

- **Pluggable repo providers and full Gitea support.** Configure one or more self-hosted or local Gitea instances alongside GitHub under **Settings → Repo providers** (with Personal Access Tokens stored in the OS keychain or inherited from `tea` CLI config), and let each project auto-detect its provider from `origin` or explicitly select one in **Add project** and **Project → Settings → Repository provider**. Gitea projects support the full GitHub feature set: issue and PR sync, PR diffs and merging, reviews and collaborator write-access trust checks, commit statuses / Gitea Actions, evidence publishing on `codeden/evidence`, agent MCP tools (`list_issues`, `get_issue`, `create_issue`, `list_pull_requests`, plus Actions CI tools `list_ci_runs`, `get_ci_run`, `get_ci_logs`, `download_ci_artifact`, `rerun_ci_run` for both GitHub and Gitea), Docker sandbox credential brokering, and the software/dark factory loop.
