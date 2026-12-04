// The main navigation as this panel shows it: every item, except Approvals
// while nothing can ask for one (nav-items.ts showApprovals), the Assistant
// page while it is off or not for the viewer (showAssistant) and Incidents
// while they are off or hidden from the viewer (showIncidents). The command
// palette lists all of it; the sidebar (useSidebarNav) also leaves out the
// items the person turned off under Settings > Preferences. Both read the
// same cached queries.

import { ai, approvals, auth, incidents, system } from "@seylo/ops";
import { useOp } from "@seylo/ops/react";
import { useRouterState } from "@tanstack/react-router";
import { useLiveUp } from "../../lib/live";
import { hiddenSidebarItems } from "../../lib/use-sidebar-items";
import { inSidebar, type MainNavItem, mainNav, showApprovals, showAssistant, showIncidents } from "./nav-items";

export function useMainNav(): { items: MainNavItem[]; pendingCount: number; ongoingIncidents: number } {
  const features = useOp(system.features, {});
  const me = useOp(ai.me, {}, { retry: false, staleTime: 60_000 });
  // The panel filters approvals per person, so this is what waits for the viewer.
  // The panel topic refreshes it the moment a request arrives or is decided; poll only while the socket is down.
  const liveUp = useLiveUp();
  const pending = useOp(approvals.list, { status: "pending", limit: 1 }, { retry: false, refetchInterval: liveUp ? false : 30_000 });
  // The panel topic invalidates it whenever an incident opens, changes or ends.
  const incidentStatus = useOp(incidents.status, {}, { retry: false, refetchInterval: liveUp ? false : 30_000 });
  const pendingCount = pending.data?.pendingCount ?? 0;
  const path = useRouterState({ select: (state) => state.location.pathname });
  const approvalsShown = showApprovals({
    mcpEnabled: features.data?.mcp.enabled,
    aiEnabled: features.data?.ai.enabled,
    pendingCount,
    onApprovals: path.startsWith("/approvals"),
  });
  const assistantShown = showAssistant(me.data);
  const incidentsShown = showIncidents(incidentStatus.data, path === "/incidents" || path.startsWith("/incidents/"));
  const items = mainNav.filter(
    (item) =>
      (item.id !== "approvals" || approvalsShown) &&
      (item.id !== "assistant" || assistantShown) &&
      (item.id !== "incidents" || incidentsShown),
  );
  return { items, pendingCount, ongoingIncidents: incidentsShown ? (incidentStatus.data?.ongoing ?? 0) : 0 };
}

/**
 * What the sidebar lists (nav-items.ts inSidebar): `all` is useMainNav's
 * list, for placeholders of the same count, and `items` is undefined until
 * the person's preferences answer, so an item they turned off never shows
 * for a moment. A failed read hides nothing.
 */
export function useSidebarNav(): {
  items: MainNavItem[] | undefined;
  all: MainNavItem[];
  pendingCount: number;
  ongoingIncidents: number;
} {
  const { items: all, pendingCount, ongoingIncidents } = useMainNav();
  const preferences = useOp(auth.preferences, {});
  const hidden = hiddenSidebarItems(preferences.data?.preferences);
  return { items: preferences.isPending ? undefined : inSidebar(all, hidden, pendingCount), all, pendingCount, ongoingIncidents };
}
