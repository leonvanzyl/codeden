---
section: added
---

- **An Unrestricted permission level, after Full.** It never asks for approval, for the session and every subagent or child session it starts, with every provider: not even for writes outside the worktree, CodeDen's own home and credentials, the agent CLIs' logins or the agents' own allow-lists, which Full still asks about. Claude runs with `bypassPermissions` and CodeDen's hook never asks, Codex runs without its sandbox and never asks, and CodeDen approves every request OpenCode, Cursor and Gemini CLI send. Read-only roles stay read-only, plan mode still plans and questions still reach you. It is opt-in only: choosing it in Settings → Autonomy, a project's Permissions, the composer's Permissions picker or an automation's editor asks for one confirmation, it shows as a warning wherever it appears, and no agent can set it. Use it only on a machine or sandbox you can afford to lose.
