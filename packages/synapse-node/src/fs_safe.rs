//! Safe path-fenced file operations with `O_NOFOLLOW` and canonical prefix fencing.
//!
//! Closes the `lstat`-vs-`open` TOCTOU symlink-swap window by combining
//! canonical parent-prefix verification with `O_NOFOLLOW` at `open(2)` time.

use sha2::{Digest, Sha256};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};
use thiserror::Error;

/// Platform-specific `O_NOFOLLOW` flag matching Linux `aarch64`, Linux `x86_64`, and macOS.
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
pub const O_NOFOLLOW_FLAG: libc::c_int = 0o100000;

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub const O_NOFOLLOW_FLAG: libc::c_int = 0o400000;

#[cfg(target_os = "macos")]
pub const O_NOFOLLOW_FLAG: libc::c_int = 0x100;

#[cfg(not(any(
    all(target_os = "linux", target_arch = "aarch64"),
    all(target_os = "linux", target_arch = "x86_64"),
    target_os = "macos"
)))]
pub const O_NOFOLLOW_FLAG: libc::c_int = libc::O_NOFOLLOW;

#[derive(Debug, Error)]
pub enum FsSafeError {
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("path escapes fence: {0}")]
    PathEscape(String),
    #[error("symlink rejected: {0}")]
    SymlinkRejected(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone)]
pub struct PathFence {
    canonical_root: PathBuf,
}

impl PathFence {
    /// Create a new `PathFence` rooted at `root` (which must exist and be a directory).
    pub fn new(root: impl AsRef<Path>) -> Result<Self, FsSafeError> {
        let canonical_root = fs::canonicalize(root.as_ref())?;
        if !canonical_root.is_dir() {
            return Err(FsSafeError::InvalidPath(
                "fence root must be a directory".into(),
            ));
        }
        Ok(Self { canonical_root })
    }

    pub fn root(&self) -> &Path {
        &self.canonical_root
    }

    /// Resolve a relative (or already-rooted) path inside the fence without
    /// following a symlink at the final component.
    pub fn resolve_fenced(&self, rel_or_abs: impl AsRef<Path>) -> Result<PathBuf, FsSafeError> {
        let raw = rel_or_abs.as_ref();
        let raw_str = raw
            .to_str()
            .ok_or_else(|| FsSafeError::InvalidPath("non-UTF-8 path".into()))?;
        if raw_str.is_empty() || raw_str.contains('\0') {
            return Err(FsSafeError::InvalidPath(
                "empty or NUL-containing path".into(),
            ));
        }

        // Reject explicit parent traversal components up front, then also verify
        // canonical parent prefix to catch intermediate symlinks escaping the fence.
        let mut relative = PathBuf::new();
        let candidate_input = if raw.is_absolute() {
            raw.strip_prefix(&self.canonical_root).map_err(|_| {
                FsSafeError::PathEscape(format!(
                    "absolute path {} is outside fence {}",
                    raw.display(),
                    self.canonical_root.display()
                ))
            })?
        } else {
            raw
        };

        for comp in candidate_input.components() {
            match comp {
                Component::Normal(seg) => relative.push(seg),
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(FsSafeError::PathEscape(format!(
                        "traversal component in {}",
                        raw.display()
                    )));
                }
            }
        }

        if relative.as_os_str().is_empty() {
            return Ok(self.canonical_root.clone());
        }

        let file_name = relative
            .file_name()
            .ok_or_else(|| FsSafeError::InvalidPath("missing file name".into()))?
            .to_os_string();
        let parent_rel = relative.parent().unwrap_or_else(|| Path::new(""));
        let parent_abs = self.canonical_root.join(parent_rel);
        let canonical_parent = fs::canonicalize(&parent_abs)?;

        if !canonical_parent.starts_with(&self.canonical_root) {
            return Err(FsSafeError::PathEscape(format!(
                "resolved parent {} escapes fence {}",
                canonical_parent.display(),
                self.canonical_root.display()
            )));
        }

        let target = canonical_parent.join(file_name);
        match fs::symlink_metadata(&target) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(FsSafeError::SymlinkRejected(target.display().to_string()));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(FsSafeError::Io(e)),
        }

        Ok(target)
    }

    /// Open an existing file read-only with `O_NOFOLLOW`.
    pub fn open_read_nofollow(&self, path: impl AsRef<Path>) -> Result<File, FsSafeError> {
        let target = self.resolve_fenced(path)?;
        OpenOptions::new()
            .read(true)
            .custom_flags(O_NOFOLLOW_FLAG)
            .open(&target)
            .map_err(|e| map_eloop(e, &target))
    }

    /// Open (or create/truncate) a file write-only with `O_NOFOLLOW`.
    pub fn open_write_nofollow(&self, path: impl AsRef<Path>) -> Result<File, FsSafeError> {
        let target = self.resolve_fenced(path)?;
        OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .custom_flags(O_NOFOLLOW_FLAG)
            .open(&target)
            .map_err(|e| map_eloop(e, &target))
    }

    /// Read all bytes from a fenced file using `O_NOFOLLOW`.
    pub fn read_bytes(&self, path: impl AsRef<Path>) -> Result<Vec<u8>, FsSafeError> {
        let mut file = self.open_read_nofollow(path)?;
        let mut buf = Vec::new();
        file.read_to_end(&mut buf)?;
        Ok(buf)
    }

    /// Read a UTF-8 string from a fenced file using `O_NOFOLLOW`.
    pub fn read_to_string(&self, path: impl AsRef<Path>) -> Result<String, FsSafeError> {
        let bytes = self.read_bytes(path)?;
        String::from_utf8(bytes)
            .map_err(|e| FsSafeError::InvalidPath(format!("invalid UTF-8: {e}")))
    }

    /// Write bytes to a fenced file using `O_NOFOLLOW`.
    pub fn write_bytes(&self, path: impl AsRef<Path>, data: &[u8]) -> Result<(), FsSafeError> {
        use std::io::Write;
        let mut file = self.open_write_nofollow(path)?;
        file.write_all(data)?;
        file.sync_all()?;
        Ok(())
    }

    /// Stat a fenced path without following symlinks (`lstat`).
    pub fn metadata_nofollow(&self, path: impl AsRef<Path>) -> Result<Metadata, FsSafeError> {
        let target = self.resolve_fenced(path)?;
        let meta = fs::symlink_metadata(&target)?;
        if meta.file_type().is_symlink() {
            return Err(FsSafeError::SymlinkRejected(target.display().to_string()));
        }
        Ok(meta)
    }

    /// Compute lowercase hex SHA-256 of a fenced file opened with `O_NOFOLLOW`.
    pub fn sha256_file(&self, path: impl AsRef<Path>) -> Result<String, FsSafeError> {
        let mut file = self.open_read_nofollow(path)?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Ok(hex::encode(hasher.finalize()))
    }
}

fn map_eloop(err: std::io::Error, target: &Path) -> FsSafeError {
    if err.raw_os_error() == Some(libc::ELOOP) {
        FsSafeError::SymlinkRejected(target.display().to_string())
    } else {
        FsSafeError::Io(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use tempfile::TempDir;

    #[test]
    fn o_nofollow_matches_libc_on_host() {
        assert_eq!(O_NOFOLLOW_FLAG, libc::O_NOFOLLOW);
    }

    #[test]
    fn reads_and_writes_inside_fence() {
        let dir = TempDir::new().unwrap();
        let fence = PathFence::new(dir.path()).unwrap();

        fs::create_dir_all(dir.path().join("sub")).unwrap();
        fence.write_bytes("sub/hello.txt", b"hello synapse").unwrap();

        let content = fence.read_to_string("sub/hello.txt").unwrap();
        assert_eq!(content, "hello synapse");

        let hash = fence.sha256_file("sub/hello.txt").unwrap();
        assert_eq!(hash.len(), 64);
    }

    #[test]
    fn rejects_dotdot_traversal_and_absolute_escape() {
        let dir = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        fs::write(outside.path().join("secret.txt"), b"top-secret").unwrap();

        let fence = PathFence::new(dir.path()).unwrap();
        assert!(matches!(
            fence.read_bytes("../secret.txt"),
            Err(FsSafeError::PathEscape(_))
        ));
        assert!(matches!(
            fence.read_bytes("a/../../secret.txt"),
            Err(FsSafeError::PathEscape(_))
        ));
        assert!(matches!(
            fence.read_bytes(outside.path().join("secret.txt")),
            Err(FsSafeError::PathEscape(_))
        ));
    }

    #[test]
    fn rejects_final_component_symlink_and_intermediate_dir_symlink() {
        let dir = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let secret = outside.path().join("secret.txt");
        fs::write(&secret, b"secret").unwrap();

        let link_file = dir.path().join("leak.txt");
        symlink(&secret, &link_file).unwrap();

        let link_dir = dir.path().join("escape_dir");
        symlink(outside.path(), &link_dir).unwrap();

        let fence = PathFence::new(dir.path()).unwrap();

        assert!(matches!(
            fence.read_bytes("leak.txt"),
            Err(FsSafeError::SymlinkRejected(_))
        ));
        assert!(matches!(
            fence.write_bytes("leak.txt", b"overwrite"),
            Err(FsSafeError::SymlinkRejected(_))
        ));
        assert!(matches!(
            fence.read_bytes("escape_dir/secret.txt"),
            Err(FsSafeError::PathEscape(_))
        ));
    }
}
