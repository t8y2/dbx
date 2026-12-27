//! Signed updates for the system-managed DBX package. The manifest binds
//! package name, architecture, version, byte count and SHA-256 together.
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

type Result<T> = std::result::Result<T, String>;
const MAX_SIZE: u64 = 512 * 1024 * 1024;
const MAX_FEED: usize = 128 * 1024;
const PACKAGE: &str = "dbx-kylin";
pub const EXE: &str = "/usr/lib/dbx-kylin/bin/dbx-desktop";
const RELEASES: &str = "https://github.com/t8y2/dbx/releases";
const ARCH: &str = if cfg!(target_arch = "aarch64") { "arm64" } else { "amd64" };

pub fn running_version() -> &'static str {
    crate::render::BUILD_TAG
}

fn public_key() -> Result<PublicKey> {
    let config: Value = serde_json::from_str(include_str!("../../../../src-tauri/tauri.conf.json")).map_err(err)?;
    decode_key(config["plugins"]["updater"]["pubkey"].as_str().ok_or("缺少更新公钥")?)
}

fn decode_key(key: &str) -> Result<PublicKey> {
    PublicKey::decode(&decode(key)?).map_err(err)
}
fn decode(text: &str) -> Result<String> {
    String::from_utf8(STANDARD.decode(text.trim()).map_err(err)?).map_err(err)
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn version(text: &str) -> Result<[u32; 4]> {
    let (base, revision) = text.split_once('-').map_or((text, "0"), |(s, r)| (s, r));
    let parts: Vec<_> = base.split('.').chain([revision]).collect();
    let mut numbers = [0u32; 4];
    if parts.len() != 4 || text.ends_with("-0") || revision.contains('.') {
        return Err("无效 DEB 版本".into());
    }
    for (output, part) in numbers.iter_mut().zip(parts) {
        *output = part.parse().map_err(err)?;
        if output.to_string() != part {
            return Err("无效 DEB 版本".into());
        }
    }
    Ok(numbers)
}

// Only the installed side may be a beta. The shell reports SemVer while
// dpkg-query returns a tilde, both sorting below the same stable version.
fn is_upgrade(stable: &str, installed: &str) -> Result<bool> {
    let target = version(stable)?;
    let Some((base, build)) = installed.split_once("-beta.").or_else(|| installed.split_once("~beta.")) else {
        return Ok(target > version(installed)?);
    };
    let (date, sequence) = build.split_once('.').ok_or("无效 Beta 版本")?;
    if base.contains('-')
        || date.len() != 8
        || sequence.is_empty()
        || !date.bytes().chain(sequence.bytes()).all(|c| c.is_ascii_digit())
    {
        return Err("无效 Beta 版本".into());
    }
    Ok(target >= version(base)?)
}

#[derive(Clone)]
pub struct Offer {
    envelope: Vec<u8>,
    pub version: String,
    sha: String,
    size: u64,
    notes: String,
}

impl Offer {
    fn parse(envelope: Vec<u8>, key: &PublicKey) -> Result<Self> {
        if envelope.len() > MAX_FEED {
            return Err("更新清单过大".into());
        }
        let signed: Value = serde_json::from_slice(&envelope).map_err(err)?;
        let text = signed["manifest"].as_str().ok_or("更新清单无效")?;
        let signature =
            Signature::decode(&decode(signed["signature"].as_str().ok_or("更新清单缺少签名")?)?).map_err(err)?;
        key.verify(text.as_bytes(), &signature, false).map_err(|_| "更新清单签名验证失败")?;
        let m: Value = serde_json::from_str(text).map_err(err)?;
        if m["format"] != "dbx-kylin-v1" || m["package"] != PACKAGE || m["arch"] != ARCH {
            return Err("更新包平台不匹配".into());
        }
        let v = m["version"].as_str().ok_or("缺少版本号")?;
        version(v)?;
        let sha = m["sha256"].as_str().unwrap_or("");
        let size = m["size"].as_u64().unwrap_or(0);
        if sha.len() != 64 || !sha.bytes().all(|c| c.is_ascii_hexdigit()) || !(1..=MAX_SIZE).contains(&size) {
            return Err("更新包校验信息错误".into());
        }
        Ok(Self {
            version: v.to_owned(),
            size,
            sha: sha.to_owned(),
            notes: m["notes"].as_str().unwrap_or("").to_owned(),
            envelope,
        })
    }
    fn tag(&self) -> String {
        format!("kylin-v{}", self.version)
    }
    fn filename(&self) -> String {
        format!("{PACKAGE}_{}_{ARCH}.deb", self.version)
    }
    fn release(&self) -> String {
        format!("{RELEASES}/tag/{}", self.tag())
    }
    pub fn info(&self, system: bool) -> Result<Value> {
        Ok(json!({"current_version":running_version(),"latest_version":self.version,
            "update_available":is_upgrade(&self.version, running_version())?,
            "portable_mode":false,"manual_update_only":!system,"channel":"stable",
            "release_name":format!("DBX {}",self.version),"release_tag":self.tag(),
            "release_url":self.release(),"release_notes":self.notes}))
    }
    fn transfer(
        &self,
        mut source: impl Read,
        mut out: impl Write,
        mut progress: impl FnMut(u64) -> Result<()>,
    ) -> Result<()> {
        let mut hash = Sha256::new();
        let mut total = 0;
        let mut buf = [0u8; 65536];
        loop {
            let n = source.read(&mut buf).map_err(err)?;
            if n == 0 {
                break;
            }
            total += n as u64;
            if total > self.size {
                return Err("更新包大小异常".into());
            }
            out.write_all(&buf[..n]).map_err(err)?;
            hash.update(&buf[..n]);
            progress(total)?;
        }
        if total != self.size || format!("{:x}", hash.finalize()) != self.sha {
            return Err("更新包 SHA-256 校验失败".into());
        }
        Ok(())
    }
    pub fn download(&self, cancel: &AtomicBool, mut progress: impl FnMut(u64, u64)) -> Result<Prepared> {
        if !is_upgrade(&self.version, running_version())? {
            return Err("更新版本未递增".into());
        }
        if cancel.load(Ordering::Acquire) {
            return Err("cancelled".into());
        }
        let mut output = tempfile::NamedTempFile::new().map_err(err)?;
        let url = format!("{RELEASES}/download/{}/{}", self.tag(), self.filename());
        let response = get(&url, 900)?;
        let mut last = 0;
        self.transfer(response, output.as_file_mut(), |n| {
            if cancel.load(Ordering::Acquire) {
                return Err("cancelled".into());
            }
            if n == self.size || n - last >= 512 * 1024 {
                progress(n, self.size);
                last = n;
            }
            Ok(())
        })?;
        output.as_file().sync_all().map_err(err)?;
        Ok(Prepared { offer: self.clone(), file: output })
    }
}

fn get(url: &str, seconds: u64) -> Result<reqwest::blocking::Response> {
    reqwest::blocking::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(seconds))
        .user_agent("DBX-Kylin-Updater")
        .build()
        .map_err(err)?
        .get(url)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(err)
}
pub fn check() -> Result<Offer> {
    let mut bytes = Vec::new();
    get(&format!("{RELEASES}/download/kylin-stable/latest-{ARCH}.json"), 30)?
        .take(MAX_FEED as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(err)?;
    Offer::parse(bytes, &public_key()?)
}

pub struct Prepared {
    offer: Offer,
    file: tempfile::NamedTempFile,
}
impl Prepared {
    pub fn info(&self) -> Value {
        json!({"cache_id":self.offer.sha,"version":self.offer.version,"portable_mode":false,
            "release_url":self.offer.release(),"release_notes":self.offer.notes,"channel":"stable",
            "release_tag":self.offer.tag(),"downloaded_at":std::time::UNIX_EPOCH.elapsed().unwrap_or_default().as_secs()})
    }
    pub fn install(&self, id: &str, expected: &str) -> Result<()> {
        if id != self.offer.sha || expected != self.offer.version || !system_install() {
            return Err("请重新检查更新".into());
        }
        let mut child = Command::new("/usr/bin/pkexec")
            .args(["--disable-internal-agent", EXE, "--install-verified-update"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(err)?;
        // Drain diagnostics concurrently so a full stderr pipe cannot block
        // the helper while it is reading the package.
        let errors = child.stderr.take().ok_or("无法读取安装日志")?;
        let diagnostics = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let mut reader = errors.take(4096);
            let _ = reader.read_to_end(&mut bytes);
            let _ = std::io::copy(&mut reader.into_inner(), &mut std::io::sink());
            bytes
        });
        let result = (|| -> Result<()> {
            let mut input = child.stdin.take().ok_or("无法连接系统安装程序")?;
            input.write_all(&(self.offer.envelope.len() as u32).to_be_bytes()).map_err(err)?;
            input.write_all(&self.offer.envelope).map_err(err)?;
            std::io::copy(&mut self.file.reopen().map_err(err)?, &mut input).map_err(err)?;
            Ok(())
        })();
        let status = child.wait().map_err(err)?;
        let stderr = diagnostics.join().unwrap_or_default();
        match status.code() {
            Some(0) => result,
            Some(126) => Err("已取消系统授权，更新未安装".into()),
            Some(127) => Err("未获得系统授权，请使用系统安装器安装官方 DEB".into()),
            _ => {
                Err(format!("系统安装失败：{}", String::from_utf8_lossy(&stderr).chars().take(380).collect::<String>()))
            }
        }
    }
}
pub fn system_install() -> bool {
    std::env::current_exe().ok().as_deref() == Some(Path::new(EXE)) && Path::new("/usr/bin/pkexec").is_file()
}

fn field(command: &mut Command) -> Result<String> {
    let output = command.env_clear().env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin").output().map_err(err)?;
    if !output.status.success() {
        return Err("无法读取 DEB 包信息".into());
    }
    Ok(String::from_utf8(output.stdout).map_err(err)?.trim().to_owned())
}

// No caller-supplied paths, URLs or commands cross the privilege boundary.
// Stage stdin in a root-only directory and verify it independently before dpkg.
pub fn install_verified() -> Result<()> {
    if unsafe { libc::geteuid() } != 0 || std::env::current_exe().ok().as_deref() != Some(Path::new(EXE)) {
        return Err("需要系统安装的 DBX 和管理员授权".into());
    }
    let mut input = std::io::stdin().lock();
    let mut header = [0u8; 4];
    input.read_exact(&mut header).map_err(err)?;
    let len = u32::from_be_bytes(header) as usize;
    if len > MAX_FEED {
        return Err("更新清单过大".into());
    }
    let mut envelope = vec![0u8; len];
    input.read_exact(&mut envelope).map_err(err)?;
    let offer = Offer::parse(envelope, &public_key()?)?;
    let dir = tempfile::Builder::new()
        .prefix("dbx-update-")
        .permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700))
        .tempdir_in("/var/tmp")
        .map_err(err)?;
    let path = dir.path().join("dbx.deb");
    offer.transfer(input, File::create(&path).map_err(err)?, |_| Ok(()))?;
    check_deb(&offer, &path)?;
    let installed = field(Command::new("/usr/bin/dpkg-query").args(["-W", "-f=${Version}", PACKAGE]))?;
    if !is_upgrade(&offer.version, &installed)? {
        return Err("拒绝安装相同或更低版本".into());
    }
    let status = Command::new("/usr/bin/dpkg")
        .env_clear()
        .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
        .env("HOME", "/root")
        .env("DEBIAN_FRONTEND", "noninteractive")
        .args(["--refuse-downgrade", "--install"])
        .arg(&path)
        .stdin(Stdio::null())
        .status()
        .map_err(err)?;
    if !status.success()
        || field(Command::new("/usr/bin/dpkg-query").args(["-W", "-f=${Version}", PACKAGE]))? != offer.version
    {
        return Err("dpkg 未能完成升级".into());
    }
    Ok(())
}

fn check_deb(offer: &Offer, path: &Path) -> Result<()> {
    for (name, expected) in [("Package", PACKAGE), ("Architecture", ARCH), ("Version", offer.version.as_str())] {
        if field(Command::new("/usr/bin/dpkg-deb").arg("-f").arg(path).arg(name))? != expected {
            return Err(format!("DEB {name} 与签名清单不匹配"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::is_upgrade;

    #[test]
    fn only_stable_offers_can_upgrade_installed_betas() {
        for current in ["0.6.84-beta.20261219.1", "0.6.84~beta.20261219.1"] {
            assert!(is_upgrade("0.6.84", current).unwrap());
            assert!(is_upgrade("0.6.84-1", current).unwrap());
            assert!(!is_upgrade("0.6.83-9", current).unwrap());
            assert!(is_upgrade("0.6.84-beta.20261220.1", current).is_err());
        }
        assert!(is_upgrade("0.6.84", "0.6.84~beta.20261219.bad").is_err());
        assert!(!is_upgrade("0.6.84", "0.6.84").unwrap());
        assert!(!is_upgrade("0.6.84", "0.6.84-1").unwrap());
        assert!(is_upgrade("0.6.84-2", "0.6.84-1").unwrap());
    }
}
