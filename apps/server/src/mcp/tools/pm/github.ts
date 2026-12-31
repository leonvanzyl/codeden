import { z } from "zod";
import { markAgentCreatedIssueBody } from "../../../services/github/issues";
import { defineTool } from "../../define";
import { inTrackedProject } from "../github/available";
import { trackedProject } from "../shared/helpers";

/** `list_issues` (§8.3, §9). */
export const listIssues = defineTool({
  name: "list_issues",
  description:
    "List this project's issues (open by default), optionally filtered by label. Works on GitHub, Gitea, and local factories.",
  roles: ["pm", "agent"],
  scope: "project",
  isAvailable: inTrackedProject,
  input: z.object({
    state: z.enum(["open", "closed", "all"]).optional(),
    labels: z.array(z.string()).optional(),
    limit: z.int().min(1).max(100).optional(),
  }),
  handler: async (query, { services, projectId }) => {
    const issues = await services.orchestration.github.listIssues(
      trackedProject(services, projectId),
      query,
    );
    return { count: issues.length, issues };
  },
});

/** `get_issue` (§8.3, §9). */
export const getIssue = defineTool({
  name: "get_issue",
  description:
    "Read one issue of this project with its body and recent comments. Works on GitHub, Gitea, and local factories.",
  roles: ["pm", "agent"],
  scope: "project",
  isAvailable: inTrackedProject,
  input: z.object({ number: z.int().positive() }),
  handler: async ({ number }, { services, projectId }) =>
    services.orchestration.github.getIssue(trackedProject(services, projectId), number),
});

/** `triage_issue` (§8.3, §10 issue triage): labels, comment, accept or decline. */
export const triageIssue = defineTool({
  name: "triage_issue",
  description:
    "Record a triage decision on an issue: ready, needs_info, unsafe, out_of_scope or duplicate, with labels to add or remove and an optional comment (close: true for out of scope or duplicates). Follow the project's policy. When you can't decide, choose needs_info (ask the author the specific questions in the comment) or unsafe (it needs a human decision); don't wait on the user.",
  roles: ["pm"],
  scope: "project",
  isAvailable: inTrackedProject,
  input: z.object({
    number: z.int().positive(),
    decision: z.enum(["ready", "needs_info", "unsafe", "out_of_scope", "duplicate"]),
    labels: z.array(z.string()).optional(),
    removeLabels: z.array(z.string()).optional(),
    comment: z.string().min(1).max(10_000).optional(),
    close: z.boolean().optional(),
  }),
  handler: async ({ number, ...triage }, { services, projectId }) =>
    services.orchestration.github.triageIssue(trackedProject(services, projectId), number, triage),
});

/** `create_issue` (§8.3, §9). */
export const createIssue = defineTool({
  name: "create_issue",
  description:
    "Create an issue in this project (on GitHub, Gitea, or locally in CodeDen; include a work key and acceptance criteria in the body when planning work).",
  roles: ["pm", "agent"],
  scope: "project",
  isAvailable: inTrackedProject,
  input: z.object({
    title: z.string().trim().min(1).max(256),
    body: z.string().max(60_000),
    labels: z.array(z.string()).optional(),
    requested: z
      .boolean()
      .default(false)
      .describe(
        "Set to true when this issue is what the user asked for in the message you are working on, so CodeDen can show it as their request. Leave it out for anything you noticed or decided yourself.",
      ),
  }),
  handler: async ({ requested, ...issue }, { services, projectId, caller, sessionId, role }) => {
    const { github, requests } = services.orchestration;
    // Read before the forge is asked: the turn may end, or get another message, meanwhile.
    const askedFor = requested ? requests.behind({ caller, sessionId }) : null;
    const payload =
      role === "agent" ? { ...issue, body: markAgentCreatedIssueBody(issue.body) } : issue;
    const created = await github.createIssue(trackedProject(services, projectId), payload);
    if (askedFor) requests.record(projectId, created.number, askedFor);
    return created;
  },
});
