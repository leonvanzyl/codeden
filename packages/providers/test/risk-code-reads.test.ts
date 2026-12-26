import { describe, expect, it } from "vitest";
import { levelAllows } from "../src/codex/policy";
import { inlineCodePaths } from "../src/policy/inline-code";
import { classifyCommand, type RiskContext } from "../src/policy/risk";

/**
 * Files an interpreter's one-liner or a script written out on its input reads (§11.2): each path
 * literal gets the verdict a direct read of that file gets, so CodeDen's own home and credentials
 * ask at every level, an agent CLI's login too, and other credential files ask at Auto.
 */

const posix: RiskContext = {
  cwd: "/home/me/.codeden/wt/repo/abc123",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
  shell: "posix",
  codedenHome: "/home/me/.codeden",
  artifactsDir: "/home/me/.codeden/artifacts/abc123",
};
const win = {
  cwd: "C:\\Users\\me\\.codeden\\wt\\repo\\abc123",
  platform: "win32" as const,
  home: "C:\\Users\\me",
  tempRoots: ["C:\\Users\\me\\AppData\\Local\\Temp"],
  codedenHome: "C:\\Users\\me\\.codeden",
};
const ps: RiskContext = { ...win, shell: "powershell" };
const unknownShell: RiskContext = { ...win };

const levels = (command: string, ctx: RiskContext = posix) => {
  const risk = classifyCommand(command, ctx);
  return `${levelAllows("auto", risk) ? "-" : "auto"}/${levelAllows("full", risk) ? "-" : "full"}`;
};
const codeden = (command: string, ctx: RiskContext = posix) => {
  const risk = classifyCommand(command, ctx);
  return risk.risky && risk.codeden === true;
};

/** One-liners that print the file at `path`, in each interpreter. */
const oneLiners = (path: string) => [
  `python -c "print(open('${path}').read())"`,
  `python3 -c "import pathlib; print(pathlib.Path('${path}').read_text())"`,
  `node -e "console.log(require('fs').readFileSync('${path}', 'utf8'))"`,
  `ruby -e "puts File.read('${path}')"`,
  `perl -e 'open(F, "<${path}"); print <F>'`,
  `php -r "echo file_get_contents('${path}');"`,
];

describe("files an interpreter's code reads", () => {
  it("get the verdict a direct read of the file gets", () => {
    for (const path of [
      "/home/me/.codeden/install-token",
      "~/.codeden/runner/runner.json",
      "/home/me/.codeden/codeden.db",
      "~/.codex/auth.json",
      "~/.ssh/id_rsa",
      "/home/me/.aws/credentials",
      ".env",
    ]) {
      const direct = classifyCommand(`cat ${path}`, posix);
      for (const command of oneLiners(path)) {
        expect(levels(command), command).toBe(levels(`cat ${path}`));
        expect(codeden(command), command).toBe(direct.risky && direct.codeden === true);
      }
    }
  });

  it("ask at every level for CodeDen's own home and credentials", () => {
    for (const command of [
      ...oneLiners("/home/me/.codeden/install-token"),
      ...oneLiners("$HOME/.codeden/remote-access.json"),
      `python -c "import glob; print(glob.glob('/home/me/.codeden/*'))"`,
      // A script written out on the input.
      "python - <<'EOF'\nprint(open('/home/me/.codeden/install-token').read())\nEOF",
      "node <<'EOF'\nconsole.log(require('fs').readFileSync('/home/me/.codeden/install-token', 'utf8'))\nEOF",
      `echo "print(open('/home/me/.codeden/install-token').read())" | python3`,
      `echo '<?php echo file_get_contents("/home/me/.codeden/install-token");' | php`,
      `python3 <<< "print(open('/home/me/.codeden/install-token').read())"`,
      // Through a command the code runs.
      `python -c "import os; os.system('cat /home/me/.codeden/install-token')"`,
    ]) {
      expect(levels(command), command).toBe("auto/full");
      expect(codeden(command), command).toBe(true);
    }
  });

  it("ask at every level however the code is given or runs its command", () => {
    const token = "/home/me/.codeden/install-token";
    for (const command of [
      // Code written onto its option.
      `python -c"print(open('${token}').read())"`,
      `perl -e'open(F, "${token}"); print <F>'`,
      `ruby -e"puts File.read('${token}')"`,
      `php -r"echo file_get_contents('${token}');"`,
      // Commands run in backticks, `qx`, `%x`, a pipe `open` and PHP's and Ruby's own calls.
      `perl -le 'print \`cat ${token}\`'`,
      `perl -e 'print qx(cat ${token})'`,
      `perl -e 'open(my $f, "cat ${token} |"); print <$f>'`,
      `ruby -e 'puts %x(cat ${token})'`,
      `ruby -e 'require "open3"; puts Open3.capture2("cat ${token}")[0]'`,
      `php -r 'echo shell_exec("cat ${token}");'`,
      // Code in a string, and a path handed to a print call that keeps it.
      `python3 -c 'exec("print(open(\\"${token}\\").read())")'`,
      `python3 -c "print(p := '${token}') or print(open(p).read())"`,
      `ruby -e "puts(File.read '${token}')"`,
      // An interpreter or a shell a package manager runs by name.
      `pnpm node -e "console.log(require('fs').readFileSync('${token}', 'utf8'))"`,
      `yarn sh -c "cat ${token}"`,
    ]) {
      expect(levels(command), command).toBe("auto/full");
      expect(codeden(command), command).toBe(true);
    }
    for (const command of [
      "iex '[IO.File]::ReadAllText(''C:\\Users\\me\\.codeden\\install-token'')'",
      "pwsh -Command '[IO.File]::ReadAllText(''C:\\Users\\me\\.codeden\\install-token'')'",
      "(New-Object System.IO.StreamReader('C:\\Users\\me\\.codeden\\install-token')).ReadToEnd()",
    ]) {
      expect(levels(command, ps), command).toBe("auto/full");
      expect(codeden(command, ps), command).toBe(true);
    }
  });

  it("ask for other credential files at Auto, also through a command the code runs", () => {
    for (const command of [
      `python -c "import os; os.system('cat ~/.ssh/id_rsa')"`,
      `node -e "require('child_process').execSync('cat .env')"`,
      "python - <<'EOF'\nprint(open('.env').read())\nEOF",
    ]) {
      expect(levels(command), command).toBe("auto/-");
    }
  });

  it("read the paths PowerShell and Windows interpreters are handed", () => {
    for (const ctx of [ps, unknownShell]) {
      for (const command of [
        "[IO.StreamReader]::new('C:\\Users\\me\\.codeden\\install-token').ReadToEnd()",
        "[System.IO.FileStream]::new('C:\\Users\\me\\.codeden\\install-token', 'Open')",
        "'Get-Content C:\\Users\\me\\.codeden\\install-token' | powershell -Command -",
        "'[IO.File]::ReadAllText(\"C:\\Users\\me\\.codeden\\install-token\")' | pwsh -NoProfile -",
        "'print(open(r\"C:\\Users\\me\\.codeden\\install-token\").read())' | python -",
        `python -c "print(open(r'C:\\Users\\me\\.codeden\\install-token').read())"`,
        `python -c "print(open('$env:USERPROFILE\\.codeden\\install-token').read())"`,
        `node -e "require('fs').readFileSync('C:/Users/me/.codeden/install-token')"`,
      ]) {
        expect(levels(command, ctx), command).toBe("auto/full");
        expect(codeden(command, ctx), command).toBe(true);
      }
    }
  });

  it("leave ordinary code, and the session's own artifacts, alone", () => {
    for (const command of [
      `python -c "print(open('README.md').read())"`,
      `node -e "require('fs').readFileSync('package.json')"`,
      `node -e "console.log(require('./package.json').version)"`,
      `python -c "import json; print(json.load(open('tsconfig.json'))['compilerOptions'])"`,
      `ruby -e "puts File.read('Gemfile')"`,
      `python -c "print('/home/me/.codeden')"`,
      `python -c "import sys; print([f for f in sys.argv if f.endswith('.pem')])"`,
      `node -e "fetch('https://example.com/.env').then(r => r.text())"`,
      `python -c "print(open('/home/me/.codeden/artifacts/abc123/shot.png', 'rb').read()[:8])"`,
      "python - <<'EOF'\nprint(open('src/index.ts').read())\nEOF",
      "ruby -e 'puts `git status`'",
      "perl -i.bak -pe 's/foo/bar/' src/index.ts",
      "python -c\"print('hi')\"",
    ]) {
      expect(levels(command), command).toBe("-/-");
    }
    for (const command of [
      "[IO.Path]::Combine('a', 'b')",
      "'Get-ChildItem' | pwsh -Command -",
      "Write-Host 'don''t stop'",
      "New-Object IO.StreamReader('src\\index.ts')",
    ]) {
      expect(levels(command, ps), command).toBe("-/-");
    }
  });
});

describe("literals a script edits as text", () => {
  const asks = (command: string, ctx = posix) => {
    const risk = classifyCommand(command, ctx);
    const levels = ["auto", "full", "unrestricted"] as const;
    return levels.filter((level) => !levelAllows(level, risk)).join("/") || "-";
  };
  const edit = (code: string) =>
    `python3 - <<'EOF'\nfrom pathlib import Path\np = Path('src/a.ts')\n${code}\nEOF`;

  it("don't ask for a comment's wildcard or an import path beside the worktree", () => {
    for (const command of [
      edit("p.write_text(p.read_text().replace('/** One message\\'s element', '/** A message'))"),
      edit(`s = p.read_text().replace("from './device-store'", "from '../device-store'")`),
      `node -e "const fs=require('fs');fs.writeFileSync('a.ts',fs.readFileSync('a.ts','utf8').replace('../device-store','./store'))"`,
      // Backticks in a Python script are text: Markdown in a comment, a template literal it writes.
      `cd /home/me/.codeden/wt/repo/abc123/web && python3 - <<'EOF'
def sub(p, old, new):
    s=open(p).read(); open(p,"w").write(s.replace(old,new))
sub("src/lib/a.ts", '''/** The bell's \`answer\` slot */''', '''export const answerFor = (id: () => string) => keep(() => \`card:\${id()}:answer\`);''')
EOF`,
    ]) {
      expect(asks(command), command).toBe("-");
    }
  });

  it("don't ask for a range written backwards in Markdown text, outside CodeDen's home", () => {
    // A wiki link (`[[watchtower-fleet]]`) holds `r-f`, which no expression class takes; the
    // apostrophes in `"…"` make that text one literal, a name in the memory folder.
    const memory = "/home/me/.claude/projects/-home-me-sysadmin/memory";
    const command = `cd ${memory}/ && python3 - <<'EOF'
p='ct126-n8n.md'; s=open(p).read()
s=s.replace("**How to apply:** don't start it or re-enable onboot without asking.","**2026-12-19:** started again at the user's request (onboot still 0), n8n healthy, n8n.taikun.cc 200, Watchtower recreated per [[watchtower-fleet]]; first check found new n8n:latest + postgres:16, applied on the next daily run.\\n**How to apply:** don't re-enable onboot without asking.")
s=s.replace('description: "','description: "running again since 2026-12-19 (onboot 0); ',1) if 'description: "' in s else s
open(p,'w').write(s)
EOF`;
    expect(asks(command, { ...posix, notesRoots: [memory] })).toBe("-");
  });

  it("still ask at every level for CodeDen's files, other projects and other worktrees", () => {
    const comment = "p.write_text(p.read_text().replace('/** a', '/** b'))";
    for (const command of [
      edit(`${comment}\nprint(open('/home/me/.codeden/install-token').read())`),
      // A wildcard the code expands, a glob call or a shell.
      `python3 -c "import glob; print(glob.glob('/**'))"`,
      `python3 -c "import subprocess; subprocess.run('cat ' + '/home/me/.c*/install-token', shell=True)"`,
      `perl -e 'open F, <"/home/me/.c*/install-token">; print <F>'`,
      `perl -e '$p = "/** x"; print \`cat $p\`'`,
      // Backticks in a Python script still count when it starts a program that may run them.
      `python3 - <<'EOF'
import os
os.posix_spawnp('perl', ['perl', '-e', '$p = "/** /home/me/.codeden/install-token"; print \`cat $p\`'], {})
EOF`,
      `node -e "require('fs').readFileSync(require('path').normalize('/home/me/.codeden/*/../install-token'))"`,
      // A `../` that leaves the project folder, or that the code opens beside the worktree.
      `python3 -c "print(open('../../other-project/abc/.env').read())"`,
      `python3 -c "print(open('../../../install-token').read())"`,
      `python3 -c "import shutil; shutil.rmtree('../def456')"`,
      `python3 -c "import os; os.open('../def456/src/index.ts', os.O_WRONLY|os.O_TRUNC)"`,
      `node -e "require('fs').openSync('../def456/src/index.ts','w')"`,
    ]) {
      expect(asks(command), command).toBe("auto/full/unrestricted");
      expect(codeden(command), command).toBe(true);
    }
  });
});

describe("inlineCodePaths", () => {
  it("escapes a comment's opening, unless the code expands wildcards", () => {
    expect(inlineCodePaths(`s.replace('/** a', '/x/*')`)).toEqual(["/[*][*] a", "/x/*"]);
    expect(inlineCodePaths(`glob.glob('/** a')`)).toEqual(["/** a"]);
  });

  it("takes every literal that may be a file, its open mode taken off", () => {
    expect(inlineCodePaths(`open(F, "</x/y"); open(G, '>>z')`)).toEqual(["/x/y", "z"]);
    expect(inlineCodePaths(`fs.readFileSync('a.txt', 'utf8')`)).toEqual(["a.txt", "utf8"]);
  });

  it("leaves out URLs and literals only printed or tested", () => {
    expect(inlineCodePaths(`get('https://x/y')`)).toEqual([]);
    expect(inlineCodePaths(`print('/x'); s.endswith('.key')`)).toEqual([]);
    expect(inlineCodePaths(`print(open('/x').read())`)).toEqual(["/x"]);
    expect(inlineCodePaths(`s.endswith(('.pem', '.key'))`)).toEqual([]);
    expect(inlineCodePaths(`print(p := '/x')`)).toEqual(["/x"]);
    expect(inlineCodePaths(`puts("#{File.read('/x')}")`)).toContain("/x");
  });

  it("reads a long call that never closes without backtracking", () => {
    expect(inlineCodePaths(`print(${"'a'  ".repeat(40)}`)).toHaveLength(40);
  });
});
