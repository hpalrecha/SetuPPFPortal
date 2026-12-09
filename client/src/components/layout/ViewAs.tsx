import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Eye, LogOut, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { useAuth } from "@/hooks/use-auth";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/api";
import { AuthService } from "@/lib/auth";
import { getViewAsAdmin, isViewingAs } from "@/lib/view-as";

/**
 * "View as user" — a SUPER_ADMIN sees Pulse VAS exactly as one account sees it
 * and can act for them. Ported from P91Elite's ViewAsBar.
 *
 * Rules (server-enforced, server/routes.ts + authenticate in server/middleware.ts):
 * SUPER_ADMIN only; never into SUPER_ADMIN / ADMIN accounts; start, stop and every
 * write are recorded in audit_logs under the real admin.
 *
 * The banner is not optional: an admin who forgets they are someone else is the
 * main practical risk, so while active it is loud, permanent, and names both people.
 */

interface PickUser {
  id: string;
  name: string | null;
  username: string | null;
  email: string | null;
  phone: string | null;
  role: string;
}

const roleLabel = (r: string) => r.replace(/_/g, " ");

/** Header button + searchable picker. Renders nothing for anyone but a real SUPER_ADMIN. */
export function ViewAsPicker() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);

  const allowed = user?.role === "SUPER_ADMIN" && !isViewingAs();

  const users = useQuery<PickUser[]>({
    queryKey: ["/api/admin/view-as/users"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/view-as/users")).json(),
    enabled: allowed && open,
    staleTime: 5 * 60_000,
  });

  if (!allowed) return null;

  const start = async (u: PickUser) => {
    setSwitching(u.id);
    try {
      await AuthService.startViewAs(u.id);
    } catch (e: any) {
      setSwitching(null);
      toast({ title: "Could not switch", description: e?.message || "Failed", variant: "destructive" });
    }
  };

  // Group by role so the list reads like the org, not one long scroll.
  const groups = new Map<string, PickUser[]>();
  for (const u of users.data ?? []) {
    const g = groups.get(u.role) ?? [];
    g.push(u);
    groups.set(u.role, g);
  }

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="hidden sm:flex items-center gap-1.5"
        onClick={() => setOpen(true)}
        data-testid="button-view-as"
      >
        <Eye className="w-4 h-4" />
        View as
      </Button>
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandInput placeholder="Search name, username, email, phone or role…" />
        <CommandList className="max-h-[60vh]">
          {users.isLoading ? (
            <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading users…
            </div>
          ) : (
            <CommandEmpty>No matching user.</CommandEmpty>
          )}
          {Array.from(groups.entries()).map(([role, list]) => (
            <CommandGroup key={role} heading={`${roleLabel(role)} (${list.length})`}>
              {list.map((u) => (
                <CommandItem
                  key={u.id}
                  value={`${u.name ?? ""} ${u.username ?? ""} ${u.email ?? ""} ${u.phone ?? ""} ${role} ${u.id}`}
                  onSelect={() => start(u)}
                  disabled={!!switching}
                  data-testid={`view-as-user-${u.id}`}
                >
                  <div className="flex flex-1 flex-col min-w-0">
                    <span className="truncate font-medium">{u.name || u.username || u.email}</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {[u.email, u.phone].filter(Boolean).join(" · ")}
                    </span>
                  </div>
                  {switching === u.id && <Loader2 className="w-4 h-4 animate-spin" />}
                </CommandItem>
              ))}
            </CommandGroup>
          ))}
        </CommandList>
      </CommandDialog>
    </>
  );
}

/** Fixed amber bar shown on every page while viewing as someone. */
export function ViewAsBanner() {
  const { user } = useAuth();
  const [exiting, setExiting] = useState(false);
  const active = isViewingAs() && !!user;

  // Keep page content (and its bottom buttons) clear of the bar.
  useEffect(() => {
    if (!active) return;
    const prev = document.body.style.paddingBottom;
    document.body.style.paddingBottom = "3.5rem";
    return () => { document.body.style.paddingBottom = prev; };
  }, [active]);

  if (!active) return null;
  const admin = getViewAsAdmin();

  return (
    <div
      className="fixed inset-x-0 bottom-0 z-[60] flex flex-wrap items-center justify-between gap-2 border-t-2 border-amber-500 bg-amber-100 px-4 py-2 text-sm text-amber-900 shadow-lg safe-x"
      data-testid="view-as-banner"
    >
      <span className="flex items-center gap-2 min-w-0">
        <Eye className="w-4 h-4 shrink-0" />
        <span>
          Viewing as <b>{user!.name || user!.email}</b> ({roleLabel(user!.role)}) — you are{" "}
          <b>{admin?.name || admin?.email || "Super Admin"}</b>. Changes are saved as this user and recorded under your name.
        </span>
      </span>
      <Button
        size="sm"
        variant="outline"
        className="bg-white"
        disabled={exiting}
        onClick={() => { setExiting(true); AuthService.exitViewAs(); }}
        data-testid="button-view-as-exit"
      >
        {exiting ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <LogOut className="w-3.5 h-3.5 mr-1" />}
        Exit
      </Button>
    </div>
  );
}
