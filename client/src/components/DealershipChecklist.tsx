import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";

// Pick the dealerships an Area Sales Manager covers. Uses <Label>, not <FormLabel>, so it can sit
// outside a <FormField>.
// `viaState`: dealerships already covered by the ASM's states. Shown ticked and locked (untick the
// state to drop them), listed first.
export function DealershipChecklist({ value, onChange, viaState }: { value: string[]; onChange: (ids: string[]) => void; viaState?: Set<string> }) {
  const [q, setQ] = useState("");
  const [showAll, setShowAll] = useState(false);
  const { data } = useQuery<{ dealerships: any[] }>({ queryKey: ["/api/dealerships?limit=1000"] });
  const all = data?.dealerships || [];
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    // States picked: list only their dealerships (plus extra ticked ones) unless "Show all".
    const base = viaState?.size && !showAll ? all.filter((d) => viaState.has(d.id) || value.includes(d.id)) : all;
    const list = t ? base.filter((d) => [d.name, d.city, d.state].some((x) => (x || "").toLowerCase().includes(t))) : base;
    const rank = (d: any) => (viaState?.has(d.id) ? 0 : value.includes(d.id) ? 1 : 2);
    return [...list].sort((a, b) => rank(a) - rank(b));
  }, [all, q, viaState, value, showAll]);
  const byState = viaState?.size ?? 0;
  const extra = value.filter((id) => !viaState?.has(id)).length;
  const toggle = (id: string, on: boolean) => onChange(on ? Array.from(new Set([...value, id])) : value.filter((v) => v !== id));

  return (
    <div className="space-y-2">
      <Label className="text-base">Dealerships this ASM covers</Label>
      <p className="text-xs text-muted-foreground">
        {byState + extra} covered{byState ? ` (${byState} from states, ${extra} ticked here)` : ""}. The ASM sees and acts only on these dealerships.
        {byState > 0 && (
          <button type="button" className="ml-1 text-primary underline" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "Show only covered" : "Add a dealership from another state"}
          </button>
        )}
      </p>
      <Input placeholder="Search name, city or state" value={q} onChange={(e) => setQ(e.target.value)} data-testid="asm-dealership-search" />
      <div className="max-h-[260px] overflow-y-auto rounded-md border p-3 space-y-2">
        {shown.length === 0 && <p className="text-sm text-muted-foreground">No dealerships found.</p>}
        {shown.map((d) => (
          <label key={d.id} className="flex items-center gap-3 text-sm cursor-pointer">
            <Checkbox checked={viaState?.has(d.id) || value.includes(d.id)} disabled={viaState?.has(d.id)} onCheckedChange={(c) => toggle(d.id, !!c)} data-testid={`asm-dealership-${d.id}`} />
            <span>{d.name}{viaState?.has(d.id) && <span className="ml-1.5 rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-medium text-sky-700">via state</span>}<span className="text-muted-foreground">{[d.city, d.state].filter(Boolean).length ? ` · ${[d.city, d.state].filter(Boolean).join(", ")}` : ""}</span></span>
          </label>
        ))}
      </div>
    </div>
  );
}
