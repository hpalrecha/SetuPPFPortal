import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";

// Pick the dealerships an Area Sales Manager covers. Uses <Label>, not <FormLabel>, so it can sit
// outside a <FormField>.
export function DealershipChecklist({ value, onChange }: { value: string[]; onChange: (ids: string[]) => void }) {
  const [q, setQ] = useState("");
  const { data } = useQuery<{ dealerships: any[] }>({ queryKey: ["/api/dealerships?limit=1000"] });
  const all = data?.dealerships || [];
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? all.filter((d) => [d.name, d.city, d.state].some((x) => (x || "").toLowerCase().includes(t))) : all;
  }, [all, q]);
  const toggle = (id: string, on: boolean) => onChange(on ? Array.from(new Set([...value, id])) : value.filter((v) => v !== id));

  return (
    <div className="space-y-2">
      <Label className="text-base">Dealerships this ASM covers *</Label>
      <p className="text-xs text-muted-foreground">{value.length} selected. The ASM sees and acts only on these dealerships.</p>
      <Input placeholder="Search name, city or state" value={q} onChange={(e) => setQ(e.target.value)} data-testid="asm-dealership-search" />
      <div className="max-h-[260px] overflow-y-auto rounded-md border p-3 space-y-2">
        {shown.length === 0 && <p className="text-sm text-muted-foreground">No dealerships found.</p>}
        {shown.map((d) => (
          <label key={d.id} className="flex items-center gap-3 text-sm cursor-pointer">
            <Checkbox checked={value.includes(d.id)} onCheckedChange={(c) => toggle(d.id, !!c)} data-testid={`asm-dealership-${d.id}`} />
            <span>{d.name}<span className="text-muted-foreground">{[d.city, d.state].filter(Boolean).length ? ` · ${[d.city, d.state].filter(Boolean).join(", ")}` : ""}</span></span>
          </label>
        ))}
      </div>
    </div>
  );
}
