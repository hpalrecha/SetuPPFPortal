import { useQuery } from "@tanstack/react-query";
import { Label } from "@/components/ui/label";

// ASM coverage by state: every dealership in a ticked state (its own state or any showroom's)
// is covered automatically, including dealerships added later. Data: GET /api/dealership-states.
const key = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
const pretty = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/&/g, " & ").replace(/\s+/g, " ").trim();

export function StateChecklist({ value, onChange }: { value: string[]; onChange: (states: string[]) => void }) {
  const { data: states = [], isLoading } = useQuery<{ state: string; dealerships: number }[]>({
    queryKey: ["/api/dealership-states"],
  });
  const picked = new Set(value.map(key));
  const toggle = (state: string) =>
    onChange(picked.has(key(state)) ? value.filter((v) => key(v) !== key(state)) : [...value, state]);
  const covered = states.filter((s) => picked.has(key(s.state))).reduce((n, s) => n + s.dealerships, 0);

  return (
    <div className="space-y-2 rounded-lg border p-3" data-testid="asm-state-picker">
      <div className="flex items-center justify-between">
        <Label className="text-sm font-medium">States covered</Label>
        <span className="text-xs text-muted-foreground">
          {value.length ? `${value.length} state${value.length === 1 ? "" : "s"} · ${covered} dealerships` : "None"}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        All dealerships in these states are included, also new ones added later.
      </p>
      <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
        {isLoading && <span className="text-xs text-muted-foreground">Loading…</span>}
        {states.map((s) => {
          const on = picked.has(key(s.state));
          return (
            <button
              key={s.state}
              type="button"
              onClick={() => toggle(s.state)}
              className={`rounded-full border px-2.5 py-1 text-xs transition ${on ? "border-primary bg-primary text-primary-foreground" : "bg-background hover:bg-muted"}`}
              data-testid={`asm-state-${key(s.state)}`}
            >
              {pretty(s.state)} <span className={on ? "opacity-80" : "text-muted-foreground"}>({s.dealerships})</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
