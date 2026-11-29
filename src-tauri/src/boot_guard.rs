// Boot guard — actualización segura y vuelta atrás (ADR-005 §2.5, rehecho
// 28-nov-2026).
//
// El operador objetivo es no-técnico. Si una actualización rompe Tinta en
// la recepción, NADIE va a reinstalar a mano — el gym se queda sin sistema.
// La política:
//
//   1. ANTES de instalar (`prepare`): el instalador de la versión ACTUAL ya
//      está en backups/ (bajado y verificado con la firma ed25519 por
//      `prefetch_rollback_installer`), se copia la base local
//      (tinta.db + -wal + -shm, con el sidecar apagado) y se escribe
//      `update-pending.json` {from, to}.
//   2. Primer arranque de `to`: queda "a prueba". Se confirma (se borra el
//      pending) cuando el sidecar avisa `sidecar_ready` — ya migró la base y
//      escucha — y la app sigue viva unos segundos.
//   3. Si `to` no se confirma en MAX_UNCONFIRMED_BOOTS arranques, o el
//      sidecar se rinde (`sidecar_failed`) estando a prueba: se restaura la
//      copia de la base, se reinstala el instalador guardado de `from` y esa
//      versión `to` ya no se vuelve a ofrecer (update-skip.json).
//   4. Si el pending dice `to` pero corre otra versión (p.ej. Windows pidió
//      permiso y le dieron «No»), la instalación nunca pasó: se descarta.
//
// A diferencia del guard anterior, NADA de esto corre fuera de la ventana
// "recién actualizado": cerrar la app rápido o un sidecar que tarda en un
// día normal nunca dispara una reinstalación ni toca la base.
//
// La lógica toma el directorio como parámetro para probarla en un temp dir
// sin tocar los datos reales de la app; los wrappers públicos resuelven el
// directorio real.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::secure_storage::APP_DIR_NAME;

const PENDING_FILE: &str = "update-pending.json";
const SKIP_FILE: &str = "update-skip.json";
const ROLLBACK_MARKER_FILE: &str = "auto-rollback-marker.json";
const LEGACY_COUNTER_FILE: &str = "boot-fail-count";
const BACKUPS_SUBDIR: &str = "backups";
const DB_BACKUP_SUBDIR: &str = "db-antes-de-actualizar";
const DB_FILES: [&str; 3] = ["tinta.db", "tinta.db-wal", "tinta.db-shm"];
const INSTALLER_PREFIX: &str = "Tinta-Setup-";
// Un instalador NSIS real pesa ~40 MB; menos de 1 MB es una descarga rota.
const MIN_INSTALLER_BYTES: u64 = 1024 * 1024;

/// Arranques de la versión nueva sin confirmar antes de regresar a la
/// anterior. 2 = se tolera un cierre/crash; al tercer arranque se regresa.
pub const MAX_UNCONFIRMED_BOOTS: u32 = 2;
/// Segundos que la app debe seguir viva tras `sidecar_ready` para dar la
/// versión nueva por buena.
pub const CONFIRM_AFTER_READY_SECS: u64 = 15;

#[derive(thiserror::Error, Debug)]
pub enum Error {
    #[error("could not resolve app data directory")]
    NoDataDir,
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("no hay copia del instalador de la versión {0}")]
    NoInstallerBackup(String),
    #[error("descarga del instalador incompleta ({0} bytes)")]
    InstallerTooSmall(u64),
}

/// Devuelve `<data_dir>/<APP_DIR_NAME>` (el mismo paraguas que la base del
/// sidecar y secure_storage). Crea el dir si no existía.
pub fn app_dir() -> Result<PathBuf, Error> {
    let root = dirs::data_dir().ok_or(Error::NoDataDir)?;
    let dir = root.join(APP_DIR_NAME);
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn backups_dir(dir: &Path) -> Result<PathBuf, Error> {
    let backups = dir.join(BACKUPS_SUBDIR);
    fs::create_dir_all(&backups)?;
    Ok(backups)
}

// ---------------------------------------------------------------------------
// Pending update
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct PendingUpdate {
    pub from: String,
    pub to: String,
    pub at: String,
    /// Arranques de `to` sin confirmar (incluye el actual).
    pub boots: u32,
    /// Instalador verificado de `from` (None fuera de Windows / dev).
    pub installer: Option<String>,
    /// true si se copió la base antes de instalar.
    pub db_backup: bool,
}

fn read_pending(dir: &Path) -> Option<PendingUpdate> {
    let raw = fs::read_to_string(dir.join(PENDING_FILE)).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_pending(dir: &Path, p: &PendingUpdate) -> Result<(), Error> {
    fs::write(dir.join(PENDING_FILE), serde_json::to_string_pretty(p)?)?;
    Ok(())
}

fn remove_pending(dir: &Path) {
    let _ = fs::remove_file(dir.join(PENDING_FILE));
}

/// Lo que `decide_boot` le dice a lib.rs al arrancar.
#[derive(Debug, PartialEq, Eq)]
pub enum BootDecision {
    /// Arranque normal: no hay actualización a prueba.
    Normal,
    /// Primer(os) arranque(s) de una versión recién instalada: confirmarla
    /// cuando el sidecar esté listo, o regresar si el sidecar se rinde.
    Probation(PendingUpdate),
    /// La versión nueva no se confirmó en MAX_UNCONFIRMED_BOOTS arranques.
    Rollback(PendingUpdate),
}

/// Llamar UNA vez al arrancar, antes de levantar el sidecar.
pub fn decide_boot(dir: &Path, current_version: &str) -> BootDecision {
    // El contador del guard anterior contaba cualquier cierre rápido como
    // crash; ya no se usa.
    let _ = fs::remove_file(dir.join(LEGACY_COUNTER_FILE));

    let Some(mut pending) = read_pending(dir) else {
        return BootDecision::Normal;
    };
    if pending.to != current_version {
        // No se instaló (Windows pidió permiso y le dieron «No», o falló el
        // instalador) o corre otra versión: no hay nada a prueba.
        log::warn!(
            "boot_guard: había actualización preparada {} → {} pero corre {}; se descarta",
            pending.from,
            pending.to,
            current_version
        );
        remove_pending(dir);
        return BootDecision::Normal;
    }
    pending.boots = pending.boots.saturating_add(1);
    if let Err(e) = write_pending(dir, &pending) {
        log::warn!("boot_guard: no se pudo guardar el conteo de arranques: {e}");
    }
    if pending.boots > MAX_UNCONFIRMED_BOOTS {
        BootDecision::Rollback(pending)
    } else {
        BootDecision::Probation(pending)
    }
}

/// La versión nueva arrancó bien: deja de estar a prueba.
pub fn confirm_update(dir: &Path) {
    remove_pending(dir);
}

/// Sigue a prueba (lo consulta el listener de `sidecar_failed`).
pub fn pending_update(dir: &Path) -> Option<PendingUpdate> {
    read_pending(dir)
}

/// Prepara la instalación: exige el instalador de `from` (si
/// `require_installer`), copia la base y escribe el pending. El sidecar
/// debe estar apagado (la copia de la base tiene que ser consistente).
pub fn prepare(
    dir: &Path,
    from: &str,
    to: &str,
    require_installer: bool,
) -> Result<PendingUpdate, Error> {
    let installer = installer_backup_path(dir, from)?;
    let has_installer = has_installer_backup(dir, from);
    if require_installer && !has_installer {
        return Err(Error::NoInstallerBackup(from.to_string()));
    }
    let db_backup = backup_database(dir)?;
    let pending = PendingUpdate {
        from: from.to_string(),
        to: to.to_string(),
        at: iso8601_now(),
        boots: 0,
        installer: has_installer.then(|| installer.to_string_lossy().into_owned()),
        db_backup,
    };
    write_pending(dir, &pending)?;
    Ok(pending)
}

/// La instalación no arrancó (el plugin falló antes de lanzar el
/// instalador): no hay nada a prueba.
pub fn cancel_prepared(dir: &Path) {
    remove_pending(dir);
}

// ---------------------------------------------------------------------------
// Instalador de respaldo (versión actual)
// ---------------------------------------------------------------------------

pub fn installer_backup_path(dir: &Path, version: &str) -> Result<PathBuf, Error> {
    Ok(backups_dir(dir)?.join(format!("{INSTALLER_PREFIX}{version}.exe")))
}

pub fn has_installer_backup(dir: &Path, version: &str) -> bool {
    installer_backup_path(dir, version)
        .ok()
        .and_then(|p| fs::metadata(p).ok())
        .map(|m| m.len() >= MIN_INSTALLER_BYTES)
        .unwrap_or(false)
}

/// Guarda el instalador ya verificado (firma ed25519) de `version` y borra
/// los de otras versiones: sólo hace falta el de la versión instalada.
pub fn store_installer_backup(dir: &Path, version: &str, bytes: &[u8]) -> Result<PathBuf, Error> {
    if (bytes.len() as u64) < MIN_INSTALLER_BYTES {
        return Err(Error::InstallerTooSmall(bytes.len() as u64));
    }
    let dest = installer_backup_path(dir, version)?;
    let tmp = dest.with_extension("exe.part");
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, &dest)?;
    let keep = dest.file_name().map(|n| n.to_os_string());
    for entry in fs::read_dir(backups_dir(dir)?)?.flatten() {
        let name = entry.file_name();
        let lossy = name.to_string_lossy();
        let stale_installer = lossy.starts_with(INSTALLER_PREFIX) && Some(&name) != keep.as_ref();
        // Restos del guard anterior (MSI que nunca se usaron).
        let legacy = lossy.ends_with(".msi") || lossy.ends_with("-x64-setup.exe");
        if stale_installer || legacy {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(dest)
}

// ---------------------------------------------------------------------------
// Copia de la base
// ---------------------------------------------------------------------------

fn db_backup_dir(dir: &Path) -> Result<PathBuf, Error> {
    Ok(backups_dir(dir)?.join(DB_BACKUP_SUBDIR))
}

/// Copia tinta.db (+ -wal/-shm) a backups/. Reemplaza la copia anterior.
/// Devuelve false si no hay base todavía (instalación nueva).
pub fn backup_database(dir: &Path) -> Result<bool, Error> {
    let dest = db_backup_dir(dir)?;
    if dest.exists() {
        fs::remove_dir_all(&dest)?;
    }
    if !dir.join(DB_FILES[0]).exists() {
        return Ok(false);
    }
    fs::create_dir_all(&dest)?;
    for name in DB_FILES {
        let src = dir.join(name);
        if src.exists() {
            fs::copy(&src, dest.join(name))?;
        }
    }
    Ok(true)
}

/// Regresa la base a la copia previa a la actualización. Los -wal/-shm
/// actuales se borran: pertenecen a la base que se está reemplazando.
pub fn restore_database(dir: &Path) -> Result<bool, Error> {
    let src = db_backup_dir(dir)?;
    if !src.join(DB_FILES[0]).exists() {
        return Ok(false);
    }
    for name in DB_FILES {
        let current = dir.join(name);
        match fs::remove_file(&current) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        let saved = src.join(name);
        if saved.exists() {
            fs::copy(&saved, &current)?;
        }
    }
    Ok(true)
}

// ---------------------------------------------------------------------------
// Versión que ya no se ofrece + marker para el FE
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Debug)]
struct SkipFile {
    version: String,
}

/// Versión que se regresó por no arrancar: el updater no la vuelve a
/// ofrecer (una más nueva sí).
pub fn skipped_version(dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(dir.join(SKIP_FILE)).ok()?;
    serde_json::from_str::<SkipFile>(&raw).ok().map(|s| s.version)
}

fn write_skip(dir: &Path, version: &str) -> Result<(), Error> {
    let body = serde_json::to_string(&SkipFile {
        version: version.to_string(),
    })?;
    fs::write(dir.join(SKIP_FILE), body)?;
    Ok(())
}

/// Lo que el FE pinta tras una vuelta atrás. `previous_version` sólo viene
/// en markers de este guard; uno sin ella es del guard anterior (falsos
/// positivos por cierres rápidos) y se descarta.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct RollbackMarker {
    pub at: String, // ISO 8601 — JS lo parsea como Date directamente.
    pub failed_version: String,
    #[serde(default)]
    pub previous_version: Option<String>,
    pub fail_count: u32,
    pub rolled_back: bool,
}

fn write_marker(dir: &Path, marker: &RollbackMarker) -> Result<(), Error> {
    fs::write(
        dir.join(ROLLBACK_MARKER_FILE),
        serde_json::to_string_pretty(marker)?,
    )?;
    Ok(())
}

pub fn read_marker_in(dir: &Path) -> Option<RollbackMarker> {
    let raw = fs::read_to_string(dir.join(ROLLBACK_MARKER_FILE)).ok()?;
    let marker: RollbackMarker = serde_json::from_str(&raw).ok()?;
    if marker.previous_version.is_none() {
        let _ = fs::remove_file(dir.join(ROLLBACK_MARKER_FILE));
        return None;
    }
    Some(marker)
}

pub fn read_marker() -> Option<RollbackMarker> {
    read_marker_in(&app_dir().ok()?)
}

pub fn clear_marker() {
    if let Ok(dir) = app_dir() {
        let _ = fs::remove_file(dir.join(ROLLBACK_MARKER_FILE));
    }
}

// ---------------------------------------------------------------------------
// Vuelta atrás
// ---------------------------------------------------------------------------

/// Resultado de `rollback`.
#[derive(Debug, PartialEq, Eq)]
pub enum RollbackOutcome {
    /// Se lanzó el instalador de la versión anterior: salir del proceso.
    Launched,
    /// No hay instalador guardado (o no es Windows): la app sigue, con el
    /// marker escrito para que el operador escale a soporte.
    NoInstaller,
    /// Windows no lanzó el instalador (p.ej. le dieron «No» al permiso).
    /// El pending se conserva: el próximo arranque lo vuelve a intentar.
    LaunchFailed,
}

/// Regresa a `pending.from`: restaura la base, marca `pending.to` para no
/// volver a ofrecerla, escribe el marker y lanza el instalador guardado.
/// `launch` recibe la ruta del instalador y devuelve si Windows lo arrancó.
pub fn rollback_with(
    dir: &Path,
    pending: &PendingUpdate,
    launch: impl FnOnce(&Path) -> bool,
) -> RollbackOutcome {
    log::error!(
        "boot_guard: la versión {} no arrancó ({} intentos) — regresando a {}",
        pending.to,
        pending.boots,
        pending.from
    );
    if pending.db_backup {
        match restore_database(dir) {
            Ok(true) => log::warn!("boot_guard: base restaurada a la copia previa a la actualización"),
            Ok(false) => log::warn!("boot_guard: no había copia de la base para restaurar"),
            Err(e) => log::error!("boot_guard: no se pudo restaurar la base: {e}"),
        }
    }
    let _ = write_skip(dir, &pending.to);
    let mut marker = RollbackMarker {
        at: iso8601_now(),
        failed_version: pending.to.clone(),
        previous_version: Some(pending.from.clone()),
        fail_count: pending.boots,
        rolled_back: false,
    };
    let installer = pending
        .installer
        .as_ref()
        .map(PathBuf::from)
        .filter(|p| p.exists());
    let Some(installer) = installer else {
        log::error!("boot_guard: no hay instalador de {} para regresar", pending.from);
        let _ = write_marker(dir, &marker);
        remove_pending(dir);
        return RollbackOutcome::NoInstaller;
    };
    if !launch(&installer) {
        log::error!("boot_guard: Windows no lanzó el instalador de {}", pending.from);
        let _ = write_marker(dir, &marker);
        return RollbackOutcome::LaunchFailed;
    }
    marker.rolled_back = true;
    let _ = write_marker(dir, &marker);
    remove_pending(dir);
    RollbackOutcome::Launched
}

/// Lanza el instalador NSIS guardado igual que el plugin updater:
/// ShellExecute (Windows pide permiso porque Tinta se instala para todos
/// los usuarios) con `/P /R /UPDATE` = barra de progreso, sin desinstalar
/// lo que hay (también al bajar de versión) y reabrir Tinta al terminar.
#[cfg(target_os = "windows")]
pub fn launch_installer(path: &Path) -> bool {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOW;

    fn wide(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }
    let verb = wide(OsStr::new("open"));
    let file = wide(path.as_os_str());
    let params = wide(OsStr::new("/P /R /UPDATE"));
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            params.as_ptr(),
            std::ptr::null(),
            SW_SHOW,
        )
    };
    // ShellExecute devuelve > 32 si arrancó el proceso.
    (result as isize) > 32
}

#[cfg(not(target_os = "windows"))]
pub fn launch_installer(_path: &Path) -> bool {
    log::warn!("boot_guard: la vuelta atrás sólo existe en Windows");
    false
}

/// ISO 8601 minimalista — evitamos meter `chrono` como dep nueva. El FE
/// parsea con `new Date(string)`.
fn iso8601_now() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (days, sec_of_day) = (now / 86_400, now % 86_400);
    let (hour, rest) = (sec_of_day / 3_600, sec_of_day % 3_600);
    let (min, sec) = (rest / 60, rest % 60);
    let (year, month, day) = days_to_ymd(days as i64);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}Z")
}

// Conversión epoch_day → (year, month, day). Algoritmo de Howard Hinnant.
fn days_to_ymd(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Directorio temporal propio por test: nunca toca los datos reales.
    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("tinta-boot-guard-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&p).unwrap();
            TempDir(p)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn fake_installer(dir: &Path, version: &str) -> PathBuf {
        store_installer_backup(dir, version, &vec![b'M'; MIN_INSTALLER_BYTES as usize]).unwrap()
    }

    fn write_db(dir: &Path, body: &str) {
        fs::write(dir.join("tinta.db"), body).unwrap();
        fs::write(dir.join("tinta.db-wal"), format!("{body}-wal")).unwrap();
    }

    #[test]
    fn sin_pending_es_arranque_normal_y_limpia_el_contador_viejo() {
        let t = TempDir::new();
        fs::write(t.0.join(LEGACY_COUNTER_FILE), "2").unwrap();
        assert_eq!(decide_boot(&t.0, "1.2.11"), BootDecision::Normal);
        assert!(!t.0.join(LEGACY_COUNTER_FILE).exists());
    }

    #[test]
    fn prepare_exige_el_instalador_de_la_version_actual() {
        let t = TempDir::new();
        let err = prepare(&t.0, "1.2.11", "1.2.12", true).unwrap_err();
        assert!(matches!(err, Error::NoInstallerBackup(v) if v == "1.2.11"));
        assert!(read_pending(&t.0).is_none());
    }

    #[test]
    fn la_version_nueva_queda_a_prueba_y_se_confirma() {
        let t = TempDir::new();
        fake_installer(&t.0, "1.2.11");
        write_db(&t.0, "antes");
        let p = prepare(&t.0, "1.2.11", "1.2.12", true).unwrap();
        assert!(p.db_backup && p.installer.is_some());

        match decide_boot(&t.0, "1.2.12") {
            BootDecision::Probation(p) => assert_eq!(p.boots, 1),
            other => panic!("esperaba Probation, got {other:?}"),
        }
        confirm_update(&t.0);
        assert_eq!(decide_boot(&t.0, "1.2.12"), BootDecision::Normal);
    }

    #[test]
    fn si_no_se_instalo_el_pending_se_descarta() {
        let t = TempDir::new();
        fake_installer(&t.0, "1.2.11");
        prepare(&t.0, "1.2.11", "1.2.12", true).unwrap();
        // Le dieron «No» al permiso de Windows: sigue corriendo 1.2.11.
        assert_eq!(decide_boot(&t.0, "1.2.11"), BootDecision::Normal);
        assert!(read_pending(&t.0).is_none());
    }

    #[test]
    fn tercer_arranque_sin_confirmar_regresa() {
        let t = TempDir::new();
        fake_installer(&t.0, "1.2.11");
        prepare(&t.0, "1.2.11", "1.2.12", true).unwrap();
        assert!(matches!(decide_boot(&t.0, "1.2.12"), BootDecision::Probation(_)));
        assert!(matches!(decide_boot(&t.0, "1.2.12"), BootDecision::Probation(_)));
        match decide_boot(&t.0, "1.2.12") {
            BootDecision::Rollback(p) => assert_eq!(p.boots, 3),
            other => panic!("esperaba Rollback, got {other:?}"),
        }
    }

    #[test]
    fn rollback_restaura_la_base_y_no_vuelve_a_ofrecer_la_version() {
        let t = TempDir::new();
        let installer = fake_installer(&t.0, "1.2.11");
        write_db(&t.0, "antes");
        let p = prepare(&t.0, "1.2.11", "1.2.12", true).unwrap();
        // La versión nueva migró / escribió la base y dejó un -shm.
        write_db(&t.0, "despues");
        fs::write(t.0.join("tinta.db-shm"), "shm-nuevo").unwrap();

        let mut launched = None;
        let outcome = rollback_with(&t.0, &p, |path| {
            launched = Some(path.to_path_buf());
            true
        });
        assert_eq!(outcome, RollbackOutcome::Launched);
        assert_eq!(launched.as_deref(), Some(installer.as_path()));
        assert_eq!(fs::read_to_string(t.0.join("tinta.db")).unwrap(), "antes");
        assert_eq!(fs::read_to_string(t.0.join("tinta.db-wal")).unwrap(), "antes-wal");
        assert!(!t.0.join("tinta.db-shm").exists(), "el -shm de la base nueva no debe quedar");
        assert_eq!(skipped_version(&t.0).as_deref(), Some("1.2.12"));
        let marker = read_marker_in(&t.0).expect("marker");
        assert!(marker.rolled_back);
        assert_eq!(marker.previous_version.as_deref(), Some("1.2.11"));
        assert!(read_pending(&t.0).is_none());
    }

    #[test]
    fn si_windows_no_lanza_el_instalador_se_reintenta_al_siguiente_arranque() {
        let t = TempDir::new();
        fake_installer(&t.0, "1.2.11");
        let p = prepare(&t.0, "1.2.11", "1.2.12", true).unwrap();
        assert_eq!(rollback_with(&t.0, &p, |_| false), RollbackOutcome::LaunchFailed);
        assert!(read_pending(&t.0).is_some(), "el pending se conserva para reintentar");
    }

    #[test]
    fn sin_instalador_deja_el_aviso_y_no_se_atora() {
        let t = TempDir::new();
        let p = prepare(&t.0, "1.2.11", "1.2.12", false).unwrap();
        assert_eq!(rollback_with(&t.0, &p, |_| true), RollbackOutcome::NoInstaller);
        assert!(read_marker_in(&t.0).is_some());
        assert!(read_pending(&t.0).is_none());
    }

    #[test]
    fn guardar_instalador_borra_los_viejos_y_rechaza_descargas_rotas() {
        let t = TempDir::new();
        let old = fake_installer(&t.0, "1.2.10");
        fs::write(backups_dir(&t.0).unwrap().join("Tinta-1.0.0-x64-setup.exe"), "x").unwrap();
        let new = fake_installer(&t.0, "1.2.11");
        assert!(!old.exists() && new.exists());
        assert!(!backups_dir(&t.0).unwrap().join("Tinta-1.0.0-x64-setup.exe").exists());
        assert!(matches!(
            store_installer_backup(&t.0, "1.2.12", b"MZ"),
            Err(Error::InstallerTooSmall(2))
        ));
    }

    #[test]
    fn marker_del_guard_anterior_se_descarta() {
        let t = TempDir::new();
        fs::write(
            t.0.join(ROLLBACK_MARKER_FILE),
            r#"{"at":"2026-07-01T00:00:00Z","failed_version":"1.0.3","fail_count":2,"rolled_back":false}"#,
        )
        .unwrap();
        assert!(read_marker_in(&t.0).is_none());
        assert!(!t.0.join(ROLLBACK_MARKER_FILE).exists());
    }

    #[test]
    fn days_to_ymd_known_dates() {
        assert_eq!(days_to_ymd(20_598), (2026, 5, 25));
        assert_eq!(days_to_ymd(0), (1970, 1, 1));
    }
}
