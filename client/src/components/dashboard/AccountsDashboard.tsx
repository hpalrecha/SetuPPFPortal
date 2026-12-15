import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

// Accounts team dashboard: only job cards from APPROVED onwards (the server returns nothing
// earlier for this role). Counts and billing value per billing stage.
const STAGES: { status: string; label: string }[] = [
  { status: "APPROVED", label: "Approved" },
  { status: "PENDING_SALES_INVOICE", label: "Waiting for sales invoice" },
  { status: "INVOICE_RAISED", label: "Invoice raised" },
  { status: "WARRANTY_REGISTRATION", label: "Warranty registration" },
  { status: "PAYMENT_PENDING", label: "Payment pending" },
  { status: "CLOSED", label: "Closed" },
];

const inr = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;

export default function AccountsDashboard() {
  const [, setLocation] = useLocation();
  const { data: cards = [], isLoading } = useQuery<any[]>({ queryKey: ["/api/job-cards"] });

  const byStage = STAGES.map((s) => {
    const rows = cards.filter((c) => c.status === s.status);
    const value = rows.reduce((sum, c) => sum + (Number(c.billingPrice) || 0), 0);
    return { ...s, count: rows.length, value };
  });
  const open = byStage.filter((s) => s.status !== "CLOSED");

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Billing overview</h1>
          <p className="text-sm text-muted-foreground">Approved job cards and where each one is in billing.</p>
        </div>
        <Button variant="outline" onClick={() => setLocation("/job-cards")}>Open job cards</Button>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {byStage.map((s) => (
          <Card key={s.status} data-testid={`accounts-stage-${s.status.toLowerCase()}`}>
            <CardHeader className="pb-2"><CardTitle className="text-sm font-medium text-muted-foreground">{s.label}</CardTitle></CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{isLoading ? "…" : s.count}</div>
              <p className="text-xs text-muted-foreground">{isLoading ? "" : `${inr(s.value)} billing value`}</p>
            </CardContent>
          </Card>
        ))}
      </div>
      <p className="text-sm text-muted-foreground">
        Open for billing: {open.reduce((n, s) => n + s.count, 0)} job cards, {inr(open.reduce((n, s) => n + s.value, 0))}.
      </p>
    </div>
  );
}
