---
section: security
---

- **A bracket wildcard that names CodeDen's home or an agent CLI's login asks at every level, however it is written.** `cat ~/.c[[:alpha:]]deden/install-token`, `~/.c[]o]deden` and `~/.c[[=o=]]deden` reach CodeDen's credentials as the shell expands them, but were read as plain names and didn't ask. A bracket expression is now read the way a shell reads it: POSIX sets (`[:alpha:]`, `[=o=]`, `[.o.]`), a leading `]`, escapes and ranges written backwards; a class holding a POSIX set, a `\` or a backwards range stands for any text in its folder name.
