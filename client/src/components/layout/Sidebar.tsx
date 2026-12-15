import { useState } from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useLocation } from "wouter";
import { useAuth } from "@/hooks/use-auth";
import { realRole } from "@/lib/auth";
import { 
  LayoutDashboard, 
  ClipboardList, 
  CheckSquare, 
  Handshake, 
  Network,
  DollarSign, 
  Percent, 
  CreditCard,
  Shield,
  BarChart3, 
  History, 
  Settings,
  ChevronLeft,
  ChevronUp,
  ChevronDown,
  ChevronRight,
  Building2,
  Store,
  MapPin,
  Users,
  UserPlus,
  Car,
  Tag,
  BookOpen,
  Package,
  Contact,
  Bell,
  Route
} from "lucide-react";

interface SidebarProps {
  collapsed: boolean;
  onToggle: () => void;
  className?: string;
  isMobile?: boolean;
}

// Navigation, grouped. Every item keeps its own role list; a group whose items are all hidden for
// the signed-in role is hidden too. Headings collapse behind a chevron (state remembered per
// browser); the group holding the open page is always open.
type NavItem = { name: string; href: string; icon: any; roles: string[] };
type NavGroup = { title: string | null; items: NavItem[] };

const ALL = ["SUPER_ADMIN", "ADMIN", "MANAGER", "OEM_ADMIN", "DEALERSHIP_ADMIN", "SHOWROOM_MANAGER", "SALES_PERSON", "PARTNER_ADMIN", "PARTNER_STAFF", "DETAILING_PARTNER"];
const STAFF = ["SUPER_ADMIN", "ADMIN", "MANAGER"];
// Company sales roles: operations only (no organization, finance, catalog or system pages).
const SALES_MGMT = ["NSM", "ASM"];

const NAV_GROUPS: NavGroup[] = [
  { title: null, items: [
    { name: "Dashboard", href: "/dashboard", icon: LayoutDashboard, roles: [...ALL, ...SALES_MGMT, "ACCOUNTS"] },
  ] },
  { title: "Operations", items: [
    { name: "Work Orders", href: "/work-orders", icon: ClipboardList, roles: ["SUPER_ADMIN", "ADMIN", "MANAGER", "OEM_ADMIN", "DEALERSHIP_ADMIN", "SHOWROOM_MANAGER", "SALES_PERSON", "PARTNER_ADMIN", ...SALES_MGMT] },
    { name: "Job Cards", href: "/job-cards", icon: CheckSquare, roles: [...ALL, ...SALES_MGMT, "ACCOUNTS"] },
    { name: "Customers", href: "/customers", icon: Contact, roles: [...STAFF, "NSM"] },
    { name: "Allocations", href: "/allocations", icon: Network, roles: STAFF },
    { name: "Timeline", href: "/timeline", icon: Route, roles: ["SUPER_ADMIN", "ADMIN"] },
  ] },
  { title: "Partners & Team", items: [
    { name: "Partners", href: "/partners", icon: Handshake, roles: STAFF },
    { name: "Staff Management", href: "/partner-staff", icon: Users, roles: ["PARTNER_ADMIN"] },
    { name: "Invite Installer", href: "/invite-installer", icon: UserPlus, roles: ["PARTNER_STAFF", "DETAILING_PARTNER"] },
    { name: "Sales Persons", href: "/sales-persons", icon: Users, roles: STAFF },
    { name: "Users", href: "/pulse-pending-users", icon: Users, roles: ["SUPER_ADMIN", "ADMIN"] },
  ] },
  { title: "Finance", items: [
    { name: "Payouts & Earnings", href: "/payouts", icon: DollarSign, roles: ["PARTNER_ADMIN"] },
    { name: "Payout Settlement", href: "/payout-settlement", icon: CreditCard, roles: ["SUPER_ADMIN", "ADMIN", "OEM_ADMIN", "DEALERSHIP_ADMIN", "SHOWROOM_MANAGER", "ACCOUNTS"] },
    { name: "Pricing Rules", href: "/pricing", icon: DollarSign, roles: STAFF },
    { name: "Commissions", href: "/commissions", icon: Percent, roles: ["SUPER_ADMIN", "ADMIN"] },
  ] },
  { title: "Organization", items: [
    { name: "OEMs", href: "/oems", icon: Building2, roles: STAFF },
    { name: "Dealerships", href: "/dealerships", icon: Store, roles: STAFF },
    { name: "Showrooms", href: "/showrooms", icon: MapPin, roles: STAFF },
  ] },
  { title: "Catalog", items: [
    { name: "Services", href: "/services", icon: Shield, roles: ["SUPER_ADMIN", "ADMIN", "MANAGER", "DEALERSHIP_ADMIN", "SHOWROOM_MANAGER", "SALES_PERSON"] },
    { name: "Service Categories", href: "/service-categories", icon: Tag, roles: STAFF },
    { name: "Brands", href: "/brands", icon: Tag, roles: STAFF },
    { name: "Vehicles", href: "/vehicles", icon: Car, roles: ["SUPER_ADMIN", "ADMIN"] },
    { name: "Raw Materials", href: "/raw-materials", icon: Package, roles: STAFF },
  ] },
  { title: "Resources", items: [
    { name: "Knowledge Hub", href: "/knowledge-hub", icon: BookOpen, roles: [...ALL, ...SALES_MGMT] },
  ] },
  { title: "System", items: [
    { name: "Notifications", href: "/notifications", icon: Bell, roles: ["SUPER_ADMIN", "ADMIN"] },
    { name: "Audit Logs", href: "/audit", icon: History, roles: ["SUPER_ADMIN", "ADMIN", "OEM_ADMIN"] },
    { name: "Settings", href: "/settings", icon: Settings, roles: ALL },
  ] },
];

const GROUPS_KEY = "sidebar_groups_closed";
const readClosed = (): Record<string, boolean> => {
  try { return JSON.parse(localStorage.getItem(GROUPS_KEY) || "{}") || {}; } catch { return {}; }
};

export function Sidebar({ collapsed, onToggle, className, isMobile = false }: SidebarProps) {
  const [location, navigate] = useLocation();
  const { user } = useAuth();
  // Real role (NSM / ASM / ACCOUNTS have their own menus); the installer twin uses the detailer menu.
  const real = realRole(user);
  const role = real === "INSTALLER_PARTNER" ? "DETAILING_PARTNER" : real;
  const [closed, setClosed] = useState<Record<string, boolean>>(readClosed);

  const groups = role
    ? NAV_GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => i.roles.includes(role)) })).filter((g) => g.items.length > 0)
    : [];
  const isActive = (href: string) => location === href || (href === "/dashboard" && location === "/");
  const isOpen = (g: NavGroup) => !g.title || g.items.some((i) => isActive(i.href)) || !closed[g.title];
  const toggleGroup = (title: string) => {
    setClosed((c) => {
      const next = { ...c, [title]: !c[title] };
      try { localStorage.setItem(GROUPS_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
      return next;
    });
  };

  return (
    <div className={cn(
      "flex flex-col bg-card border-r border-border transition-all duration-300",
      // Different width behavior for mobile vs desktop
      isMobile 
        ? (collapsed ? "-translate-x-full w-72" : "translate-x-0 w-72") 
        : (collapsed ? "w-16" : "w-72"),
      className
    )}>
      {/* Toggle Button */}
      <div className="flex justify-end p-2">
        <Button
          variant="ghost"
          size="sm"
          onClick={onToggle}
          className="h-8 w-8 p-0"
          data-testid="button-toggle-sidebar"
        >
          {collapsed ? (
            <ChevronRight className="h-4 w-4" />
          ) : (
            <ChevronLeft className="h-4 w-4" />
          )}
        </Button>
      </div>

      {/* Navigation (scrolls independently of page content) */}
      <nav className="flex-1 p-2 overflow-y-auto momentum-scroll safe-bottom">
        {groups.map((g, gi) => (
          <div key={g.title || "top"} className={cn(gi > 0 && "mt-2")}>
            {g.title && !collapsed && (
              <button
                type="button"
                onClick={() => toggleGroup(g.title!)}
                aria-expanded={isOpen(g)}
                data-testid={`nav-group-${g.title.toLowerCase().replace(/[^a-z]+/g, "-")}`}
                className="flex w-full items-center justify-between px-2 py-1.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider hover:text-foreground"
              >
                <span>{g.title}</span>
                {isOpen(g) ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              </button>
            )}
            {/* Icon-only rail: a thin divider between groups instead of headings. */}
            {g.title && collapsed && <div className="mx-2 my-1 border-t border-border" />}
            {(collapsed || isOpen(g)) && (
              <div className="space-y-1">
                {g.items.map((item) => {
                  const active = isActive(item.href);
                  return (
                    <Button
                      key={item.href}
                      variant={active ? "default" : "ghost"}
                      className={cn("w-full justify-start", collapsed && "px-2", active && "bg-primary text-primary-foreground")}
                      onClick={() => navigate(item.href)}
                      data-testid={`nav-${item.href.replace("/", "")}`}
                      title={collapsed ? item.name : undefined}
                    >
                      <item.icon className={cn("h-4 w-4", !collapsed && "mr-3")} />
                      {!collapsed && <span className="truncate">{item.name}</span>}
                    </Button>
                  );
                })}
              </div>
            )}
          </div>
        ))}
      </nav>
    </div>
  );
}
