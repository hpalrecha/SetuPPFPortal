import { Switch, Route, useLocation, Redirect } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider, useAuth } from "./hooks/use-auth";
import { ViewAsBanner } from "./components/layout/ViewAs";
import { OemProvider } from "./hooks/use-oem-context";
import { ProfileCompletionModal } from "./components/modals/ProfileCompletionModal";
import { trackPageView, setUserProperties } from "./lib/ga4";
import { useEffect } from "react";
import LoginPage from "./pages/login";
import SSOPage from "./pages/sso";
import DashboardPage from "./pages/dashboard";
import WorkOrdersPage from "./pages/work-orders";
import JobCardsNew from "./pages/JobCardsNew";
import CustomersPage from "./pages/customers";
import PartnersPage from "./pages/partners";
import AllocationsPage from "./pages/allocations";
import PricingPage from "./pages/pricing";
import CommissionsPage from "./pages/commissions";
import AuditPage from "./pages/audit";
import NotificationsPage from "./pages/notifications";
import TimelinePage from "./pages/timeline";
import SettingsPage from "./pages/settings";
import OEMsPage from "./pages/oems";
import DealershipsPage from "./pages/dealerships";
import ShowroomsPage from "./pages/showrooms";
import SalesPersonsPage from "./pages/sales-persons";
import VehiclesPage from "./pages/vehicles";
import ServicesPage from "./pages/services";
import ServiceCategoriesPage from "./pages/ServiceCategories";
import BrandsPage from "./pages/Brands";
import RawMaterialsPage from "./pages/RawMaterials";
import PayoutSettlementPage from "./pages/payout-settlement";
import PartnerStaffPage from "./pages/partner-staff";
import PulsePendingUsersPage from "./pages/pulse-pending-users";
import InviteInstallerPage from "./pages/invite-installer";
import PayoutsPage from "./pages/payouts";
import KnowledgeHub from "./pages/KnowledgeHub";
import MainLayout from "./components/layout/main-layout";
import NotFound from "@/pages/not-found";
import ForgotPasswordPage from "@/pages/forgot-password";
import ResetPasswordPage from "@/pages/reset-password";
import { OemSelector } from "@/components/OemSelector";
import { useOemContext } from "./hooks/use-oem-context";

// Google Analytics Page Tracker
function PageTracker() {
  const [location] = useLocation();
  const { user } = useAuth();

  useEffect(() => {
    // Track page view on route change
    trackPageView(location);

    // Set user properties for analytics
    if (user) {
      setUserProperties({
        user_role: user.role,
        user_id: user.id,
        organization_type: user.oemId ? 'oem' : user.dealershipId ? 'dealership' : user.showroomId ? 'showroom' : user.partnerId ? 'partner' : 'unknown',
      });
    }
  }, [location, user]);

  return null;
}

function ProtectedRoute({
  component: Component,
}: {
  component: React.ComponentType;
}) {
  const { needsOemSelection } = useOemContext();
  const { user, refetch } = useAuth();

  if (needsOemSelection) {
    return <OemSelector />;
  }

  // Profile completion is ONLY required for dealership and showroom users
  const requiresProfileCompletion = ['DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER', 'SALES_PERSON'];
  const needsProfile = user && requiresProfileCompletion.includes(user.role);

  // Check if profile needs completion (only for dealership/showroom users)
  if (user && !user.profileCompleted && needsProfile) {
    return (
      <>
        <ProfileCompletionModal
          open={true}
          onComplete={async () => {
            await refetch();
          }}
          user={user}
        />
        <MainLayout>
          <div className="flex items-center justify-center h-full">
            <p className="text-muted-foreground">Please complete your profile to continue...</p>
          </div>
        </MainLayout>
      </>
    );
  }

  return (
    <MainLayout>
      <Component />
    </MainLayout>
  );
}

function Router() {
  return (
    <Switch>
      <Route path="/login" component={LoginPage} />
      <Route path="/sso" component={SSOPage} />
      <Route path="/forgot-password" component={ForgotPasswordPage} />
      <Route path="/reset-password" component={ResetPasswordPage} />
      <Route
        path="/"
        component={() => <ProtectedRoute component={DashboardPage} />}
      />
      <Route
        path="/dashboard"
        component={() => <ProtectedRoute component={DashboardPage} />}
      />
      <Route
        path="/work-orders"
        component={() => <ProtectedRoute component={WorkOrdersPage} />}
      />
      <Route
        path="/work-orders/:id"
        component={() => <ProtectedRoute component={WorkOrdersPage} />}
      />
      <Route
        path="/work-orders/:id/edit"
        component={() => <ProtectedRoute component={WorkOrdersPage} />}
      />
      <Route
        path="/job-cards"
        component={() => <ProtectedRoute component={JobCardsNew} />}
      />
      <Route
        path="/job-cards/:id"
        component={() => <ProtectedRoute component={JobCardsNew} />}
      />
      <Route
        path="/customers"
        component={() => <ProtectedRoute component={CustomersPage} />}
      />
      <Route
        path="/partners"
        component={() => <ProtectedRoute component={PartnersPage} />}
      />
      <Route
        path="/partner-staff"
        component={() => <ProtectedRoute component={PartnerStaffPage} />}
      />
      <Route
        path="/pulse-pending-users"
        component={() => <ProtectedRoute component={PulsePendingUsersPage} />}
      />
      <Route
        path="/invite-installer"
        component={() => <ProtectedRoute component={InviteInstallerPage} />}
      />
      <Route
        path="/payouts"
        component={() => <ProtectedRoute component={PayoutsPage} />}
      />
      <Route
        path="/allocations"
        component={() => <ProtectedRoute component={AllocationsPage} />}
      />
      <Route
        path="/pricing"
        component={() => <ProtectedRoute component={PricingPage} />}
      />
      <Route
        path="/commissions"
        component={() => <ProtectedRoute component={CommissionsPage} />}
      />
      <Route
        path="/payout-settlement"
        component={() => <ProtectedRoute component={PayoutSettlementPage} />}
      />
      <Route
        path="/oems"
        component={() => <ProtectedRoute component={OEMsPage} />}
      />
      <Route
        path="/dealerships"
        component={() => <ProtectedRoute component={DealershipsPage} />}
      />
      <Route
        path="/showrooms"
        component={() => <ProtectedRoute component={ShowroomsPage} />}
      />
      <Route
        path="/sales-persons"
        component={() => <ProtectedRoute component={SalesPersonsPage} />}
      />
      <Route
        path="/vehicles"
        component={() => <ProtectedRoute component={VehiclesPage} />}
      />
      <Route
        path="/services"
        component={() => <ProtectedRoute component={ServicesPage} />}
      />
      <Route
        path="/service-categories"
        component={() => <ProtectedRoute component={ServiceCategoriesPage} />}
      />
      <Route
        path="/brands"
        component={() => <ProtectedRoute component={BrandsPage} />}
      />
      <Route
        path="/raw-materials"
        component={() => <ProtectedRoute component={RawMaterialsPage} />}
      />
      {/* Reports page was removed (redundant with Dashboard); redirect old links */}
      <Route path="/reports">
        <Redirect to="/dashboard" />
      </Route>
      <Route
        path="/audit"
        component={() => <ProtectedRoute component={AuditPage} />}
      />
      <Route
        path="/notifications"
        component={() => <ProtectedRoute component={NotificationsPage} />}
      />
      <Route
        path="/timeline"
        component={() => <ProtectedRoute component={TimelinePage} />}
      />
      <Route
        path="/settings"
        component={() => <ProtectedRoute component={SettingsPage} />}
      />
      <Route
        path="/knowledge-hub"
        component={() => <ProtectedRoute component={KnowledgeHub} />}
      />
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AuthProvider>
          <OemProvider>
            <PageTracker />
            <Toaster />
            <Router />
            <ViewAsBanner />
          </OemProvider>
        </AuthProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
