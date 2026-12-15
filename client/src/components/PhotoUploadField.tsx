import { useRef, useState } from "react";
import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { ImagePlus, Loader2, Trash2 } from "lucide-react";

// Photo / logo picker for OEM, dealership and showroom forms. Uploads to S3 through the existing
// POST /api/objects/upload-file (multipart "file") and hands back the stored URL; the parent form
// saves it as photoUrl. Uses <Label>, not <FormLabel>: it lives outside a <FormField>.
const MAX_MB = 5;

export function PhotoUploadField({
  value, onChange, label = "Photo / logo", testId = "photo-upload",
}: { value: string | null | undefined; onChange: (url: string | null) => void; label?: string; testId?: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pick = async (file?: File) => {
    if (!file) return;
    setError(null);
    if (!file.type.startsWith("image/")) return setError("Please choose an image (JPG, PNG or WebP).");
    if (file.size > MAX_MB * 1024 * 1024) return setError(`Image is larger than ${MAX_MB} MB.`);
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await apiRequest("POST", "/api/objects/upload-file", fd);
      const { url } = await res.json();
      if (!url) throw new Error("Upload returned no URL");
      onChange(url);
    } catch (e: any) {
      setError(e?.message || "Upload failed");
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      <div className="flex items-center gap-3">
        <div className="h-20 w-32 shrink-0 rounded-md border bg-muted overflow-hidden flex items-center justify-center">
          {value ? <img src={value} alt="" className="h-full w-full object-cover" /> : <ImagePlus className="h-6 w-6 text-muted-foreground" />}
        </div>
        <div className="flex flex-col gap-2">
          <input ref={input} type="file" accept="image/*" className="hidden" onChange={(e) => pick(e.target.files?.[0])} data-testid={`${testId}-input`} />
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => input.current?.click()} data-testid={`${testId}-button`}>
            {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <ImagePlus className="mr-1 h-3.5 w-3.5" />}
            {value ? "Change photo" : "Upload photo"}
          </Button>
          {value && (
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => onChange(null)} data-testid={`${testId}-remove`}>
              <Trash2 className="mr-1 h-3.5 w-3.5" /> Remove
            </Button>
          )}
        </div>
      </div>
      <p className="text-xs text-muted-foreground">JPG, PNG or WebP, up to {MAX_MB} MB. Shown on the card.</p>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

// Card header image with a tidy fallback (icon on a soft tint) when there is no photo.
export function CardPhoto({ url, fallback: Icon, className = "h-32" }: { url?: string | null; fallback: any; className?: string }) {
  return (
    <div className={`${className} w-full overflow-hidden rounded-t-lg bg-muted flex items-center justify-center`}>
      {url ? <img src={url} alt="" className="h-full w-full object-cover" loading="lazy" /> : <Icon className="h-10 w-10 text-muted-foreground/60" />}
    </div>
  );
}
