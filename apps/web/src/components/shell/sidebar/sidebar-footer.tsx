import { Blocks, ChartColumnBig, Settings } from "lucide-react";
import { StatusDot } from "@/components/common/status-dot";
import { isMockMode } from "@/lib/api";
import { useCliUpdates } from "@/lib/cli-updates";
import { runnerStatusText } from "@/lib/runner-status";
import { cn } from "@/lib/utils";
import { useConnectionStore } from "@/stores/connection";
import { NavRow } from "./nav-row";

/** Problems with the connection to the server or the runner; nothing while all is well. */
export function ConnectionStatus({ compact = false }: { compact?: boolean }) {
  const runner = useConnectionStore((s) => s.runner);
  const socket = useConnectionStore((s) => s.socket);
  const status = runnerStatusText(socket, runner);
  if (!status) return null;
  return (
    <div
      role="status"
      title={status.detail}
      className="flex min-h-8 min-w-0 items-center gap-2.5 px-2.5 text-xs text-muted-foreground"
    >
      <span className="flex size-4 shrink-0 items-center justify-center">
        <StatusDot tone={status.tone} />
      </span>
      <span className={compact ? "sr-only" : "truncate"}>{status.label}</span>
    </div>
  );
}

/**
 * The places that aren't about one project: what agents can do, what they cost, and settings.
 * `compact` puts them side by side, each icon above its label, to leave the height to the projects.
 */
export function SidebarFooter({ compact = false }: { compact?: boolean }) {
  const { count } = useCliUpdates();
  const row = compact ? "flex-1 flex-col justify-center gap-0.5 px-1 text-2xs" : undefined;
  const label = compact ? "max-w-full truncate" : "flex-1 truncate";
  return (
    <div className="flex shrink-0 flex-col gap-px border-t border-sidebar-border px-3 py-2">
      <ConnectionStatus />
      <div className={cn("flex gap-px", !compact && "flex-col")}>
        <NavRow href="/agents" link={{ to: "/agents" }} className={row}>
          <Blocks className="size-4 text-muted-foreground" />
          <span className={label}>Skills and tools</span>
        </NavRow>
        <NavRow href="/reports" link={{ to: "/reports" }} className={row}>
          <ChartColumnBig className="size-4 text-muted-foreground" />
          <span className={label}>Usage</span>
        </NavRow>
        <NavRow
          href="/settings"
          link={{
            to: "/settings/$section",
            params: { section: count > 0 ? "providers" : "general" },
          }}
          exact={false}
          className={row}
        >
          <Settings className="size-4 text-muted-foreground" />
          <span className={label}>Settings</span>
          {count > 0 && (
            <span
              className={cn(
                "shrink-0 text-xs text-status-waiting",
                compact && "absolute top-1 left-1/2 ml-3 font-semibold tabular-nums",
              )}
            >
              {count}
              <span className={compact ? "sr-only" : undefined}>
                {" "}
                update{count === 1 ? "" : "s"}
              </span>
            </span>
          )}
          {isMockMode && !compact && (
            <span className="shrink-0 text-xs text-muted-foreground">Mock</span>
          )}
        </NavRow>
      </div>
    </div>
  );
}
