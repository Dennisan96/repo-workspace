use anyhow::{bail, ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::{
    ffi::{CStr, CString},
    fs::{File, Metadata, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd, IntoRawFd},
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

pub const LIMIT: u64 = 512_000;
const READ_FILE: i32 = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;

#[derive(Debug)]
pub enum RegularReadError {
    TooLarge(usize),
    Changed,
}

impl std::fmt::Display for RegularReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooLarge(limit) => write!(f, "The source exceeds {limit} bytes."),
            Self::Changed => f.write_str("The file changed while it was being read. Try again."),
        }
    }
}

impl std::error::Error for RegularReadError {}

pub struct Repository {
    root: File,
    path: PathBuf,
}

pub struct Source {
    pub text: String,
    pub hash: String,
    metadata: Metadata,
    // Keep the inode open through the save, including across an atomic rename.
    file: File,
}

pub fn hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn c_path(name: &str) -> CString {
    CString::new(name).expect("validated path")
}

pub fn relative_parts(path: &str) -> Option<Vec<&str>> {
    relative_file_parts(path).filter(|parts| parts.len() <= 32)
}

fn relative_file_parts(path: &str) -> Option<Vec<&str>> {
    let parts: Vec<_> = path.split('/').collect();
    (path.len() <= 4096
        && parts.iter().all(|part| {
            !part.is_empty()
                && part.len() <= 255
                && !matches!(*part, "." | "..")
                && !part.eq_ignore_ascii_case(".git")
                && !part.contains('\\')
                && !part.chars().any(char::is_control)
        }))
    .then_some(parts)
}

pub fn components(path: &str) -> Result<Vec<&str>> {
    relative_parts(path)
        .filter(|parts| {
            parts.last().is_some_and(|name| {
                name.rsplit_once('.').is_some_and(|(stem, extension)| {
                    !stem.is_empty()
                        && (extension.eq_ignore_ascii_case("md")
                            || extension.eq_ignore_ascii_case("markdown"))
                })
            })
        })
        .context("Choose a Markdown path inside the workspace, such as docs/design.md.")
}

fn raw_open(directory: &File, name: &CStr, flags: i32, mode: libc::mode_t) -> io::Result<File> {
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            name.as_ptr(),
            flags,
            mode as libc::c_uint,
        )
    };
    if fd == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn fd_call(result: i32) -> io::Result<()> {
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn same_inode(a: &Metadata, b: &Metadata) -> bool {
    a.dev() == b.dev() && a.ino() == b.ino()
}

fn same_content_state(a: &Metadata, b: &Metadata) -> bool {
    same_inode(a, b)
        && a.len() == b.len()
        && a.mtime() == b.mtime()
        && a.mtime_nsec() == b.mtime_nsec()
}

fn same_state(a: &Metadata, b: &Metadata) -> bool {
    same_content_state(a, b) && a.ctime() == b.ctime() && a.ctime_nsec() == b.ctime_nsec()
}

fn stable_source(mut file: File) -> Result<Source> {
    let before = file.metadata()?;
    ensure!(before.is_file(), "Choose a regular Markdown file.");
    ensure!(
        before.len() <= LIMIT,
        "Choose a Markdown file up to {LIMIT} bytes."
    );
    let mut bytes = Vec::new();
    Read::by_ref(&mut file)
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)?;
    let metadata = file.metadata()?;
    ensure!(
        bytes.len() as u64 == metadata.len() && same_state(&before, &metadata),
        "The file is being edited. Try again after the other edit finishes."
    );
    ensure!(
        metadata.len() <= LIMIT,
        "Choose a Markdown file up to {LIMIT} bytes."
    );
    let text = String::from_utf8(bytes).context("This Markdown file needs to use UTF-8.")?;
    ensure!(
        !text.contains('\0'),
        "This Markdown file contains binary data."
    );
    Ok(Source {
        hash: hash(&text),
        text,
        metadata,
        file,
    })
}

fn read_at(directory: &File, name: &CStr) -> Result<Option<Source>> {
    let file =
        match raw_open(directory, name, READ_FILE, 0) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error).context(
                "Could not open the Markdown file. Choose a regular file without symbolic links.",
            ),
        };
    let source = stable_source(file)?;
    let open_again = raw_open(directory, name, READ_FILE, 0)
        .context("The file changed while it was being read. Try again.")?;
    ensure!(
        same_state(&source.metadata, &open_again.metadata()?),
        "The file changed while it was being read. Try again."
    );
    Ok(Some(source))
}

impl Repository {
    pub fn open(path: &Path, identity: &str) -> Result<Self> {
        let root = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(path)
            .context("The session folder is unavailable or has changed.")?;
        let metadata = root.metadata()?;
        ensure!(
            identity == format!("{}:{}", metadata.dev(), metadata.ino()),
            "The session folder is unavailable or has changed."
        );
        Ok(Self {
            root,
            path: path.to_owned(),
        })
    }

    fn directory(&self, parts: &[&str], create: bool) -> Result<Option<File>> {
        let mut directory = self.root.try_clone()?;
        for part in parts {
            let name = c_path(part);
            let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_DIRECTORY;
            let open = || raw_open(&directory, &name, flags, 0);
            directory = match open() {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    if !create {
                        return Ok(None);
                    }
                    let made = fd_call(unsafe {
                        libc::mkdirat(directory.as_raw_fd(), name.as_ptr(), 0o777)
                    });
                    if let Err(error) = made {
                        if error.kind() != io::ErrorKind::AlreadyExists {
                            return Err(error).context("Could not create the Markdown folder.");
                        }
                    }
                    open().context("Could not open the Markdown folder.")?
                }
                Err(error) => {
                    return Err(error).context("Choose a Markdown folder without symbolic links.")
                }
            };
        }
        Ok(Some(directory))
    }

    pub fn read(&self, path: &str) -> Result<Option<Source>> {
        let parts = components(path)?;
        let (filename, directories) = parts.split_last().unwrap();
        let Some(directory) = self.directory(directories, false)? else {
            return Ok(None);
        };
        read_at(&directory, &c_path(filename))
    }

    pub fn read_regular(&self, path: &str, limit: usize) -> Result<Option<Vec<u8>>> {
        let parts =
            relative_file_parts(path).context("Choose a file path inside the session folder.")?;
        let (filename, directories) = parts.split_last().unwrap();
        let Some(directory) = self
            .directory(directories, false)
            .context("Choose a file inside the session folder without symbolic links.")?
        else {
            return Ok(None);
        };
        let filename = c_path(filename);
        let mut file = match raw_open(&directory, &filename, READ_FILE, 0) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(error)
                    .context("Choose a file inside the session folder without symbolic links.")
            }
        };
        let before = file.metadata()?;
        ensure!(
            before.is_file(),
            "Choose a regular file inside the session folder."
        );
        ensure!(
            before.len() <= limit as u64,
            RegularReadError::TooLarge(limit)
        );
        let mut bytes = Vec::new();
        Read::by_ref(&mut file)
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= limit, RegularReadError::TooLarge(limit));
        let current =
            raw_open(&directory, &filename, READ_FILE, 0).context(RegularReadError::Changed)?;
        ensure!(
            before.len() == bytes.len() as u64
                && same_state(&before, &file.metadata()?)
                && same_state(&before, &current.metadata()?),
            RegularReadError::Changed
        );
        Ok(Some(bytes))
    }

    pub fn path(&self) -> Result<&Path> {
        let metadata = self.path.symlink_metadata()?;
        ensure!(
            same_inode(&metadata, &self.root.metadata()?) && self.path.canonicalize()? == self.path,
            "The session folder is unavailable or has changed."
        );
        Ok(&self.path)
    }

    pub fn title_prefix(&self, path: &str) -> Result<Option<String>> {
        let parts = components(path)?;
        let (filename, directories) = parts.split_last().unwrap();
        let Some(directory) = self.directory(directories, false)? else {
            return Ok(None);
        };
        let file = raw_open(&directory, &c_path(filename), READ_FILE, 0)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.len() > LIMIT {
            return Ok(None);
        }
        let mut bytes = Vec::new();
        file.take(16_384).read_to_end(&mut bytes)?;
        if bytes.contains(&0) {
            return Ok(None);
        }
        // The title is at the start of the file. A character split at the
        // boundary of a longer UTF-8 file can safely be dropped.
        Ok(match std::str::from_utf8(&bytes) {
            Ok(prefix) => Some(prefix.to_owned()),
            Err(error) if error.error_len().is_none() && metadata.len() > bytes.len() as u64 => {
                String::from_utf8(bytes[..error.valid_up_to()].to_vec()).ok()
            }
            Err(_) => None,
        })
    }

    pub fn paths(&self) -> Result<Vec<String>> {
        let mut pending = vec![String::new()];
        let mut paths = Vec::new();
        while let Some(folder) = pending.pop() {
            let parts: Vec<_> = folder.split('/').filter(|part| !part.is_empty()).collect();
            let Some(directory) = self.directory(&parts, false)? else {
                continue;
            };
            for (name, kind) in entries(directory)? {
                let path = if folder.is_empty() {
                    name
                } else {
                    format!("{folder}/{name}")
                };
                if kind == libc::DT_DIR
                    && relative_parts(&path).is_some_and(|parts| parts.len() < 32)
                {
                    pending.push(path);
                } else if matches!(kind, libc::DT_REG | libc::DT_UNKNOWN)
                    && components(&path).is_ok()
                {
                    paths.push(path);
                }
            }
        }
        Ok(paths)
    }

    pub fn still_current(&self, path: &str, source: Option<&Source>) -> Result<bool> {
        self.path()?;
        let parts = components(path)?;
        let (name, directories) = parts.split_last().unwrap();
        let observed = match self.directory(directories, false)? {
            Some(directory) => named_metadata(&directory, &c_path(name))?,
            None => None,
        };
        Ok(match (source, observed) {
            (None, None) => true,
            (Some(source), Some(metadata)) => same_state(&source.metadata, &metadata),
            _ => false,
        })
    }

    pub fn prepare_write<'a>(
        &'a self,
        path: &'a str,
        expected: Option<&str>,
        markdown: &'a str,
    ) -> Result<Option<PreparedWrite<'a>>> {
        let parts = components(path)?;
        let (filename, directories) = parts.split_last().unwrap();
        // Check the expected contents before staging. Directory creation is
        // deferred until there is actually a new file to prepare.
        let Some(directory) = self.directory(directories, expected.is_none())? else {
            return Ok(None);
        };
        let name = c_path(filename);
        let current = read_at(&directory, &name)?;
        if current.as_ref().map(|source| source.hash.as_str()) != expected {
            return Ok(None);
        }
        let staged = if current
            .as_ref()
            .is_some_and(|source| source.text == markdown)
        {
            None
        } else {
            let mut staged = Staged::new(&directory)?;
            staged.file.write_all(markdown.as_bytes())?;
            if let Some(current) = &current {
                staged
                    .file
                    .set_permissions(current.metadata.permissions())?;
            }
            staged.file.sync_all()?;
            Some(staged)
        };
        Ok(Some(PreparedWrite {
            repo: self,
            directories: directories.to_vec(),
            directory,
            name,
            current,
            staged,
            markdown,
        }))
    }
}

fn named_metadata(directory: &File, name: &CStr) -> Result<Option<Metadata>> {
    match raw_open(directory, name, READ_FILE, 0) {
        Ok(file) => Ok(Some(file.metadata()?)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).context("The Markdown file changed. Try again."),
    }
}

pub struct PreparedWrite<'a> {
    repo: &'a Repository,
    directories: Vec<&'a str>,
    directory: File,
    name: CString,
    current: Option<Source>,
    staged: Option<Staged>,
    markdown: &'a str,
}

impl PreparedWrite<'_> {
    pub fn install(self) -> Result<bool> {
        self.repo.path()?;
        let Self {
            directories,
            directory,
            name,
            current,
            staged,
            markdown,
            repo,
        } = self;
        let connected = repo.directory(&directories, false)?.is_some_and(|folder| {
            folder
                .metadata()
                .ok()
                .zip(directory.metadata().ok())
                .is_some_and(|(a, b)| same_inode(&a, &b))
        });
        ensure!(
            connected,
            "The Markdown folder moved during the save. Try again."
        );
        let before_swap = named_metadata(&directory, &name)?;
        let unchanged = match (&current, before_swap) {
            (None, None) => true,
            (Some(current), Some(metadata)) => same_state(&current.metadata, &metadata),
            _ => false,
        };
        if !unchanged {
            return Ok(false);
        }
        let Some(mut staged) = staged else {
            return Ok(true);
        };
        let dir = directory.as_raw_fd();
        let from = staged.name.as_ptr();
        let to = name.as_ptr();
        let Some(current) = current else {
            // linkat installs a new file atomically and cannot overwrite a name
            // that another writer created while the new contents were staged.
            return match fd_call(unsafe { libc::linkat(dir, from, dir, to, 0) }) {
                Ok(()) => Ok(true),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
                Err(error) => Err(error).context("Could not create the Markdown file."),
            };
        };
        match swap(dir, from, to) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error).context("Could not replace the Markdown file."),
        }
        // Atomically exchanging directory entries lets us verify the file we
        // displaced and retain it safely if a writer won the last-moment race.
        staged.cleanup = false;
        let displaced = read_at(&directory, &staged.name);
        if displaced.as_ref().is_ok_and(|value| {
            value.as_ref().is_some_and(|value| {
                same_content_state(&current.metadata, &value.metadata)
                    && value.hash == current.hash
                    && current
                        .file
                        .metadata()
                        .is_ok_and(|live| same_state(&live, &value.metadata))
            })
        }) {
            staged.cleanup = true;
            return Ok(true);
        }
        let own_write = read_at(&directory, &name)
            .ok()
            .flatten()
            .is_some_and(|installed| {
                staged
                    .file
                    .metadata()
                    .is_ok_and(|stage| same_inode(&stage, &installed.metadata))
                    && installed.text == markdown
            });
        if own_write && swap(dir, from, to).is_ok() {
            // A further outside write between the check and rollback may now
            // be in the temporary slot. Keep those contents for recovery.
            if read_at(&directory, &staged.name)
                .ok()
                .flatten()
                .is_some_and(|removed| {
                    staged
                        .file
                        .metadata()
                        .is_ok_and(|stage| same_inode(&stage, &removed.metadata))
                        && removed.text == markdown
                })
            {
                staged.cleanup = true;
                return Ok(false);
            }
        }
        let recovery = Path::new(&directories.join("/")).join(staged.name.to_str().unwrap());
        bail!(
            "The file changed during the save. A displaced copy is available at {}.",
            recovery.display()
        );
    }
}

fn entries(directory: File) -> io::Result<Vec<(String, u8)>> {
    let fd = directory.into_raw_fd();
    let stream = unsafe { libc::fdopendir(fd) };
    if stream.is_null() {
        let error = io::Error::last_os_error();
        unsafe { libc::close(fd) };
        return Err(error);
    }
    let mut result = Vec::new();
    loop {
        let entry = unsafe { libc::readdir(stream) };
        if entry.is_null() {
            break;
        }
        let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
        if let Ok(name) = name.to_str() {
            if name != "." && name != ".." {
                result.push((name.to_owned(), unsafe { (*entry).d_type }));
            }
        }
    }
    unsafe { libc::closedir(stream) };
    Ok(result)
}

static TEMP_ID: AtomicU64 = AtomicU64::new(0);

struct Staged {
    directory: File,
    name: CString,
    file: File,
    cleanup: bool,
}

impl Staged {
    fn new(directory: &File) -> Result<Self> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let id = TEMP_ID.fetch_add(1, Ordering::Relaxed);
        let name = c_path(&format!(
            ".workspace-save-{}-{now:x}-{id}",
            std::process::id()
        ));
        let directory = directory.try_clone()?;
        let file = raw_open(
            &directory,
            &name,
            libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC,
            0o600,
        )?;
        Ok(Self {
            directory,
            name,
            file,
            cleanup: true,
        })
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        if self.cleanup {
            unsafe { libc::unlinkat(self.directory.as_raw_fd(), self.name.as_ptr(), 0) };
        }
    }
}

#[cfg(target_os = "macos")]
fn swap(dir: i32, from: *const libc::c_char, to: *const libc::c_char) -> io::Result<()> {
    fd_call(unsafe { libc::renameatx_np(dir, from, dir, to, libc::RENAME_SWAP) })
}

#[cfg(target_os = "linux")]
fn swap(dir: i32, from: *const libc::c_char, to: *const libc::c_char) -> io::Result<()> {
    fd_call(unsafe { libc::renameat2(dir, from, dir, to, libc::RENAME_EXCHANGE) })
}
