import {
  ArchivedSessionsQuery,
  CreateProjectRequest,
  checksOf,
  isForgeProject,
  type ProjectChecksResponse,
  ProjectCommandsQuery,
  ReorderProjectsRequest,
  type SessionFileList,
  type SlashCommandList,
  UpdateProjectRequest,
} from "@codeden/contracts";
import { Hono } from "hono";
import { z } from "zod";
import type { AppServices } from "../services/container";
import { listFolderFiles } from "../services/files/session-files";
import { inspectProjectConfig } from "../services/projects/project-config";
import { archivedSessionsPage } from "../services/sessions/archived";
import { jsonBody, queryOf } from "./validate";

/**
 * `/api/projects`: add from a folder or clone, list, reorder, update (and pin), archive, and
 * re-detect the folder's git checkout and GitHub remote (`refresh`, `disconnect-github`).
 * `sessions/archived` pages through the project's archived sessions (the snapshot carries only
 * the recent ones).
 * `commands` and `files` feed the composer's `/` and `@` menus in the New session draft, before
 * the session and its worktree exist: they read the project folder. `checks` lists the project's
 * checks a new session would freeze, for "Keep going until checks pass" (§9 Project checks).
 */
export function projectRoutes(s: AppServices) {
  return new Hono()
    .get("/", queryOf(z.object({ archived: z.enum(["true", "false"]).optional() })), (c) =>
      c.json(s.projects.list({ includeArchived: c.req.valid("query").archived === "true" })),
    )
    .post("/", jsonBody(CreateProjectRequest), async (c) => {
      const created = await s.projects.create(c.req.valid("json"));
      if (isForgeProject(created.project)) s.github.sync.soon(created.project.id, { now: true });
      return c.json(created, 201);
    })
    .put("/order", jsonBody(ReorderProjectsRequest), (c) =>
      c.json({ projects: s.projects.reorder(c.req.valid("json").projectIds) }),
    )
    .get("/:id", (c) => c.json(s.projects.get(c.req.param("id"))))
    .patch("/:id", jsonBody(UpdateProjectRequest), async (c) => {
      const id = c.req.param("id");
      const patch = c.req.valid("json");
      let updated: ReturnType<typeof s.projects.get>;
      if (patch.repoProvider && patch.execution) {
        // Apply provider selection first so Docker/box validation sees the new repository link.
        const { execution, ...rest } = patch;
        const afterProvider = await s.projects.updateWithDetection(id, rest);
        await s.sandboxes.assertUsable(afterProvider, execution.backend);
        updated = s.projects.update(id, { execution });
      } else {
        // Docker must be there to switch a project to it (checked now, not cached).
        if (patch.execution) {
          const current = s.projects.get(id);
          await s.sandboxes.assertUsable(current, patch.execution.backend);
        }
        updated = patch.repoProvider
          ? await s.projects.updateWithDetection(id, patch)
          : s.projects.update(id, patch);
      }
      if (patch.repoProvider && isForgeProject(updated)) {
        s.github.sync.soon(id, { now: true });
      }
      return c.json(updated);
    })
    .get("/:id/commands", queryOf(ProjectCommandsQuery), (c) =>
      c.json<SlashCommandList>(
        s.agentConfig.projectSlashCommands(c.req.param("id"), c.req.valid("query").provider),
      ),
    )
    .get("/:id/sessions/archived", queryOf(ArchivedSessionsQuery), (c) => {
      const project = s.projects.get(c.req.param("id"));
      return c.json(archivedSessionsPage(s.db, project.id, c.req.valid("query")));
    })
    .get("/:id/files", (c) =>
      c.json<SessionFileList>(
        listFolderFiles(s.projects.get(c.req.param("id")).path, s.paths.home),
      ),
    )
    .get("/:id/checks", (c) => {
      const { config, problems } = inspectProjectConfig(s.projects.get(c.req.param("id")).path);
      return c.json<ProjectChecksResponse>({ checks: checksOf(config), problems });
    })
    .post("/:id/refresh", async (c) => c.json(await s.redetector.refresh(c.req.param("id"))))
    .post("/:id/disconnect-github", async (c) =>
      c.json(await s.projects.disconnectGithub(c.req.param("id"))),
    )
    .delete("/:id", (c) => {
      s.projects.archive(c.req.param("id"));
      return c.json({ ok: true as const });
    });
}
