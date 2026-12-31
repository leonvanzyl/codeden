import { z } from "zod";
import { defineTool } from "../../define";
import { trackedProject } from "../shared/helpers";
import { inGithubProject } from "./available";

/** `list_pull_requests` (§9): list this project's synced pull requests (GitHub or Gitea). */
export const listPullRequestsTool = defineTool({
  name: "list_pull_requests",
  description:
    "List this project's pull requests (open by default) with their branch, author, checks and review decision. Works on both GitHub and Gitea.",
  roles: ["pm", "agent"],
  scope: "project",
  isAvailable: inGithubProject,
  input: z.object({
    state: z.enum(["open", "closed", "all"]).optional(),
    limit: z.int().min(1).max(100).optional(),
  }),
  handler: async (query, { services, projectId }) => {
    const project = trackedProject(services, projectId);
    const prs = services.github.listPrs(project.id, query.state ?? "open", query.limit ?? 50);
    return { count: prs.length, prs };
  },
});
