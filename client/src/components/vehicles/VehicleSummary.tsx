import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Factory, Car, Layers, Ruler, ImageIcon } from "lucide-react";

// Small dashboard at the top of Vehicle Data Management: how complete the vehicle catalogue is,
// overall and per OEM. "Manage" picks that OEM in the selector below.
type Row = { id: string; name: string; models: number; variants: number; models_with_ppf: number; models_with_photo: number; avg_ppf: number | null };

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);

function Tile({ icon: Icon, label, value, hint }: { icon: any; label: string; value: string | number; hint?: string }) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="flex items-center gap-2 text-sm text-muted-foreground"><Icon className="h-4 w-4" />{label}</div>
        <div className="mt-1 text-2xl font-bold">{value}</div>
        {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
      </CardContent>
    </Card>
  );
}

export function VehicleSummary({ onManage, selectedOemId }: { onManage: (oemId: string) => void; selectedOemId?: string }) {
  const { data: rows = [], isLoading } = useQuery<Row[]>({ queryKey: ["/api/vehicle-summary"] });
  const withData = rows.filter((r) => r.models > 0);
  const models = rows.reduce((n, r) => n + r.models, 0);
  const variants = rows.reduce((n, r) => n + r.variants, 0);
  const ppf = rows.reduce((n, r) => n + r.models_with_ppf, 0);
  const photos = rows.reduce((n, r) => n + r.models_with_photo, 0);

  return (
    <div className="space-y-4" data-testid="vehicle-summary">
      <div className="grid gap-3 grid-cols-2 lg:grid-cols-5">
        <Tile icon={Factory} label="OEMs with vehicles" value={isLoading ? "…" : withData.length} hint={isLoading ? "" : `of ${rows.length} OEMs`} />
        <Tile icon={Car} label="Models" value={isLoading ? "…" : models} />
        <Tile icon={Layers} label="Variants" value={isLoading ? "…" : variants} />
        <Tile icon={Ruler} label="PPF consumption set" value={isLoading ? "…" : `${pct(ppf, models)}%`} hint={isLoading ? "" : `${models - ppf} models missing`} />
        <Tile icon={ImageIcon} label="Photos added" value={isLoading ? "…" : `${pct(photos, models)}%`} hint={isLoading ? "" : `${models - photos} models missing`} />
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Catalogue by OEM</CardTitle>
          <CardDescription>Models, variants and what is still missing. Click Manage to work on an OEM.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="max-h-72 overflow-y-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-muted text-left text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">OEM</th>
                  <th className="px-3 py-2 text-right">Models</th>
                  <th className="px-3 py-2 text-right">Variants</th>
                  <th className="px-3 py-2 text-right">Avg PPF (SFT)</th>
                  <th className="px-3 py-2">Missing</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const noPpf = r.models - r.models_with_ppf, noPhoto = r.models - r.models_with_photo;
                  return (
                    <tr key={r.id} className={`border-t ${r.id === selectedOemId ? "bg-primary/5" : ""}`}>
                      <td className="px-3 py-2 font-medium">{r.name}</td>
                      <td className="px-3 py-2 text-right">{r.models}</td>
                      <td className="px-3 py-2 text-right">{r.variants}</td>
                      <td className="px-3 py-2 text-right">{r.avg_ppf ?? "–"}</td>
                      <td className="px-3 py-2">
                        {r.models === 0 ? <span className="text-muted-foreground">No vehicles yet</span> : (
                          <div className="flex flex-wrap gap-1">
                            {noPpf > 0 && <Badge variant="outline" className="text-amber-700 border-amber-300">{noPpf} PPF</Badge>}
                            {noPhoto > 0 && <Badge variant="outline">{noPhoto} photo</Badge>}
                            {noPpf === 0 && noPhoto === 0 && <Badge variant="outline" className="text-green-700 border-green-300">Complete</Badge>}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <Button size="sm" variant={r.id === selectedOemId ? "default" : "outline"} onClick={() => onManage(r.id)} data-testid={`manage-oem-${r.id}`}>Manage</Button>
                      </td>
                    </tr>
                  );
                })}
                {!isLoading && rows.length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">No OEMs found.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
