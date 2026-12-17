import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Car, Factory, Sparkles, ChevronRight, Search, Trophy } from "lucide-react";

// "Served so far": all-time vehicles finished (job card approved or later), by OEM, then by model.
// Data: GET /api/dashboard/served (role-scoped, ignores the period / brand filters).
type Model = { id: string; name: string; vehicleType: string | null; photoUrl: string | null; served: number; thisMonth: number };
type Oem = { id: string; name: string; photoUrl: string | null; served: number; thisMonth: number; models: Model[] };
type Served = { total: number; thisMonth: number; models: number; oems: Oem[] };

const fmt = (n: number) => n.toLocaleString("en-IN");
const titleCase = (s: string) => s.toLowerCase().replace(/(^|[\s_])\w/g, (c) => c.toUpperCase()).replace(/_/g, " ");

// Counts up from 0 once, so the headline number feels alive without any polling.
function useCountUp(target: number, ms = 1200) {
  const [v, setV] = useState(0);
  useEffect(() => {
    if (!target) return setV(0);
    let raf = 0;
    const start = performance.now();
    const tick = (t: number) => {
      const p = Math.min(1, (t - start) / ms);
      setV(Math.round(target * (1 - Math.pow(1 - p, 3))));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

function OemLogo({ oem, size = "h-14 w-14" }: { oem: Pick<Oem, "name" | "photoUrl">; size?: string }) {
  const [broken, setBroken] = useState(false);
  return (
    <div className={`${size} shrink-0 rounded-xl bg-white ring-1 ring-slate-200 shadow-sm flex items-center justify-center overflow-hidden`}>
      {oem.photoUrl && !broken
        ? <img src={oem.photoUrl} alt={oem.name} className="h-full w-full object-contain p-1.5" loading="lazy" onError={() => setBroken(true)} />
        : <span className="text-lg font-bold text-slate-500">{oem.name.slice(0, 2).toUpperCase()}</span>}
    </div>
  );
}

function ModelCard({ m, rank, max }: { m: Model; rank: number; max: number }) {
  const [broken, setBroken] = useState(false);
  return (
    <div className="group overflow-hidden rounded-xl border bg-card shadow-sm transition hover:-translate-y-0.5 hover:shadow-md" data-testid={`served-model-${m.id}`}>
      <div className="relative h-36 bg-gradient-to-br from-slate-100 to-slate-200">
        {m.photoUrl && !broken
          ? <img src={m.photoUrl} alt={m.name} className="h-full w-full object-cover transition duration-300 group-hover:scale-105" loading="lazy" onError={() => setBroken(true)} />
          : <div className="flex h-full items-center justify-center"><Car className="h-14 w-14 text-slate-400" /></div>}
        <div className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/60 to-transparent" />
        {rank <= 3 && (
          <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded-full bg-amber-400/95 px-2 py-0.5 text-xs font-semibold text-amber-950 shadow">
            <Trophy className="h-3 w-3" />#{rank}
          </span>
        )}
        <div className="absolute bottom-2 right-3 text-right text-white drop-shadow">
          <div className="text-2xl font-bold leading-none">{fmt(m.served)}</div>
          <div className="text-[10px] uppercase tracking-wider opacity-90">served</div>
        </div>
      </div>
      <div className="p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="truncate font-semibold">{m.name}</div>
          {m.vehicleType && <Badge variant="secondary" className="shrink-0 text-[10px]">{titleCase(m.vehicleType)}</Badge>}
        </div>
        <div className="mt-2 h-1.5 rounded-full bg-slate-100">
          <div className="h-1.5 rounded-full bg-gradient-to-r from-sky-500 to-indigo-500" style={{ width: `${Math.max(4, (m.served / max) * 100)}%` }} />
        </div>
        <div className="mt-1.5 text-xs text-muted-foreground">
          {m.thisMonth > 0 ? <span className="font-medium text-emerald-600">+{m.thisMonth} this month</span> : "No new this month"}
        </div>
      </div>
    </div>
  );
}

function OemDialog({ oem, onClose }: { oem: Oem | null; onClose: () => void }) {
  const [q, setQ] = useState("");
  useEffect(() => setQ(""), [oem?.id]);
  const models = useMemo(
    () => (oem?.models ?? []).filter((m) => m.name.toLowerCase().includes(q.trim().toLowerCase())),
    [oem, q],
  );
  if (!oem) return null;
  const max = oem.models[0]?.served || 1;
  return (
    <Dialog open={!!oem} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-5xl max-h-[88vh] overflow-y-auto p-0">
        <div className="sticky top-0 z-10 bg-gradient-to-r from-slate-900 via-slate-800 to-indigo-900 p-5 text-white">
          <DialogHeader className="space-y-0">
            <div className="flex items-center gap-4">
              <OemLogo oem={oem} size="h-16 w-16" />
              <div className="min-w-0 flex-1">
                <DialogTitle className="truncate text-xl text-white">{oem.name}</DialogTitle>
                <DialogDescription className="text-slate-300">
                  {fmt(oem.served)} vehicles served across {oem.models.length} model{oem.models.length === 1 ? "" : "s"}
                  {oem.thisMonth > 0 && <span className="text-emerald-300"> · +{oem.thisMonth} this month</span>}
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>
          {oem.models.length > 6 && (
            <div className="relative mt-4">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search model" className="border-white/20 bg-white/10 pl-9 text-white placeholder:text-slate-400" />
            </div>
          )}
        </div>
        <div className="grid grid-cols-1 gap-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
          {models.map((m) => (
            <ModelCard key={m.id} m={m} rank={oem.models.indexOf(m) + 1} max={max} />
          ))}
          {models.length === 0 && <div className="col-span-full py-10 text-center text-muted-foreground">No model matches “{q}”.</div>}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ServedSoFar() {
  const { data, isLoading } = useQuery<Served>({ queryKey: ["/api/dashboard/served"], staleTime: 5 * 60_000 });
  const [open, setOpen] = useState<Oem | null>(null);
  const total = useCountUp(data?.total ?? 0);
  const oems = data?.oems ?? [];
  const max = oems[0]?.served || 1;

  if (!isLoading && !data?.total) return null;

  return (
    <Card className="overflow-hidden border-0 shadow-md" data-testid="served-so-far">
      <div className="relative bg-gradient-to-br from-slate-900 via-slate-800 to-indigo-900 px-5 py-6 text-white sm:px-7">
        <div className="pointer-events-none absolute -right-10 -top-16 h-56 w-56 rounded-full bg-indigo-500/20 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-20 left-1/3 h-48 w-48 rounded-full bg-sky-400/10 blur-3xl" />
        <div className="relative flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-[0.2em] text-sky-300">
              <Sparkles className="h-4 w-4" /> Served So Far
            </div>
            <div className="mt-2 text-5xl font-extrabold tracking-tight sm:text-6xl" data-testid="served-total">
              {isLoading ? "…" : fmt(total)}
            </div>
            <div className="mt-1 text-sm text-slate-300">vehicles protected, all time</div>
          </div>
          {!isLoading && data && (
            <div className="flex gap-6 text-sm">
              <div>
                <div className="text-2xl font-bold text-emerald-300">+{fmt(data.thisMonth)}</div>
                <div className="text-slate-400">this month</div>
              </div>
              <div>
                <div className="text-2xl font-bold">{oems.length}</div>
                <div className="text-slate-400">OEMs</div>
              </div>
              <div>
                <div className="text-2xl font-bold">{data.models}</div>
                <div className="text-slate-400">models</div>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="bg-gradient-to-b from-slate-50 to-white p-4 sm:p-5">
        <div className="mb-3 flex items-center gap-2 text-sm font-medium text-muted-foreground">
          <Factory className="h-4 w-4" /> By OEM · tap one to see every model
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {isLoading && [...Array(4)].map((_, i) => <div key={i} className="h-24 animate-pulse rounded-xl bg-slate-100" />)}
          {oems.map((o) => (
            <button
              key={o.id}
              type="button"
              onClick={() => setOpen(o)}
              className="group flex items-center gap-3 rounded-xl border bg-white p-3 text-left shadow-sm transition hover:-translate-y-0.5 hover:border-indigo-300 hover:shadow-md"
              data-testid={`served-oem-${o.id}`}
            >
              <OemLogo oem={o} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{o.name}</div>
                <div className="flex items-baseline gap-1.5">
                  <span className="text-2xl font-bold">{fmt(o.served)}</span>
                  <span className="text-xs text-muted-foreground">served</span>
                  {o.thisMonth > 0 && <span className="ml-auto text-xs font-medium text-emerald-600">+{o.thisMonth}</span>}
                </div>
                <div className="mt-1 h-1 rounded-full bg-slate-100">
                  <div className="h-1 rounded-full bg-gradient-to-r from-sky-500 to-indigo-500" style={{ width: `${Math.max(3, (o.served / max) * 100)}%` }} />
                </div>
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-slate-300 transition group-hover:translate-x-0.5 group-hover:text-indigo-500" />
            </button>
          ))}
        </div>
      </div>

      <OemDialog oem={open} onClose={() => setOpen(null)} />
    </Card>
  );
}
