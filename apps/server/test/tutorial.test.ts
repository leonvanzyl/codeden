import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FactoryItem, githubPrId, localWorkUrl } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { kinds, TutorialEnv } from "./support/tutorial-env";

/**
 * The factory tutorial (§13), through its routes: nothing is made before the yes, a repository
 * only as it was agreed to, each step ends only on the event that is its own, and a restart, a
 * failure or leaving loses nothing. What goes wrong around it is in `tutorial-recovery.test.ts`.
 */
let env: TutorialEnv;

beforeEach(async () => {
  env = await TutorialEnv.start();
});
afterEach(() => env.end());

describe("the offer", () => {
  it("makes nothing until the yes, and nothing at all on a no", async () => {
    const offered = await env.open();
    expect(offered.offer).toMatchObject({
      folder: env.folder(),
      dailyBudgetUsd: 5,
      agents: ["Fake"],
    });
    // Neither another step's answer nor a look changes that.
    expect((await env.reply({ do: "keep_vision" })).status).toBe(409);
    expect((await env.reply({ do: "ask", text: "Make it green" }, "ask")).status).toBe(409);
    await env.look();
    expect(env.now().step).toBe("offer");
    await env.say({ do: "decline" });
    expect((await env.reply({ do: "agree" })).status).toBe(409);
    expect(existsSync(join(env.home, "projects"))).toBe(false);
    expect(env.server.services.projects.list()).toHaveLength(0);
    expect(env.repositories.size).toBe(0);
  });

  it("is only reached with the token", async () => {
    await env.open();
    const request = { tutorialId: env.now().id, step: "offer", answer: { do: "agree" } };
    for (const [path, body] of [
      ["", undefined],
      ["/open", {}],
      ["/answer", request],
    ] as const)
      expect((await env.request(`/tutorial${path}`, body, "wrong")).status, path).toBe(401);
    expect(env.now().step).toBe("offer");
  });
});

describe("leaving", () => {
  it("doesn't wait behind another answer, and keeps what that one came to", async () => {
    const { proposal } = await env.untilRepository();
    if (!proposal) throw new Error("no proposal");
    let goOn = () => {};
    const held = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    env.before = (command) => (command === "git" ? held : Promise.resolve());
    const hanging = env.reply({ do: "create_repository", proposal });
    expect((await env.say({ do: "leave" })).status).toBe("left");
    goOn();
    expect((await hanging).body.tutorial.status).toBe("left");
    expect(env.repositories.size).toBe(1);
    expect((await env.look()).status).toBe("left");
    expect(await env.open()).toMatchObject({ status: "active" });
    expect(kinds(env.now())).toContain("repository_created");
  });
});

describe("setting up", () => {
  it("waits for what the app needs before it makes anything, and goes on once it is there", async () => {
    env.hasNode = false;
    await env.open();
    const missing = await env.say({ do: "agree" });
    expect(missing).toMatchObject({ step: "ready", problem: { kind: "node" } });
    expect(existsSync(env.folder())).toBe(false);
    env.hasNode = true;
    expect(await env.say({ do: "check" })).toMatchObject({ step: "vision", problem: null });
    expect(existsSync(join(env.folder(), "index.html"))).toBe(true);
  });

  it("asks for a sign-in only from someone who chooses GitHub", async () => {
    env.signedIn = false;
    const asked = { step: "repository", proposal: null, problem: null };
    expect(await env.untilRepository()).toMatchObject(asked);
    expect(await env.look()).toMatchObject(asked);
    const signIn = { kind: "github", fix: { kind: "login" } };
    expect(await env.say({ do: "propose" })).toMatchObject({ ...asked, problem: signIn });
    expect(await env.say({ do: "check" })).toMatchObject({ ...asked, problem: signIn });
    env.signedIn = true;
    expect(await env.say({ do: "check" })).toMatchObject({
      step: "repository",
      problem: null,
      proposal: { owner: "octo", name: "little-list", visibility: "private" },
    });
    // Signed in is no yes to anything yet.
    expect(env.repositories.size).toBe(0);
  });

  it("creates the repository only as it was shown, and tries a failed push again", async () => {
    await env.open();
    await env.say({ do: "agree" });
    await env.say({ do: "add_goal", goal: "Share the list with my sister" });
    expect(env.now().goals[0]).toBe("Share the list with my sister");
    await env.say({ do: "keep_vision" });
    const { proposal } = env.now();
    if (!proposal) throw new Error("no proposal");
    expect(proposal).toMatchObject({ owner: "octo", name: "little-list", visibility: "private" });
    expect(readFileSync(join(env.folder(), "VISION.md"), "utf8")).toContain("- Share the list");

    // A yes to something else is a yes to nothing.
    for (const other of [{ visibility: "public" as const }, { name: "x" }, { commits: 7 }]) {
      const yes = { do: "create_repository" as const, proposal: { ...proposal, ...other } };
      expect((await env.reply(yes)).status).toBe(409);
    }
    // So is one from before the project changed.
    writeFileSync(join(env.folder(), "notes.md"), "Later\n");
    env.git(env.folder(), "add", "--all");
    env.git(env.folder(), "-c", "user.name=Ada", "-c", "user.email=a@b.c", "commit", "-qm", "two");
    const stale = await env.say({ do: "create_repository", proposal });
    expect(stale).toMatchObject({ step: "repository", problem: { kind: "setup" } });
    expect(env.repositories.size).toBe(0);

    env.pushFails = true;
    const agreed = stale.proposal;
    if (!agreed) throw new Error("no proposal");
    const failed = await env.say({ do: "create_repository", proposal: agreed });
    expect(failed.problem?.detail).toContain("no route to host");
    env.pushFails = false;
    const made = await env.say({ do: "create_repository", proposal: agreed });
    expect(made.step).toBe("switch_on");
    expect([...env.repositories]).toEqual([["octo/little-list", { private: true }]]);
    expect(env.git(env.bare("octo/little-list"), "rev-parse", "main")).toBe(agreed.commit);
    const { autonomyMode, factoryLimits } = env.server.services.projects.get(
      env.now().projectId ?? "",
    );
    expect(autonomyMode).toBe("software_factory");
    expect(factoryLimits).toMatchObject({
      autoMerge: true,
      maxConcurrentSessions: 1,
      dailyBudget: { usd: 5, tokens: expect.any(Number) },
      itemBudget: { usd: expect.any(Number), tokens: expect.any(Number) },
    });
  });
});

describe("the walk", () => {
  it("moves on only with what really happened, also over a restart, to the end", async () => {
    const projectId = await env.untilAsk();
    await env.say({ do: "ask", text: "make it green" });
    expect(env.issues).toMatchObject([{ title: "Make it green", labels: expect.any(Array) }]);
    expect(kinds(env.now()).slice(-2)).toEqual(["asked", "filed"]);

    const set = env.takenOn(projectId);
    expect(kinds(await env.look()).at(-1)).toBe("picked_up");
    // Looking again says nothing twice.
    expect(kinds(await env.look())).toEqual(kinds(env.now()));
    await env.restart();
    env.runApp();
    expect(env.now().step).toBe("change");
    const plan = { outcome: "implement", summary: "", details: null, testPath: null } as const;
    const investigation = { kind: "analysis" as const, at: new Date().toISOString(), ...plan };
    set({ stage: "building", builderSessionId: "s-1" });
    expect(kinds(await env.look()).at(-1)).toBe("picked_up");
    set({ investigation });
    expect(kinds(await env.look()).at(-1)).toBe("building");
    const pr = { number: 2, url: "https://github.com/octo/little-list/pull/2", state: "open" };
    set({ stage: "verifying", pr: pr as FactoryItem["pr"], reviewerSessionId: "s-2" });
    expect(kinds(await env.look()).at(-1)).toBe("reviewing");
    const longAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    set({ stage: "watching", mergedAt: longAgo, mergeSha: "second" });
    // Merged, and the app still runs what it ran before, however long ago that was.
    expect(await env.look()).toMatchObject({ step: "change", problem: { kind: "app_behind" } });
    expect(kinds(env.now()).at(-1)).toBe("merged");
    env.app = { ...env.app, sha: "second" };
    expect(await env.look()).toMatchObject({ step: "look" });
    expect(kinds(env.now()).at(-1)).toBe("live");
    // Only once they have seen it comes the dark factory, and they switch it on themselves.
    expect((await env.say({ do: "looked" })).step).toBe("dark");
    expect((await env.look()).step).toBe("dark");
    const { factory, projects } = env.server.services;
    const { factoryLimits: limits } = projects.get(projectId);
    await factory.setMode(projectId, { mode: "dark_factory", limits });
    expect((await env.look()).step).toBe("scout");
    expect(env.now().moments.at(-1)).toMatchObject({ kind: "dark_on", how: "settings" });
    env.server.services.factory.data.createItem({
      projectId,
      workKey: "issue:3",
      title: "Undo a removed task",
      summary: "",
      source: "discovery",
      stage: "backlog",
      issue: { number: 3, url: "https://github.com/octo/little-list/issues/3" },
    });
    expect(await env.look()).toMatchObject({ step: "stop" });
    expect(env.now().moments.at(-1)).toMatchObject({ kind: "found", title: "Undo a removed task" });

    expect((await env.look()).step).toBe("stop");
    await env.server.services.factory.setKillSwitch(projectId, true);
    expect((await env.look()).step).toBe("stopped");
    await env.server.services.factory.setKillSwitch(projectId, false);
    expect((await env.look()).step).toBe("leave");
    expect((await env.say({ do: "shown_around" })).cost).toEqual({ usd: 0, billing: "unknown" });
    const over = await env.say({ do: "finish", choice: "remove" });
    expect(over.status).toBe("ended");
    // Out of CodeDen; the folder and the repository are the person's.
    expect(env.server.services.projects.list()).toHaveLength(0);
    expect(existsSync(join(env.folder(), "index.html"))).toBe(true);
    expect(env.repositories.has("octo/little-list")).toBe(true);
  });

  it("goes the same way without GitHub, with everything kept on this computer", async () => {
    env.signedIn = false;
    await env.untilRepository();
    // Also after they had chosen GitHub, and it turned out to need a sign-in.
    await env.say({ do: "propose" });
    const kept = await env.say({ do: "keep_local" });
    expect(kept).toMatchObject({ step: "switch_on", problem: null });
    expect(kinds(kept).slice(-2)).toEqual(["kept_local", "factory_on"]);
    const id = await env.appRuns();
    const { github, projects } = env.server.services;
    expect(projects.get(id)).toMatchObject({ kind: "local", autonomyMode: "software_factory" });

    const filed = (await env.say({ do: "ask", text: "make it green" })).moments.at(-1);
    const issue = { number: 1, url: localWorkUrl(id, 1) };
    expect(filed).toMatchObject({ kind: "filed", ...issue });
    expect(await github.listIssues(id)).toMatchObject([{ ...issue, title: "Make it green" }]);
    const set = env.takenOn(id, issue.url);
    expect(kinds(await env.look()).at(-1)).toBe("picked_up");
    const css = readFileSync(join(env.folder(), "style.css"), "utf8");
    const pr = await env.submitHere(id, issue.number, { "style.css": `${css}\n/* green */\n` });
    const ref = { number: pr.number, url: pr.url, state: "open" as const };
    set({ stage: "verifying", pr: ref, reviewerSessionId: "s-2" });
    expect((await env.look()).moments.at(-1)).toMatchObject({ kind: "reviewing", url: pr.url });

    // Merged by the person, which leaves its commit only in the project's own history.
    env.app = { ...env.app, sha: env.git(env.folder(), "rev-parse", "main") };
    await github.mergePr(githubPrId(id, pr.number), { method: "squash" });
    const mergedAt = new Date().toISOString();
    set({ stage: "merged", pr: { ...ref, state: "merged" }, mergedAt });
    expect(await env.look()).toMatchObject({ step: "change" });
    expect(kinds(env.now()).at(-1)).toBe("merged");
    expect(readFileSync(join(env.folder(), "style.css"), "utf8")).toContain("green");
    // The app was started from a later commit, which has it.
    writeFileSync(join(env.folder(), "notes.md"), "Later\n");
    env.commit(env.folder(), "Notes");
    env.app = { ...env.app, sha: env.git(env.folder(), "rev-parse", "main") };
    expect(await env.look()).toMatchObject({ step: "look" });

    await env.say({ do: "looked" });
    await env.say({ do: "skip_dark" });
    await env.server.services.factory.setKillSwitch(id, true);
    await env.look();
    await env.say({ do: "leave_stopped" });
    await env.say({ do: "shown_around" });
    expect((await env.say({ do: "finish", choice: "remove" })).status).toBe("ended");
    expect(projects.list()).toHaveLength(0);
    expect(existsSync(join(env.folder(), "index.html"))).toBe(true);
    expect([env.repositories.size, env.issues.length]).toEqual([0, 0]);
  });

  it("says what stands in the way, and can be put aside and taken up again", async () => {
    const projectId = await env.untilAsk();
    await env.say({ do: "ask", text: "Call it Groceries" });
    const set = env.takenOn(projectId);
    set({ stage: "failed", reason: "review: request_changes", failureKind: "checks" });
    expect(await env.look()).toMatchObject({
      step: "change",
      problem: { kind: "work", detail: "review: request_changes" },
    });
    await env.server.services.factory.setKillSwitch(projectId, true);
    set({ stage: "backlog", reason: null, failureKind: null });
    expect((await env.look()).problem?.kind).toBe("stopped_elsewhere");

    await env.say({ do: "leave" });
    await env.server.services.factory.setKillSwitch(projectId, false);
    set({ stage: "rejected", reason: "Out of scope for the vision" });
    expect((await env.look()).status).toBe("left");
    // Taken up again, it is where things are now.
    const back = await env.open();
    expect(back).toMatchObject({ status: "active", step: "ask", problem: null });
    expect(back.moments.at(-1)).toMatchObject({
      kind: "dropped",
      reason: expect.stringContaining("vision"),
    });
  });
});
