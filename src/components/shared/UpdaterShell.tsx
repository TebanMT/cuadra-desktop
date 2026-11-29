// UpdaterShell — monta el ciclo de actualización + el aviso de "schema
// upgrade required" en el árbol post-login. Vive dentro de ProtectedRoute
// para que no corra antes de tener sidecar y sesión.
//
// SÓLO la ventana principal pinta algo de esto: el kiosko y la ventana
// flotante también montan este shell (misma SPA), pero los ven los socios y
// nadie ahí debe poder disparar una actualización.
//
// En la principal arranca el ciclo de búsqueda (startUpdaterLoop) una sola
// vez y pinta:
//   - el aviso «Hay una versión nueva» cuando ya están guardados los dos
//     instaladores (instalar = un clic + el «Sí» de Windows);
//   - la confirmación y la pantalla «Actualizando Tinta…»;
//   - el aviso de vuelta atrás (o de «seguimos con la nueva») que deja Rust;
//   - el aviso de versión incompatible, que nunca deja la PC sin operar.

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
import { listenEvent } from "@/lib/tauri-bridge";
import {
  clearRollbackMarker,
  isMainWindow,
  readRollbackMarker,
  type RollbackMarker,
} from "@/lib/updater";
import { updater as t } from "@/strings/updater";

// «Seguir trabajando» en el aviso de versión incompatible: vuelve a salir
// después de este rato.
const SCHEMA_SNOOZE_MS = 60 * 60 * 1000;

export function UpdaterShell() {
  return isMainWindow() ? <MainUpdaterShell /> : <Outlet />;
}

function MainUpdaterShell() {
  const updater = useUpdater();
  useEffect(() => startUpdaterLoop(), []);

  // useSyncStatus se monta también en la SyncIndicator del header — react-query
  // dedupea por key, así que esto NO duplica polls. Sólo nos suscribimos al
  // mismo cache para reaccionar al estado schema_upgrade_required.
  const sync = useSyncStatus();
  const schemaStale = sync.data?.state === "schema_upgrade_required";
  const [schemaSnoozedUntil, setSchemaSnoozedUntil] = useState(0);
  const showSchema = schemaStale && Date.now() >= schemaSnoozedUntil;
  useEffect(() => {
    if (!schemaSnoozedUntil) return;
    const id = setTimeout(() => setSchemaSnoozedUntil(0), Math.max(0, schemaSnoozedUntil - Date.now()));
    return () => clearTimeout(id);
  }, [schemaSnoozedUntil]);

  // Aviso de vuelta atrás: se lee al montar y cada vez que Rust avisa un
  // cambio (la vuelta atrás puede pasar con la app abierta).
  // clearRollbackMarker lo borra del disco al cerrarlo.
  const [rollback, setRollback] = useState<RollbackMarker | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      void readRollbackMarker()
        .then((m) => {
          if (!cancelled) setRollback(m);
        })
        .catch(() => undefined);
    load();
    let unlisten: (() => void) | null = null;
    void listenEvent("update_guard_changed", load).then((un) => {
      if (cancelled) un();
      else unlisten = un;
    });
    return () => {
      cancelled = true;
      unlisten?.();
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
              {rollback.rolled_back && rollback.previous_version ? (
                <>
                  <strong className="font-semibold">{t.rollback.title}</strong>{" "}
                  {t.rollback.done(rollback.failed_version, rollback.previous_version)}
                </>
              ) : (
                t.rollback.failed(rollback.failed_version)
              )}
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

      {updater.showBanner && updater.available && !showSchema && (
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

      <AlertDialog open={showSchema && !updater.installing}>
        <AlertDialogContent
          // Sin cerrar con Escape: la salida es actualizar o «Seguir
          // trabajando» (vuelve a salir en una hora).
          onEscapeKeyDown={(e) => e.preventDefault()}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{t.schema.title}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>{updater.available ? t.schema.bodyUpdate : t.schema.bodyNoUpdate}</p>
                {updater.available && (
                  <>
                    <p className="font-medium text-foreground">{t.confirm.permission}</p>
                    <p>{updater.ready ? t.confirm.safety : t.confirm.forcedSafety}</p>
                  </>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setSchemaSnoozedUntil(Date.now() + SCHEMA_SNOOZE_MS)}>
              {t.schema.later}
            </AlertDialogCancel>
            {updater.available ? (
              <AlertDialogAction
                disabled={updater.checking}
                onClick={(e) => {
                  e.preventDefault();
                  // Sin actualizar esta PC no sincroniza: se instala aunque
                  // falte el instalador de la versión actual.
                  void updater.installNow({ force: true });
                }}
              >
                {t.schema.update}
              </AlertDialogAction>
            ) : (
              <AlertDialogAction
                disabled={updater.checking}
                onClick={(e) => {
                  e.preventDefault();
                  void updater.triggerCheck().catch(() => undefined);
                }}
              >
                {t.schema.retry}
              </AlertDialogAction>
            )}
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
