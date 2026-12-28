import { isFactoryMode, type Project, type Session } from "@codeden/contracts";

/**
 * Where a project opens: its factory in a factory mode, else its project manager. For links shown
 * beside the project's own pages: `/projects/:id` redirects there too, but going through it from
 * the page itself would leave that page in the history twice.
 */
export const projectHome = (project: Pick<Project, "id" | "autonomyMode">) => ({
  to: isFactoryMode(project.autonomyMode)
    ? ("/projects/$projectId" as const)
    : ("/projects/$projectId/pm" as const),
  params: { projectId: project.id },
});

/** Whether the page at `pathname` belongs to the project: one of its pages or sessions. */
export function showsProject(pathname: string, projectId: string, sessions: Session[]): boolean {
  if (pathname === `/projects/${projectId}` || pathname.startsWith(`/projects/${projectId}/`)) {
    return true;
  }
  return sessions.some((s) => pathname === `/sessions/${s.id}`);
}
