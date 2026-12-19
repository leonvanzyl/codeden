---
section: fixed
---

- **Inline scripts that edit files in the worktree no longer ask about CodeDen's home.** A `python3 - <<'EOF'`, `python3 -c` or `node -e` script that only rewrites text in the worktree asked for approval at every level, Full and Unrestricted included, when its text held a comment such as `/** …` (read as a wildcard from the root) or an import path such as `'../store'` (which lands beside the worktree, inside CodeDen's home). A comment's opening in a string is no longer read as a wildcard, unless the script calls a glob function or runs a shell (a backtick in a Python script, such as Markdown in a comment it edits, no longer counts as one), and a plain `../x` that the script only rewrites as text (`replace`, `sub`) and that stays in the project's worktrees folder is judged like any file outside the worktree. CodeDen's credential files, other projects' folders and files the script opens beside the worktree still ask at every level.
