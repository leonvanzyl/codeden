---
section: added
---

- **Let agents run Unrestricted in one project.** A project's Settings tab has **Agents may run Unrestricted in this project**, off by default and turned on only after a confirmation. While it is on, the sessions the factory, the project's PM, the orchestrator and automations start there (and forks or hand-offs of their work) get the project's level, Unrestricted included, instead of Full. CodeDen's own home and credentials, the agent CLIs' logins and agents' own allow-lists still ask at every level, the orchestrator and PMs stay read-only, and automations still can't ask for Unrestricted themselves. Turning it off moves the project's open agent sessions back to Full at once.
