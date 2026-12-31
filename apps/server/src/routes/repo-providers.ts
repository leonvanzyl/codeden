import { CreateForgeProviderRequest, UpdateForgeProviderRequest } from "@codeden/contracts";
import { Hono } from "hono";
import { z } from "zod";
import type { AppServices } from "../services/container";
import { jsonBody, queryOf } from "./validate";

const ListQuery = z.object({
  check: z.enum(["true", "false"]).optional(),
});

/**
 * `/api/repo-providers`: configure repository providers (built-in GitHub + user-configured
 * Gitea instances), manage their OS keychain tokens, and test connections (§9).
 */
export function repoProviderRoutes(s: AppServices) {
  return new Hono()
    .get("/", queryOf(ListQuery), async (c) => {
      const checkConnections = c.req.valid("query").check === "true";
      const providers = await s.github.forges.list({ checkConnections });
      return c.json({ providers });
    })
    .post("/", jsonBody(CreateForgeProviderRequest), async (c) => {
      const summary = await s.github.forges.create(c.req.valid("json"));
      // Re-detect local projects so any folder pointing at this new provider connects right away.
      void s.redetector.checkAll();
      s.github.syncSoonForProvider(summary.config.id);
      return c.json(summary, 201);
    })
    .patch("/:id", jsonBody(UpdateForgeProviderRequest), async (c) => {
      const patch = c.req.valid("json");
      const summary = await s.github.forges.update(c.req.param("id"), patch);
      if (patch.baseUrl !== undefined) {
        s.projects.syncProviderBaseUrl(summary.config.id, summary.config.baseUrl);
      }
      if (patch.baseUrl !== undefined || patch.sshHost !== undefined) {
        void s.redetector.checkAll();
      }
      s.github.syncSoonForProvider(summary.config.id);
      return c.json(summary);
    })
    .delete("/:id", async (c) => {
      await s.github.forges.remove(c.req.param("id"));
      return c.json({ ok: true as const });
    })
    .post("/:id/test", async (c) =>
      c.json(await s.github.forges.testConnection(c.req.param("id"))),
    );
}
