// UpdaterShell — monta el auto-update loop + el modal bloqueante de
// "schema upgrade required" en el árbol post-login. Vive dentro de
// ProtectedRoute para que no corra antes de tener sidecar (el check
// inicial necesita conectividad — si todo el ciclo arranca pre-login
// y el sidecar está caído, el primer fetch falla y el hook se queda
// en error state).
//
// Arranca el ciclo de búsqueda (startUpdaterLoop) una sola vez y pinta:
//   - el aviso «Hay una versión nueva» cuando ya está descargada y guardado
//     el instalador de la actual (instalar = un clic + el «Sí» de Windows);
//   - la confirmación y la pantalla «Actualizando Tinta…»;
//   - el aviso de vuelta atrás si la versión nueva no arrancó.

import { useEffect, useState } from "react";
import { Outlet } from "react-router-dom";
import { AlertCircle, Download, Loader2, X } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useSyncStatus } from "@/hooks/useSyncStatus";
import { startUpdaterLoop, useUpdater } from "@/hooks/useUpdater";
import {
  clearRollbackMarker,
  readRollbackMarker,
  type RollbackMarker,
} from "@/lib/updater";
import { updater as t } from "@/strings/updater";

export function UpdaterShell() {
  const updater = useUpdater();
  useEffect(() => startUpdaterLoop(), []);

  // useSyncStatus se monta también en la SyncIndicator del header — react-query
  // dedupea por key, así que esto NO duplica polls. Sólo nos suscribimos al
  // mismo cache para reaccionar al estado schema_upgrade_required.
  const sync = useSyncStatus();
  const schemaStale = sync.data?.state === "schema_upgrade_required";

  // Aviso de vuelta atrás: una sola lectura por sesión; clearRollbackMarker
  // lo borra del disco al cerrarlo.
  const [rollback, setRollback] = useState<RollbackMarker | null>(null);
  useEffect(() => {
    let cancelled = false;
    void readRollbackMarker().then((m) => {
      if (!cancelled) setRollback(m);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const [confirmOpen, setConfirmOpen] = useState(false);

  return (
    <>
      {rollback && (
        <div
          role="status"
          className="border-b border-amber-500/40 bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100"
        >
          <div className="max-w-7xl mx-auto px-4 py-2 flex items-start gap-3 text-sm">
            <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" aria-hidden="true" />
            <div className="flex-1 min-w-0">
              <strong className="font-semibold">{t.rollback.title}</strong>{" "}
              {rollback.rolled_back && rollback.previous_version
                ? t.rollback.done(rollback.failed_version, rollback.previous_version)
                : t.rollback.failed(rollback.failed_version)}
            </div>
            <button
              aria-label={t.rollback.close}
              className="shrink-0 rounded p-1 hover:bg-amber-200/60 dark:hover:bg-amber-900/60"
              onClick={() => {
                void clearRollbackMarker();
                setRollback(null);
              }}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {updater.showBanner && updater.available && !schemaStale && (
        <div role="status" className="border-b border-primary/30 bg-primary/10 text-foreground">
          <div className="max-w-7xl mx-auto px-4 py-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
            <Download className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <div className="flex-1 min-w-0">
              <strong className="font-semibold">{t.banner.title(updater.available.version)}</strong>{" "}
              {t.banner.body}
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => setConfirmOpen(true)}>
                {t.banner.action}
              </Button>
              <Button size="sm" variant="ghost" aria-label={t.banner.laterLabel} onClick={updater.snooze}>
                {t.banner.later}
              </Button>
            </div>
          </div>
        </div>
      )}

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t.confirm.title}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>{t.confirm.body}</p>
                <p className="font-medium text-foreground">{t.confirm.permission}</p>
                <p>{t.confirm.safety}</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t.confirm.cancel}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmOpen(false);
                void updater.installNow();
              }}
            >
              {t.confirm.confirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={schemaStale}>
        <AlertDialogContent
          // Sin botón de cerrar — es bloqueante. La única salida es
          // aplicar el update.
          onEscapeKeyDown={(e) => e.preventDefault()}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Tu versión de Tinta ya no es compatible</AlertDialogTitle>
            <AlertDialogDescription>
              Actualiza Tinta para seguir sincronizando y trabajando. {t.confirm.permission}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogAction
              disabled={updater.installing || updater.checking}
              onClick={() => {
                if (updater.available) {
                  void updater.installNow();
                } else {
                  // No hay update visible todavía — forzamos un check. Pasa
                  // raras veces (race entre sidecar que ya recibió 426 y el
                  // manifest todavía sin publicar); el operador puede tocar
                  // el botón otra vez.
                  void updater.triggerCheck().catch(() => undefined);
                }
              }}
            >
              {updater.installing ? t.installing.title : "Actualizar ahora"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {updater.installing && (
        <div
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="updater-installing-title"
          className="fixed inset-0 z-[100] flex items-center justify-center bg-background/90 p-6"
        >
          <div className="max-w-sm space-y-3 text-center">
            <Loader2 className="mx-auto h-8 w-8 animate-spin text-primary" aria-hidden="true" />
            <h2 id="updater-installing-title" className="text-lg font-semibold">
              {t.installing.title}
            </h2>
            <p className="text-sm text-muted-foreground">{t.installing.body}</p>
          </div>
        </div>
      )}
      <Outlet />
    </>
  );
}
