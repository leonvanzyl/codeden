---
section: changed
---

- **Memory has moved to each project.** A **Memory** row under every project in the sidebar (and a button on the project's home and in the command palette) opens its memory as a tree: your global files, then the project's own and each subfolder's, then Claude Code's auto memory. The Agents page keeps skills, subagents, MCP servers and hooks, and old links to its Memory tab land on the new page.
- **AGENTS.md is no longer filed under Codex.** It's marked **All agents**, since every coding agent reads it, Claude Code included where no CLAUDE.md applies. Session details → **What's loaded** now lists a Claude session's AGENTS.md in that case.
- **Files a memory file references show under it.** `@path` imports (marked **imported**) and Markdown links to local `.md` files (marked **linked**) are nested under the file that points at them, four levels deep, and open in the editor like any memory file. What's loaded lists the files a Claude session's memory imports.
