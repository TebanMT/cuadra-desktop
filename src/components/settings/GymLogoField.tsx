import { useId, useRef, type ChangeEvent } from "react";
import { ImagePlus, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useRemoveGymLogo, useUploadGymLogo } from "@/hooks/useGym";
import { useReceiptLogo } from "@/hooks/useReceiptPrint";
import { ApiError } from "@/lib/api";
import { gymLogo as t } from "@/strings/gymLogo";

const ACCEPTED = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const MAX_BYTES = 5 * 1024 * 1024;

// 503 = sin internet (proxy del sidecar) o subida no disponible en el
// cloud: el texto del servidor ya es para el operador y apiErrorMessage lo
// taparía con el genérico de errores 5xx.
function errorMessage(err: unknown): string {
  if (!(err instanceof ApiError)) return t.error;
  if (err.status === 503 && err.diagnosticMessage) return err.diagnosticMessage;
  return err.message || t.error;
}

// GymLogoField — vista previa del logo TAL COMO SALE en el ticket (la copia
// local que sirve el sidecar, así que se ve aunque no haya internet) y
// botones para subirlo o quitarlo. Sin URLs que pegar: eliges una imagen y
// listo. Sólo el dueño lo cambia; el operador ve la vista previa.
export function GymLogoField({ canEdit }: { canEdit: boolean }) {
  const logo = useReceiptLogo(true);
  const upload = useUploadGymLogo();
  const remove = useRemoveGymLogo();
  const inputRef = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const busy = upload.isPending || remove.isPending;
  const hasLogo = !!logo.data;

  function onPick(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // permite volver a elegir el mismo archivo
    if (!file) return;
    if (!ACCEPTED.includes(file.type)) {
      toast.error(t.badType);
      return;
    }
    if (file.size > MAX_BYTES) {
      toast.error(t.tooBig);
      return;
    }
    upload.mutate(file, {
      onSuccess: () => toast.success(t.uploaded),
      onError: (err) => toast.error(errorMessage(err)),
    });
  }

  function onRemove() {
    remove.mutate(undefined, {
      onSuccess: () => toast.success(t.removed),
      onError: (err) => toast.error(errorMessage(err)),
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-4">
      {/* Fondo blanco a propósito: representa el papel del ticket. */}
      <div className="flex h-24 w-44 shrink-0 items-center justify-center rounded-md border border-border bg-white p-2">
        {logo.isLoading ? (
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-hidden="true" />
        ) : hasLogo ? (
          <img src={logo.data!} alt={t.previewAlt} className="max-h-full max-w-full object-contain" />
        ) : (
          <span className="text-sm text-neutral-500">{t.empty}</span>
        )}
      </div>
      <div className="min-w-0 flex-1 space-y-2">
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => inputRef.current?.click()}
              disabled={busy}
              aria-describedby={hintId}
            >
              {upload.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImagePlus className="h-4 w-4" />}
              {hasLogo ? t.change : t.upload}
            </Button>
            {hasLogo && (
              <Button type="button" variant="ghost" onClick={onRemove} disabled={busy}>
                {remove.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                {t.remove}
              </Button>
            )}
          </div>
        )}
        <p id={hintId} className="text-sm text-muted-foreground">
          {canEdit ? t.hint : t.ownerOnly}
        </p>
        <input
          ref={inputRef}
          type="file"
          accept={ACCEPTED.join(",")}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={onPick}
        />
      </div>
    </div>
  );
}
