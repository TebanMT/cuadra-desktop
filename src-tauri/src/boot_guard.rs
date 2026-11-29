// Boot guard — actualización segura y vuelta atrás (ADR-005 §2.5, rehecho
// 28-nov-2026 y endurecido tras la auditoría del mismo día).
//
// El operador objetivo es no-técnico. Si una actualización rompe Tinta en
// la recepción, NADIE va a reinstalar a mano — el gym se queda sin sistema.
// La política:
//
//   1. En segundo plano se guardan en backups/ dos instaladores verificados
//      (firma ed25519 al bajarlos + sha256 al guardarlos): el de la versión
//      ACTUAL (a dónde se regresa) y el de la NUEVA (el que se instala).
//   2. Antes de instalar (`prepare`): con el sidecar apagado se copia la base
//      local (tinta.db + -wal + -shm) y se escribe `update-pending.json`
//      {from, to}. Rust lanza el instalador y revisa que Windows lo haya
//      arrancado; si dijeron «No» al permiso, se cancela y Tinta sigue.
//   3. Primer(os) arranque(s) de `to`: queda "a prueba" (ver
//      `probation_verdict`). Se confirma cuando la pantalla principal cargó
//      y el sidecar lleva STABLE_SECS arriba sin reiniciarse.
//   4. Si `to` no se confirma (sidecar que no levanta, se reinicia, pantalla
//      que no carga) o no se confirma en MAX_UNCONFIRMED_BOOTS arranques: se
//      intercambia la base por la copia (reversible), se reinstala `from` y
//      `to` ya no se vuelve a ofrecer (update-skip.json). Si Windows no da
//      permiso, la base nueva vuelve a su lugar y el operador elige entre
//      reintentar o seguir con la versión nueva.
//   5. Si el pending dice `to` pero corre otra versión, la instalación nunca
//      pasó: se descarta.
//
// NADA de esto corre fuera de la ventana "recién actualizado": cerrar la
// app rápido o un sidecar que tarda en un día normal nunca dispara una
// reinstalación ni toca la base.
//
// La lógica toma el directorio como parámetro para probarla en un temp dir
// sin tocar los datos reales de la app; los wrappers públicos resuelven el
// directorio real.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::secure_storage::APP_DIR_NAME;

const PENDING_FILE: &str = "update-pending.json";
const SKIP_FILE: &str = "update-skip.json";
const ROLLBACK_MARKER_FILE: &str = "auto-rollback-marker.json";
const LEGACY_COUNTER_FILE: &str = "boot-fail-count";
const INSTANCE_LOCK_FILE: &str = "tinta.lock";
const SIDECAR_LOG_FILE: &str = "sidecar.log";
const BACKUPS_SUBDIR: &str = "backups";
const DB_BACKUP_SUBDIR: &str = "db-antes-de-actualizar";
const DB_FILE: &str = "tinta.db";
const WAL_FILE: &str = "tinta.db-wal";
const SHM_FILE: &str = "tinta.db-shm";
const DB_FILES: [&str; 3] = [DB_FILE, WAL_FILE, SHM_FILE];
const RESTORE_SUFFIX: &str = ".restore";
const DISCARD_SUFFIX: &str = ".descartada";
const INSTALLER_PREFIX: &str = "Tinta-Setup-";
const HASH_SUFFIX: &str = ".sha256";
// Un instalador NSIS real pesa ~40 MB; menos de 1 MB es una descarga rota.
const MIN_INSTALLER_BYTES: u64 = 1024 * 1024;

/// Arranques de la versión nueva sin confirmar antes de regresar a la
/// anterior. 2 = se tolera un cierre/crash; al tercer arranque se regresa.
pub const MAX_UNCONFIRMED_BOOTS: u32 = 2;
/// La versión nueva se da por buena cuando la pantalla principal cargó y el
/// sidecar lleva este tiempo arriba sin reiniciarse.
pub const STABLE_SECS: u64 = 120;
/// Sin `sidecar_ready` en este tiempo desde el arranque → se regresa
/// (incluye una migración que se cae una y otra vez sin agotar los
/// reinicios rápidos del manager).
pub const NO_READY_DEADLINE_SECS: u64 = 600;
/// Sidecar listo pero la pantalla principal nunca reportó que cargó (bundle
/// roto, pantalla en blanco) en este tiempo → se regresa.
pub const NO_HEALTHY_DEADLINE_SECS: u64 = 180;
/// Reinicios del sidecar a prueba (a cualquier ritmo) antes de regresar.
pub const MAX_PROBATION_RESTARTS: u32 = 3;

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
    #[error("Tinta ya está abierta")]
    InstanceLocked,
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

fn remove_if_exists(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

fn with_suffix(dir: &Path, name: &str, suffix: &str) -> PathBuf {
    dir.join(format!("{name}{suffix}"))
}

// ---------------------------------------------------------------------------
// Una sola instancia
// ---------------------------------------------------------------------------

/// Candado de instancia única: sólo un proceso de Tinta por usuario de
/// Windows. Dos a la vez se matan el sidecar entre sí y, recién
/// actualizado, eso parecería una versión rota. `wait` cubre el reinicio
/// propio (el proceso nuevo arranca antes de que el viejo suelte el
/// candado). El candado lo suelta el sistema al terminar el proceso, aunque
/// sea por crash. Devuelve `InstanceLocked` sólo si otro proceso lo tiene.
pub fn acquire_instance_lock(dir: &Path, wait: Duration) -> Result<fs::File, Error> {
    let file = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(dir.join(INSTANCE_LOCK_FILE))?;
    let deadline = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(250));
            }
            Err(fs::TryLockError::WouldBlock) => return Err(Error::InstanceLocked),
            Err(fs::TryLockError::Error(e)) => return Err(e.into()),
        }
    }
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
    /// Instalador verificado de `from` (None fuera de Windows / dev, o si se
    /// instaló sin respaldo desde el aviso de versión incompatible).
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
    /// cuando esté sana, o regresar si no (ver `probation_verdict`).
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
        // No se instaló (Windows pidió permiso y le dieron «No», falló el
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

/// Prepara la instalación: exige el instalador de `from` (si
/// `require_installer`), copia la base y escribe el pending. El sidecar
/// debe estar apagado (la copia de la base tiene que ser consistente).
pub fn prepare(
    dir: &Path,
    from: &str,
    to: &str,
    require_installer: bool,
) -> Result<PendingUpdate, Error> {
    let installer = verified_installer(dir, from);
    if require_installer && installer.is_none() {
        return Err(Error::NoInstallerBackup(from.to_string()));
    }
    let db_backup = backup_database(dir)?;
    let pending = PendingUpdate {
        from: from.to_string(),
        to: to.to_string(),
        at: iso8601_now(),
        boots: 0,
        installer: installer.map(|p| p.to_string_lossy().into_owned()),
        db_backup,
    };
    write_pending(dir, &pending)?;
    Ok(pending)
}

/// Windows no lanzó el instalador de la versión nueva: no hay nada a prueba.
pub fn cancel_prepared(dir: &Path) {
    remove_pending(dir);
}

// ---------------------------------------------------------------------------
// Confirmación a prueba
// ---------------------------------------------------------------------------

/// Lo que se sabe de la versión a prueba desde que arrancó.
#[derive(Debug, Clone, Copy)]
pub struct ProbationClock {
    pub boot: Instant,
    /// Primer `sidecar_ready` (ya migró y escucha).
    pub first_ready: Option<Instant>,
    /// Desde cuándo está arriba sin reiniciarse (None = caído/reiniciando).
    pub up_since: Option<Instant>,
    pub restarts: u32,
    /// La pantalla principal cargó y el sidecar le respondió.
    pub fe_healthy: bool,
}

impl ProbationClock {
    pub fn new(now: Instant) -> Self {
        Self {
            boot: now,
            first_ready: None,
            up_since: None,
            restarts: 0,
            fe_healthy: false,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ProbationVerdict {
    Wait,
    Confirm,
    Rollback(&'static str),
}

/// Decide qué hacer con la versión a prueba. Función pura (se prueba con
/// instantes sintéticos); lib.rs la consulta cada pocos segundos.
pub fn probation_verdict(c: &ProbationClock, now: Instant) -> ProbationVerdict {
    if c.restarts >= MAX_PROBATION_RESTARTS {
        return ProbationVerdict::Rollback("el sidecar se reinició varias veces");
    }
    let Some(first_ready) = c.first_ready else {
        if now.saturating_duration_since(c.boot) >= Duration::from_secs(NO_READY_DEADLINE_SECS) {
            return ProbationVerdict::Rollback("el sidecar no arrancó a tiempo");
        }
        return ProbationVerdict::Wait;
    };
    if !c.fe_healthy {
        if now.saturating_duration_since(first_ready) >= Duration::from_secs(NO_HEALTHY_DEADLINE_SECS) {
            return ProbationVerdict::Rollback("la pantalla principal no cargó");
        }
        return ProbationVerdict::Wait;
    }
    match c.up_since {
        Some(up) if now.saturating_duration_since(up) >= Duration::from_secs(STABLE_SECS) => {
            ProbationVerdict::Confirm
        }
        _ => ProbationVerdict::Wait,
    }
}

// ---------------------------------------------------------------------------
// Instaladores guardados (versión actual y nueva)
// ---------------------------------------------------------------------------

pub fn installer_path(dir: &Path, version: &str) -> Result<PathBuf, Error> {
    Ok(backups_dir(dir)?.join(format!("{INSTALLER_PREFIX}{version}.exe")))
}

fn hash_path(installer: &Path) -> PathBuf {
    let mut s = installer.as_os_str().to_os_string();
    s.push(HASH_SUFFIX);
    PathBuf::from(s)
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex_lower(&Sha256::digest(bytes))
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_lower(&hasher.finalize()))
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Instalador guardado de `version`, sólo si está completo y su sha256
/// coincide con el que se anotó al guardarlo (ya verificado por firma).
pub fn verified_installer(dir: &Path, version: &str) -> Option<PathBuf> {
    let path = installer_path(dir, version).ok()?;
    let len = fs::metadata(&path).ok()?.len();
    if len < MIN_INSTALLER_BYTES {
        return None;
    }
    let expected = fs::read_to_string(hash_path(&path)).ok()?;
    let actual = sha256_file(&path).ok()?;
    (expected.trim() == actual).then_some(path)
}

pub fn has_installer(dir: &Path, version: &str) -> bool {
    verified_installer(dir, version).is_some()
}

/// Guarda el instalador ya verificado (firma ed25519) de `version` con su
/// sha256 y borra los que ya no hacen falta. Nunca borra los de `keep` ni
/// los de una actualización a prueba (from y to).
pub fn store_installer(dir: &Path, version: &str, bytes: &[u8], keep: &[&str]) -> Result<PathBuf, Error> {
    if (bytes.len() as u64) < MIN_INSTALLER_BYTES {
        return Err(Error::InstallerTooSmall(bytes.len() as u64));
    }
    let dest = installer_path(dir, version)?;
    let hash = hash_path(&dest);
    // Primero el hash viejo fuera: un .exe nuevo con el hash anterior no
    // debe pasar por verificado si algo falla a medias.
    remove_if_exists(&hash)?;
    let tmp = with_suffix(&backups_dir(dir)?, &format!("{INSTALLER_PREFIX}{version}.exe"), ".part");
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, &dest)?;
    let tmp_hash = with_suffix(&backups_dir(dir)?, &format!("{INSTALLER_PREFIX}{version}.exe{HASH_SUFFIX}"), ".part");
    fs::write(&tmp_hash, sha256_hex(bytes))?;
    fs::rename(&tmp_hash, &hash)?;

    let mut keep: Vec<String> = keep.iter().map(|s| s.to_string()).collect();
    keep.push(version.to_string());
    prune_installers(dir, &keep)?;
    Ok(dest)
}

fn prune_installers(dir: &Path, keep: &[String]) -> Result<(), Error> {
    let mut keep = keep.to_vec();
    if let Some(p) = read_pending(dir) {
        keep.push(p.from);
        keep.push(p.to);
    }
    for entry in fs::read_dir(backups_dir(dir)?)?.flatten() {
        let name = entry.file_name();
        let lossy = name.to_string_lossy();
        let stale = match lossy.strip_prefix(INSTALLER_PREFIX) {
            // "1.2.11.exe", "1.2.11.exe.sha256", "1.2.11.exe.part"…
            Some(rest) => {
                let version = rest.split(".exe").next().unwrap_or(rest);
                !keep.iter().any(|k| k == version)
            }
            // Restos del guard anterior (MSI que nunca se usaron).
            None => lossy.ends_with(".msi") || lossy.ends_with("-x64-setup.exe"),
        };
        if stale {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Copia de la base
// ---------------------------------------------------------------------------

fn db_backup_dir(dir: &Path) -> Result<PathBuf, Error> {
    Ok(backups_dir(dir)?.join(DB_BACKUP_SUBDIR))
}

/// Copia tinta.db (+ -wal/-shm) a backups/. Reemplaza la copia anterior sólo
/// cuando la nueva quedó completa. Devuelve false si no hay base todavía
/// (instalación nueva).
pub fn backup_database(dir: &Path) -> Result<bool, Error> {
    if !dir.join(DB_FILE).exists() {
        return Ok(false);
    }
    let dest = db_backup_dir(dir)?;
    let tmp = with_suffix(&backups_dir(dir)?, DB_BACKUP_SUBDIR, ".part");
    if tmp.exists() {
        fs::remove_dir_all(&tmp)?;
    }
    fs::create_dir_all(&tmp)?;
    for name in DB_FILES {
        let src = dir.join(name);
        if src.exists() {
            fs::copy(&src, tmp.join(name))?;
        }
    }
    if dest.exists() {
        fs::remove_dir_all(&dest)?;
    }
    fs::rename(&tmp, &dest)?;
    Ok(true)
}

/// Pone la copia previa a la actualización en lugar de la base actual, de
/// forma reversible: la base actual queda como `*.descartada` (para
/// `undo_db_swap` o para soporte). Si algo falla, todo regresa como estaba y
/// devuelve error — nunca deja una base a medias. El -shm no se restaura:
/// SQLite lo reconstruye al abrir.
pub fn swap_in_db_backup(dir: &Path) -> Result<bool, Error> {
    let src = db_backup_dir(dir)?;
    if !src.join(DB_FILE).exists() {
        return Ok(false);
    }
    let restorable = [DB_FILE, WAL_FILE];
    let cleanup_restore = || {
        for name in restorable {
            let _ = fs::remove_file(with_suffix(dir, name, RESTORE_SUFFIX));
        }
    };

    // 1. Copias a nombres temporales: si falla, no se tocó nada.
    for name in restorable {
        let from = src.join(name);
        let to = with_suffix(dir, name, RESTORE_SUFFIX);
        let res = if from.exists() {
            fs::copy(&from, &to).map(|_| ())
        } else {
            remove_if_exists(&to)
        };
        if let Err(e) = res {
            cleanup_restore();
            return Err(e.into());
        }
    }
    // 2. Fuera los descartes de un intento anterior.
    for name in DB_FILES {
        if let Err(e) = remove_if_exists(&with_suffix(dir, name, DISCARD_SUFFIX)) {
            cleanup_restore();
            return Err(e.into());
        }
    }
    // 3. La base actual se aparta (renombrar falla si algo la tiene abierta).
    let mut moved: Vec<&str> = Vec::new();
    for name in DB_FILES {
        let live = dir.join(name);
        if !live.exists() {
            continue;
        }
        if let Err(e) = fs::rename(&live, with_suffix(dir, name, DISCARD_SUFFIX)) {
            for m in moved.iter().rev() {
                let _ = fs::rename(with_suffix(dir, m, DISCARD_SUFFIX), dir.join(m));
            }
            cleanup_restore();
            return Err(e.into());
        }
        moved.push(name);
    }
    // 4. La copia entra en su lugar.
    let mut placed: Vec<&str> = Vec::new();
    for name in restorable {
        let staged = with_suffix(dir, name, RESTORE_SUFFIX);
        if !staged.exists() {
            continue;
        }
        if let Err(e) = fs::rename(&staged, dir.join(name)) {
            for p in &placed {
                let _ = fs::remove_file(dir.join(p));
            }
            for m in moved.iter().rev() {
                let _ = fs::rename(with_suffix(dir, m, DISCARD_SUFFIX), dir.join(m));
            }
            cleanup_restore();
            return Err(e.into());
        }
        placed.push(name);
    }
    Ok(true)
}

/// Deshace `swap_in_db_backup`: la base de la versión nueva vuelve a su
/// lugar (Windows no dio permiso para reinstalar la anterior).
pub fn undo_db_swap(dir: &Path) -> Result<(), Error> {
    if !with_suffix(dir, DB_FILE, DISCARD_SUFFIX).exists() {
        return Err(Error::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "no está la base apartada",
        )));
    }
    for name in DB_FILES {
        remove_if_exists(&dir.join(name))?;
    }
    for name in DB_FILES {
        let discarded = with_suffix(dir, name, DISCARD_SUFFIX);
        if discarded.exists() {
            fs::rename(&discarded, dir.join(name))?;
        }
    }
    Ok(())
}

/// Guarda el log del sidecar de la versión que falló: la anterior lo
/// trunca al arrancar y soporte se quedaría sin evidencia.
pub fn keep_sidecar_log(dir: &Path, failed_version: &str) {
    let src = dir.join(SIDECAR_LOG_FILE);
    if let Ok(backups) = backups_dir(dir) {
        let _ = fs::copy(&src, backups.join(format!("sidecar-{failed_version}.log")));
    }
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
    /// true = se reinstaló la anterior; false = se siguió con la nueva
    /// (sin instalador, sin permiso o sin poder restaurar la base).
    pub rolled_back: bool,
    /// Por qué no se confirmó la versión nueva (para soporte).
    #[serde(default)]
    pub reason: Option<String>,
}

fn write_marker(dir: &Path, marker: &RollbackMarker) -> Result<(), Error> {
    fs::write(
        dir.join(ROLLBACK_MARKER_FILE),
        serde_json::to_string_pretty(marker)?,
    )?;
    Ok(())
}

fn marker_for(pending: &PendingUpdate, reason: &str, rolled_back: bool) -> RollbackMarker {
    RollbackMarker {
        at: iso8601_now(),
        failed_version: pending.to.clone(),
        previous_version: Some(pending.from.clone()),
        fail_count: pending.boots,
        rolled_back,
        reason: Some(reason.to_string()),
    }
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

/// Resultado de `rollback_with`.
#[derive(Debug, PartialEq, Eq)]
pub enum RollbackOutcome {
    /// Se lanzó el instalador de la versión anterior: salir del proceso.
    Launched,
    /// No hay instalador verificado de la anterior: la base NO se tocó, se
    /// sigue con la versión nueva y el marker pide llamar a soporte.
    NoInstaller,
    /// No se pudo poner la copia de la base (archivo tomado, disco): nada
    /// cambió y NO se lanzó el instalador. El pending se conserva.
    RestoreFailed,
    /// Windows no lanzó el instalador (le dieron «No» al permiso). La base
    /// de la versión nueva regresó a su lugar si `db_back_to_new`. El pending
    /// se conserva.
    LaunchFailed { db_back_to_new: bool },
}

/// Intenta regresar a `pending.from`: aparta la base actual y pone la copia,
/// lanza el instalador guardado y, sólo si Windows lo arrancó, marca
/// `pending.to` para no volver a ofrecerla. `launch` recibe la ruta del
/// instalador y devuelve si Windows lo arrancó.
pub fn rollback_with(
    dir: &Path,
    pending: &PendingUpdate,
    reason: &str,
    launch: impl FnOnce(&Path) -> bool,
) -> RollbackOutcome {
    log::error!(
        "boot_guard: la versión {} no se confirmó ({reason}; {} arranques) — regresando a {}",
        pending.to,
        pending.boots,
        pending.from
    );
    let Some(installer) = verified_installer(dir, &pending.from) else {
        log::error!("boot_guard: no hay instalador verificado de {} para regresar", pending.from);
        keep_new_version(dir, pending, reason);
        return RollbackOutcome::NoInstaller;
    };
    let swapped = if pending.db_backup {
        match swap_in_db_backup(dir) {
            Ok(swapped) => swapped,
            Err(e) => {
                log::error!("boot_guard: no se pudo poner la copia de la base: {e}");
                return RollbackOutcome::RestoreFailed;
            }
        }
    } else {
        false
    };
    if !launch(&installer) {
        log::error!("boot_guard: Windows no lanzó el instalador de {}", pending.from);
        let db_back_to_new = !swapped
            || match undo_db_swap(dir) {
                Ok(()) => true,
                Err(e) => {
                    log::error!("boot_guard: no se pudo regresar la base de la versión nueva: {e}");
                    false
                }
            };
        return RollbackOutcome::LaunchFailed { db_back_to_new };
    }
    let _ = write_skip(dir, &pending.to);
    let _ = write_marker(dir, &marker_for(pending, reason, true));
    remove_pending(dir);
    RollbackOutcome::Launched
}

/// No se pudo (o el operador eligió no) regresar: se sigue con la versión
/// nueva, ya fuera de prueba, y el FE avisa que llamen a soporte.
pub fn keep_new_version(dir: &Path, pending: &PendingUpdate, reason: &str) {
    let _ = write_marker(dir, &marker_for(pending, reason, false));
    remove_pending(dir);
}

/// Lanza el instalador NSIS guardado igual que el plugin updater: con
/// ShellExecute (Windows pide permiso porque Tinta se instala para todos
/// los usuarios) con `/P /R /UPDATE` = barra de progreso, sin desinstalar
/// lo que hay (también al bajar de versión) y reabrir Tinta al terminar.
/// ShellExecute regresa cuando el operador ya contestó el permiso.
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
    log::warn!("boot_guard: el instalador sólo se lanza en Windows");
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
        store_installer(dir, version, &vec![b'M'; MIN_INSTALLER_BYTES as usize], &[]).unwrap()
    }

    fn write_db(dir: &Path, body: &str) {
        fs::write(dir.join(DB_FILE), body).unwrap();
        fs::write(dir.join(WAL_FILE), format!("{body}-wal")).unwrap();
    }

    fn read(dir: &Path, name: &str) -> String {
        fs::read_to_string(dir.join(name)).unwrap()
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
    fn rollback_pone_la_copia_de_la_base_y_no_vuelve_a_ofrecer_la_version() {
        let t = TempDir::new();
        let installer = fake_installer(&t.0, "1.2.11");
        write_db(&t.0, "antes");
        let p = prepare(&t.0, "1.2.11", "1.2.12", true).unwrap();
        // La versión nueva migró / escribió la base y dejó un -shm.
        write_db(&t.0, "despues");
        fs::write(t.0.join(SHM_FILE), "shm-nuevo").unwrap();

        let mut launched = None;
        let outcome = rollback_with(&t.0, &p, "prueba", |path| {
            launched = Some(path.to_path_buf());
            true
        });
        assert_eq!(outcome, RollbackOutcome::Launched);
        assert_eq!(launched.as_deref(), Some(installer.as_path()));
        assert_eq!(read(&t.0, DB_FILE), "antes");
        assert_eq!(read(&t.0, WAL_FILE), "antes-wal");
        assert!(!t.0.join(SHM_FILE).exists(), "el -shm de la base nueva no debe quedar");
        // La base de la versión nueva queda apartada para soporte.
        assert_eq!(read(&t.0, "tinta.db.descartada"), "despues");
        assert_eq!(skipped_version(&t.0).as_deref(), Some("1.2.12"));
        let marker = read_marker_in(&t.0).expect("marker");
        assert!(marker.rolled_back);
        assert_eq!(marker.previous_version.as_deref(), Some("1.2.11"));
        assert_eq!(marker.reason.as_deref(), Some("prueba"));
        assert!(read_pending(&t.0).is_none());
    }

    #[test]
    fn si_windows_no_da_permiso_la_base_nueva_regresa_y_se_puede_reintentar() {
        let t = TempDir::new();
        fake_installer(&t.0, "1.2.11");
        write_db(&t.0, "antes");
        let p = prepare(&t.0, "1.2.11", "1.2.12", true).unwrap();
        write_db(&t.0, "despues");

        assert_eq!(
            rollback_with(&t.0, &p, "prueba", |_| false),
            RollbackOutcome::LaunchFailed { db_back_to_new: true }
        );
        assert_eq!(read(&t.0, DB_FILE), "despues", "la base de la versión nueva vuelve intacta");
        assert_eq!(read(&t.0, WAL_FILE), "despues-wal");
        assert!(read_pending(&t.0).is_some(), "el pending se conserva para reintentar");
        assert!(skipped_version(&t.0).is_none());

        // Segundo intento: ahora sí da permiso.
        assert_eq!(rollback_with(&t.0, &p, "prueba", |_| true), RollbackOutcome::Launched);
        assert_eq!(read(&t.0, DB_FILE), "antes");
    }

    #[test]
    fn seguir_con_la_version_nueva_cierra_la_prueba_sin_saltarla() {
        let t = TempDir::new();
        fake_installer(&t.0, "1.2.11");
        let p = prepare(&t.0, "1.2.11", "1.2.12", true).unwrap();
        keep_new_version(&t.0, &p, "sin permiso");
        assert!(read_pending(&t.0).is_none());
        assert!(skipped_version(&t.0).is_none());
        let marker = read_marker_in(&t.0).expect("marker");
        assert!(!marker.rolled_back);
        assert_eq!(decide_boot(&t.0, "1.2.12"), BootDecision::Normal);
    }

    #[test]
    fn si_no_se_puede_poner_la_copia_no_se_toca_nada_ni_se_lanza_el_instalador() {
        let t = TempDir::new();
        fake_installer(&t.0, "1.2.11");
        write_db(&t.0, "antes");
        let p = prepare(&t.0, "1.2.11", "1.2.12", true).unwrap();
        write_db(&t.0, "despues");
        // Un descarte que no se puede borrar (directorio no vacío) hace fallar
        // el intercambio antes de mover nada.
        let stuck = t.0.join("tinta.db-wal.descartada");
        fs::create_dir_all(stuck.join("x")).unwrap();

        let mut launched = false;
        let outcome = rollback_with(&t.0, &p, "prueba", |_| {
            launched = true;
            true
        });
        assert_eq!(outcome, RollbackOutcome::RestoreFailed);
        assert!(!launched, "sin la base restaurada no se reinstala la anterior");
        assert_eq!(read(&t.0, DB_FILE), "despues");
        assert_eq!(read(&t.0, WAL_FILE), "despues-wal");
        assert!(!t.0.join("tinta.db.restore").exists());
        assert!(read_pending(&t.0).is_some());
    }

    #[test]
    fn sin_instalador_no_toca_la_base_y_deja_el_aviso() {
        let t = TempDir::new();
        write_db(&t.0, "antes");
        let p = prepare(&t.0, "1.2.11", "1.2.12", false).unwrap();
        write_db(&t.0, "despues");
        assert_eq!(rollback_with(&t.0, &p, "prueba", |_| true), RollbackOutcome::NoInstaller);
        assert_eq!(read(&t.0, DB_FILE), "despues");
        let marker = read_marker_in(&t.0).expect("marker");
        assert!(!marker.rolled_back);
        assert!(read_pending(&t.0).is_none());
    }

    #[test]
    fn un_instalador_alterado_no_cuenta_como_respaldo() {
        let t = TempDir::new();
        let path = fake_installer(&t.0, "1.2.11");
        assert!(has_installer(&t.0, "1.2.11"));
        let mut bytes = fs::read(&path).unwrap();
        bytes[10] = b'X';
        fs::write(&path, bytes).unwrap();
        assert!(!has_installer(&t.0, "1.2.11"));
        // Sin hash tampoco.
        fake_installer(&t.0, "1.2.11");
        fs::remove_file(hash_path(&path)).unwrap();
        assert!(!has_installer(&t.0, "1.2.11"));
    }

    #[test]
    fn guardar_instalador_conserva_los_necesarios_y_rechaza_descargas_rotas() {
        let t = TempDir::new();
        let viejo = fake_installer(&t.0, "1.2.9");
        fs::write(backups_dir(&t.0).unwrap().join("Tinta-1.0.0-x64-setup.exe"), "x").unwrap();
        let actual = store_installer(&t.0, "1.2.10", &vec![b'M'; MIN_INSTALLER_BYTES as usize], &[]).unwrap();
        let nueva = store_installer(&t.0, "1.2.11", &vec![b'M'; MIN_INSTALLER_BYTES as usize], &["1.2.10"]).unwrap();
        assert!(!viejo.exists() && !hash_path(&viejo).exists());
        assert!(actual.exists() && nueva.exists());
        assert!(!backups_dir(&t.0).unwrap().join("Tinta-1.0.0-x64-setup.exe").exists());
        assert!(matches!(
            store_installer(&t.0, "1.2.12", b"MZ", &[]),
            Err(Error::InstallerTooSmall(2))
        ));
    }

    #[test]
    fn nunca_borra_el_instalador_de_una_actualizacion_a_prueba() {
        let t = TempDir::new();
        let from = fake_installer(&t.0, "1.2.11");
        prepare(&t.0, "1.2.11", "1.2.12", true).unwrap();
        // Durante la prueba aparece un hotfix y se baja (sin pedir conservar nada).
        store_installer(&t.0, "1.2.13", &vec![b'M'; MIN_INSTALLER_BYTES as usize], &[]).unwrap();
        assert!(from.exists(), "el respaldo de la vuelta atrás no se toca");
        assert!(has_installer(&t.0, "1.2.11"));
    }

    #[test]
    fn la_copia_de_la_base_reemplaza_la_anterior_solo_completa() {
        let t = TempDir::new();
        assert!(!backup_database(&t.0).unwrap(), "sin base no hay copia");
        write_db(&t.0, "uno");
        assert!(backup_database(&t.0).unwrap());
        write_db(&t.0, "dos");
        assert!(backup_database(&t.0).unwrap());
        let backup = db_backup_dir(&t.0).unwrap();
        assert_eq!(read(&backup, DB_FILE), "dos");
        assert!(!with_suffix(&backups_dir(&t.0).unwrap(), DB_BACKUP_SUBDIR, ".part").exists());
    }

    #[test]
    fn una_sola_instancia_y_el_candado_se_suelta_al_cerrar() {
        let t = TempDir::new();
        let first = acquire_instance_lock(&t.0, Duration::ZERO).unwrap();
        assert!(matches!(
            acquire_instance_lock(&t.0, Duration::ZERO),
            Err(Error::InstanceLocked)
        ));
        drop(first);
        assert!(acquire_instance_lock(&t.0, Duration::ZERO).is_ok());
    }

    #[test]
    fn la_prueba_confirma_solo_con_pantalla_cargada_y_sidecar_estable() {
        let t0 = Instant::now();
        let s = |n: u64| t0 + Duration::from_secs(n);
        let mut c = ProbationClock::new(t0);
        assert_eq!(probation_verdict(&c, s(30)), ProbationVerdict::Wait);

        c.first_ready = Some(s(20));
        c.up_since = Some(s(20));
        // Sidecar arriba mucho rato, pero la pantalla no ha reportado.
        assert_eq!(probation_verdict(&c, s(150)), ProbationVerdict::Wait);
        c.fe_healthy = true;
        assert_eq!(probation_verdict(&c, s(100)), ProbationVerdict::Wait);
        assert_eq!(probation_verdict(&c, s(20 + STABLE_SECS)), ProbationVerdict::Confirm);

        // Si el sidecar se reinició, el tiempo estable vuelve a contar.
        c.restarts = 1;
        c.up_since = Some(s(200));
        assert_eq!(probation_verdict(&c, s(250)), ProbationVerdict::Wait);
        c.up_since = None;
        assert_eq!(probation_verdict(&c, s(1000)), ProbationVerdict::Wait);
    }

    #[test]
    fn la_prueba_regresa_si_no_levanta_no_carga_o_se_reinicia() {
        let t0 = Instant::now();
        let s = |n: u64| t0 + Duration::from_secs(n);
        let c = ProbationClock::new(t0);
        assert!(matches!(
            probation_verdict(&c, s(NO_READY_DEADLINE_SECS)),
            ProbationVerdict::Rollback(_)
        ));

        let mut c = ProbationClock::new(t0);
        c.first_ready = Some(s(10));
        c.up_since = Some(s(10));
        assert!(matches!(
            probation_verdict(&c, s(10 + NO_HEALTHY_DEADLINE_SECS)),
            ProbationVerdict::Rollback(_)
        ));

        let mut c = ProbationClock::new(t0);
        c.restarts = MAX_PROBATION_RESTARTS;
        assert!(matches!(probation_verdict(&c, s(1)), ProbationVerdict::Rollback(_)));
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
