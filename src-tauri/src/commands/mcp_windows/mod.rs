//! Desktop-only installation. The manual CMD and PowerShell installers use
//! the same per-user directory, lock and plain-text version marker.
mod archive;
mod release;
mod transaction;

use std::{fs, path::Path};
use transaction::{EXE, MARKER};

pub(crate) fn recover_if_needed(bin: &Path) -> Result<(), String> {
    if bin.join(".dbx-mcp-pending").try_exists().map_err(|e| e.to_string())? {
        let _lock = transaction::acquire(bin)?;
    }
    Ok(())
}

#[cfg(test)]
use transaction::acquire;
#[cfg(windows)]
pub(super) use transaction::acquire_for_action;

#[cfg(windows)]
pub(crate) fn architecture() -> Result<&'static str, String> {
    use windows_sys::Win32::System::SystemInformation::{
        GetNativeSystemInfo, PROCESSOR_ARCHITECTURE_AMD64, PROCESSOR_ARCHITECTURE_ARM64, SYSTEM_INFO,
    };
    use windows_sys::Win32::{
        Foundation::HANDLE,
        System::{
            LibraryLoader::{GetModuleHandleW, GetProcAddress},
            SystemInformation::{IMAGE_FILE_MACHINE_AMD64, IMAGE_FILE_MACHINE_ARM64},
            Threading::GetCurrentProcess,
        },
    };
    // Under x64 emulation GetNativeSystemInfo may report AMD64 on ARM64.
    // Resolve IsWow64Process2 dynamically to keep Windows 7 loadable.
    type IsWow64Process2 = unsafe extern "system" fn(HANDLE, *mut u16, *mut u16) -> i32;
    // SAFETY: kernel32 remains loaded for the process lifetime, the symbol
    // has the documented ABI, and both output pointers refer to writable words.
    unsafe {
        let module = GetModuleHandleW(windows_sys::w!("kernel32.dll"));
        if !module.is_null() {
            if let Some(address) = GetProcAddress(module, c"IsWow64Process2".as_ptr().cast()) {
                let query = std::mem::transmute::<unsafe extern "system" fn() -> isize, IsWow64Process2>(address);
                let (mut process, mut native) = (0, 0);
                if query(GetCurrentProcess(), &mut process, &mut native) != 0 {
                    return match native {
                        IMAGE_FILE_MACHINE_ARM64 => Ok("win32-arm64"),
                        IMAGE_FILE_MACHINE_AMD64 => Ok("win32-x64"),
                        _ => Err("DBX MCP requires Windows x64 or ARM64.".into()),
                    };
                }
            }
        }
    }
    let mut info = SYSTEM_INFO::default();
    // SAFETY: GetNativeSystemInfo fills a writable SYSTEM_INFO including its architecture union.
    let arch = unsafe {
        GetNativeSystemInfo(&mut info);
        info.Anonymous.Anonymous.wProcessorArchitecture
    };
    match arch {
        PROCESSOR_ARCHITECTURE_AMD64 => Ok("win32-x64"),
        PROCESSOR_ARCHITECTURE_ARM64 => Ok("win32-arm64"),
        _ => Err("DBX MCP requires Windows x64 or ARM64.".into()),
    }
}

#[cfg(windows)]
fn ensure_user_path(bin: &Path) -> std::io::Result<()> {
    use winreg::{
        enums::{HKEY_CURRENT_USER, REG_EXPAND_SZ, REG_SZ},
        types::{FromRegValue, ToRegValue},
        RegKey,
    };
    let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey("Environment")?;
    let (raw, kind) = match key.get_raw_value("Path") {
        Ok(v) if matches!(v.vtype, REG_EXPAND_SZ | REG_SZ) => (String::from_reg_value(&v)?, v.vtype),
        Ok(_) => return Err(std::io::Error::other("Unknown PATH registry type")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (String::new(), REG_EXPAND_SZ),
        Err(e) => return Err(e),
    };
    let path = bin
        .to_str()
        .filter(|p| !p.contains([';', '%']))
        .ok_or_else(|| std::io::Error::other("Unsupported PATH entry"))?;
    if raw.split(';').any(|p| {
        let p = p.trim().trim_matches('"').trim_end_matches('\\');
        p.eq_ignore_ascii_case(path) || (kind == REG_EXPAND_SZ && p.eq_ignore_ascii_case(r"%USERPROFILE%\.dbx\bin"))
    }) {
        return Ok(());
    }
    let mut entry = if raw.is_empty() { path.to_owned() } else { format!("{path};{raw}") }.to_reg_value();
    entry.vtype = kind;
    key.set_raw_value("Path", &entry)?;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
    };
    let label: Vec<u16> = "Environment\0".encode_utf16().collect();
    // SAFETY: label is NUL terminated and valid for the synchronous call.
    unsafe {
        SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0,
            label.as_ptr() as isize,
            SMTO_ABORTIFHUNG,
            1000,
            std::ptr::null_mut(),
        );
    }
    Ok(())
}

#[cfg(windows)]
pub(super) fn install(target: Option<&str>) -> Result<String, String> {
    let home = super::home_directory().filter(|p| p.is_absolute()).ok_or("Cannot resolve USERPROFILE")?;
    let bin = super::standalone_bin_directory(&home);
    let client = release::client()?;
    let mut message = install_in(
        &bin,
        architecture()?,
        target,
        &|url, limit| tauri::async_runtime::block_on(release::fetch(&client, url, limit)),
        super::binary_version,
    )?;
    if ensure_user_path(&bin).is_err() {
        message.push_str(" Could not update user PATH. Use the absolute MCP path.");
    }
    Ok(message)
}

fn install_in(
    bin: &Path,
    platform: &str,
    requested: Option<&str>,
    get: &release::Fetch<'_>,
    probe: impl Fn(&Path) -> Option<String>,
) -> Result<String, String> {
    let target = release::target(platform, requested, get)?;
    transaction::validate_directory(bin)?;
    fs::create_dir_all(bin).map_err(|e| format!("Create MCP directory: {e}"))?;
    let _lock = transaction::acquire_for_action(bin, &probe)?;
    let exe = bin.join(EXE);
    let installed = exe.try_exists().map_err(|e| e.to_string())?;
    if installed {
        let reported = probe(&exe).and_then(|s| release::version(&s).ok());
        let current = reported
            .clone()
            .or_else(|| fs::read_to_string(bin.join(MARKER)).ok().and_then(|s| release::version(s.trim()).ok()))
            .ok_or("Cannot verify existing MCP version. Check the executable and version marker before retrying.")?;
        if current > target {
            if reported.is_none() {
                return Err(format!(
                    "Cannot verify MCP --version. The marker indicates {current}; refusing to downgrade to {target}."
                ));
            }
            return Ok(format!("Keeping newer DBX MCP {current} (requested {target})."));
        }
        if current == target && reported.is_some() {
            transaction::reconcile_marker(bin, &target.to_string())?;
            return Ok(format!("DBX MCP {target} is already installed."));
        }
    }
    let bytes = release::binary(platform, &target, get)
        .map_err(|e| format!("Download/verify MCP {target} ({platform}): {e}"))?;
    // Match the legacy cleanup rule for abandoned staging directories.
    let stage = tempfile::Builder::new()
        .prefix(&format!(".dbx-mcp-install.{}", uuid::Uuid::new_v4().simple()))
        .rand_bytes(0)
        .tempdir_in(bin)
        .map_err(|e| format!("Stage MCP: {e}"))?;
    fs::write(stage.path().join(EXE), bytes).map_err(|e| format!("Stage MCP executable: {e}"))?;
    fs::write(stage.path().join(MARKER), format!("{target}\n")).map_err(|e| format!("Stage MCP marker: {e}"))?;
    transaction::publish(bin, stage.path(), |path| {
        let actual =
            probe(path).ok_or_else(|| format!("Cannot run MCP {target} --version. Check application permissions."))?;
        if actual != target.to_string() {
            return Err(format!("MCP version mismatch: expected {target}, received {actual}."));
        }
        Ok(())
    })?;
    let action = if installed { "Updated" } else { "Installed" };
    Ok(format!("{action} native DBX MCP {target} at {}", exe.display()))
}

#[cfg(test)]
mod tests;
