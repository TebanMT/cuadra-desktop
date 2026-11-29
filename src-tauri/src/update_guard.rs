// Estado en vivo de la actualización (ver boot_guard.rs para la política).
//
// Al arrancar, `on_boot` decide con boot_guard::decide_boot:
//   - Normal: nada.
//   - Probation: escucha al sidecar y a la pantalla principal y, cada pocos
//     segundos, consulta boot_guard::probation_verdict hasta confirmar la
//     versión nueva o decidir regresar.
//   - Rollback: no levanta el sidecar y regresa a la versión anterior.
//
// La vuelta atrás corre en un hilo propio (los diálogos nativos bloquean) y
// sólo una vez por proceso. Si Windows no da permiso o no se puede poner la
// copia de la base, el operador elige entre reintentar o seguir con la
// versión nueva — nunca queda en un ciclo sin salida.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Listener, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::boot_guard::{self, PendingUpdate, ProbationClock, ProbationVerdict, RollbackOutcome};
use crate::{sidecar, AppState};

const TICK: Duration = Duration::from_secs(5);
/// Evento al FE cuando cambia el estado (confirmada, vuelta atrás…).
pub const CHANGED_EVENT: &str = "update_guard_changed";

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Normal,
    Probation,
    RollingBack,
}

struct Inner {
    mode: Mode,
    dir: Option<PathBuf>,
    pending: Option<PendingUpdate>,
    clock: ProbationClock,
}

pub struct UpdateGuard {
    inner: Mutex<Inner>,
}

impl UpdateGuard {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner {
                mode: Mode::Normal,
                dir: None,
                pending: None,
                clock: ProbationClock::new(Instant::now()),
            }),
        }
    }

    pub fn mode(&self) -> Mode {
        self.inner.lock().map(|i| i.mode).unwrap_or(Mode::Normal)
    }

    /// La pantalla principal cargó y el sidecar le respondió.
    pub fn report_healthy(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.clock.fe_healthy = true;
        }
    }

    fn update_clock(&self, f: impl FnOnce(&mut ProbationClock)) {
        if let Ok(mut inner) = self.inner.lock() {
            if inner.mode == Mode::Probation {
                f(&mut inner.clock);
            }
        }
    }

    fn set_mode(&self, mode: Mode) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.mode = mode;
        }
    }

    /// Pasa a RollingBack una sola vez. Devuelve lo necesario para regresar.
    fn begin_rollback(&self) -> Option<(PathBuf, PendingUpdate)> {
        let mut inner = self.inner.lock().ok()?;
        if inner.mode != Mode::Probation {
            return None;
        }
        inner.mode = Mode::RollingBack;
        Some((inner.dir.clone()?, inner.pending.clone()?))
    }
}

/// Llamar en `setup`, antes de levantar el sidecar. Devuelve false si NO se
/// debe levantar (se va a regresar a la versión anterior).
pub fn on_boot(app: &AppHandle, guard: &Arc<UpdateGuard>) -> bool {
    // La versión de tauri.conf.json: la misma que reporta el FE y compara el
    // updater (Cargo.toml puede diferir si alguien olvida el bump).
    let version = app.package_info().version.to_string();
    let dir = match boot_guard::app_dir() {
        Ok(d) => d,
        Err(e) => {
            log::warn!("update_guard: sin directorio de datos ({e}); arranque normal");
            return true;
        }
    };
    let decision = boot_guard::decide_boot(&dir, &version);
    log::info!("update_guard: v{version} → {decision:?}");
    match decision {
        boot_guard::BootDecision::Normal => true,
        boot_guard::BootDecision::Probation(pending) => {
            arm_probation(app, guard, dir, pending);
            true
        }
        boot_guard::BootDecision::Rollback(pending) => {
            if let Ok(mut inner) = guard.inner.lock() {
                inner.mode = Mode::RollingBack;
            }
            let (app, guard) = (app.clone(), guard.clone());
            std::thread::spawn(move || {
                run_rollback(&app, &guard, &dir, &pending, "no se confirmó en varios arranques")
            });
            false
        }
    }
}

fn arm_probation(app: &AppHandle, guard: &Arc<UpdateGuard>, dir: PathBuf, pending: PendingUpdate) {
    if let Ok(mut inner) = guard.inner.lock() {
        inner.mode = Mode::Probation;
        inner.dir = Some(dir);
        inner.pending = Some(pending);
        inner.clock = ProbationClock::new(Instant::now());
    }

    let g = guard.clone();
    app.listen_any("sidecar_ready", move |_| {
        g.update_clock(|c| {
            let now = Instant::now();
            c.first_ready.get_or_insert(now);
            c.up_since = Some(now);
        });
    });
    let g = guard.clone();
    app.listen_any("sidecar_restarting", move |_| {
        g.update_clock(|c| {
            c.restarts = c.restarts.saturating_add(1);
            c.up_since = None;
        });
    });
    let (g, a) = (guard.clone(), app.clone());
    app.listen_any("sidecar_failed", move |_| {
        trigger_rollback(&a, &g, "el sidecar no arrancó");
    });

    let (g, a) = (guard.clone(), app.clone());
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(TICK).await;
            let verdict = {
                let Ok(inner) = g.inner.lock() else { return };
                if inner.mode != Mode::Probation {
                    return;
                }
                boot_guard::probation_verdict(&inner.clock, Instant::now())
            };
            match verdict {
                ProbationVerdict::Wait => {}
                ProbationVerdict::Confirm => {
                    if let Ok(mut inner) = g.inner.lock() {
                        if inner.mode == Mode::Probation {
                            if let Some(dir) = inner.dir.as_deref() {
                                boot_guard::confirm_update(dir);
                            }
                            inner.mode = Mode::Normal;
                            log::info!("update_guard: versión nueva confirmada");
                        }
                    }
                    let _ = a.emit(CHANGED_EVENT, ());
                    return;
                }
                ProbationVerdict::Rollback(reason) => {
                    trigger_rollback(&a, &g, reason);
                    return;
                }
            }
        }
    });
}

fn trigger_rollback(app: &AppHandle, guard: &Arc<UpdateGuard>, reason: &'static str) {
    let Some((dir, pending)) = guard.begin_rollback() else {
        return;
    };
    let _ = app.emit(CHANGED_EVENT, ());
    let (app, guard) = (app.clone(), guard.clone());
    std::thread::spawn(move || run_rollback(&app, &guard, &dir, &pending, reason));
}

fn run_rollback(app: &AppHandle, guard: &Arc<UpdateGuard>, dir: &Path, pending: &PendingUpdate, reason: &str) {
    let sm = app.state::<AppState>().sidecar.clone();
    tauri::async_runtime::block_on(async move { sm.shutdown().await });
    sidecar::kill_for_update();
    boot_guard::keep_sidecar_log(dir, &pending.to);

    if boot_guard::has_installer(dir, &pending.from) {
        tell(
            app,
            MessageDialogKind::Warning,
            &format!(
                "La versión nueva de Tinta ({}) no arrancó bien. Vamos a regresar a la versión {}, \
                 que sí funcionaba. Tus datos regresan a como estaban antes de actualizar.\n\n\
                 Windows te va a pedir permiso: dale «Sí». Tarda un minuto y Tinta se vuelve a abrir sola.",
                pending.to, pending.from
            ),
        );
    }

    loop {
        match boot_guard::rollback_with(dir, pending, reason, boot_guard::launch_installer) {
            // El instalador de la versión anterior ya corre: salir para
            // soltar los archivos que va a reemplazar.
            RollbackOutcome::Launched => std::process::exit(0),
            RollbackOutcome::NoInstaller => {
                tell(
                    app,
                    MessageDialogKind::Error,
                    &format!(
                        "La versión nueva de Tinta ({}) tuvo problemas al arrancar y no encontramos la \
                         copia de la versión {} para regresar. Seguimos con la versión nueva; si algo \
                         no funciona, llama a soporte de Tinta.",
                        pending.to, pending.from
                    ),
                );
                continue_with_new(app, guard);
                return;
            }
            RollbackOutcome::RestoreFailed => {
                let retry = ask(
                    app,
                    &format!(
                        "No pudimos regresar tus datos a como estaban antes de actualizar, así que no \
                         cambiamos nada. Cierra otros programas que puedan estar usando Tinta y \
                         reintenta, o sigue con la versión nueva ({}) y llama a soporte de Tinta.",
                        pending.to
                    ),
                );
                if retry {
                    std::thread::sleep(Duration::from_secs(2));
                    sidecar::kill_for_update();
                    continue;
                }
                boot_guard::keep_new_version(dir, pending, reason);
                continue_with_new(app, guard);
                return;
            }
            RollbackOutcome::LaunchFailed { db_back_to_new } => {
                let datos = if db_back_to_new {
                    "Tus datos siguen como estaban."
                } else {
                    "Tus datos quedaron como estaban antes de actualizar; llama a soporte de Tinta."
                };
                let retry = ask(
                    app,
                    &format!(
                        "Windows no dio permiso para regresar a la versión {}. {datos}\n\n\
                         Reintenta y dale «Sí» cuando Windows pregunte, o sigue con la versión nueva ({}) \
                         y llama a soporte de Tinta.",
                        pending.from, pending.to
                    ),
                );
                if retry {
                    continue;
                }
                boot_guard::keep_new_version(dir, pending, reason);
                continue_with_new(app, guard);
                return;
            }
        }
    }
}

// Se sigue con la versión nueva, ya fuera de prueba: vuelve a levantar el
// sidecar y avisa al FE (que pinta «llama a soporte» con el marker).
fn continue_with_new(app: &AppHandle, guard: &Arc<UpdateGuard>) {
    guard.set_mode(Mode::Normal);
    let _ = app.emit(CHANGED_EVENT, ());
    let sm = app.state::<AppState>().sidecar.clone();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move { sm.resume(handle).await });
}

fn dialog(app: &AppHandle, text: &str, kind: MessageDialogKind) -> tauri_plugin_dialog::MessageDialogBuilder<tauri::Wry> {
    let builder = app.dialog().message(text).title("Tinta").kind(kind);
    // Con ventana padre el aviso no queda detrás de la ventana principal.
    match app.get_webview_window("main") {
        Some(w) => builder.parent(&w),
        None => builder,
    }
}

fn tell(app: &AppHandle, kind: MessageDialogKind, text: &str) {
    dialog(app, text, kind)
        .buttons(MessageDialogButtons::OkCustom("Entendido".into()))
        .blocking_show();
}

/// true = «Reintentar»; false = «Seguir con esta versión».
fn ask(app: &AppHandle, text: &str) -> bool {
    dialog(app, text, MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Reintentar".into(),
            "Seguir con esta versión".into(),
        ))
        .blocking_show()
}
