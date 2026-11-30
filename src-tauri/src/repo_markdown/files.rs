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

pub fn components(path: &str) -> Result<Vec<&str>> {
    let parts: Vec<_> = path.split('/').collect();
    ensure!(
        path.len() <= 4096
            && (2..=32).contains(&parts.len())
            && parts[0] == "docs"
            && parts
                .last()
                .is_some_and(|name| name.to_ascii_lowercase().ends_with(".md"))
            && parts.iter().all(|p| {
                !p.is_empty()
                    && p.len() <= 255
                    && *p != "."
                    && *p != ".."
                    && !p.eq_ignore_ascii_case(".git")
                    && !p.contains('\\')
                    && !p.chars().any(char::is_control)
            }),
        "Choose a Markdown path below docs/, such as docs/design.md."
    );
    Ok(parts)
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
        match raw_open(
            directory,
            name,
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
            0,
        ) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error).context(
                "Could not open the Markdown file. Choose a regular file without symbolic links.",
            ),
        };
    let source = stable_source(file)?;
    let open_again = raw_open(
        directory,
        name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
        0,
    )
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

    pub fn path(&self) -> &Path {
        &self.path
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

    pub fn paths(&self) -> Result<Vec<String>> {
        let mut pending = vec!["docs".to_string()];
        let mut paths = Vec::new();
        while let Some(folder) = pending.pop() {
            let parts: Vec<_> = folder.split('/').collect();
            let Some(directory) = self.directory(&parts, false)? else {
                continue;
            };
            for (name, kind) in entries(directory)? {
                let path = format!("{folder}/{name}");
                if kind == libc::DT_DIR
                    && parts.len() < 31
                    && components(&format!("{path}/file.md")).is_ok()
                {
                    pending.push(path);
                } else if matches!(kind, libc::DT_REG | libc::DT_UNKNOWN)
                    && components(&path).is_ok()
                {
                    paths.push(path);
                }
            }
        }
        paths.sort();
        Ok(paths)
    }

    pub fn write(&self, path: &str, expected: Option<&str>, markdown: &str) -> Result<bool> {
        let parts = components(path)?;
        let (filename, directories) = parts.split_last().unwrap();
        let Some(directory) = self.directory(directories, expected.is_none())? else {
            return Ok(false);
        };
        let name = c_path(filename);
        let current = read_at(&directory, &name)?;
        if current.as_ref().map(|source| source.hash.as_str()) != expected {
            return Ok(false);
        }
        if current
            .as_ref()
            .is_some_and(|source| source.text == markdown)
        {
            return Ok(true);
        }

        let mut staged = Staged::new(&directory)?;
        let staged_file = &mut staged.file;
        staged_file.write_all(markdown.as_bytes())?;
        if let Some(current) = &current {
            staged_file.set_permissions(current.metadata.permissions())?;
        }
        staged_file.sync_all()?;
        let connected = self.directory(directories, false)?.is_some_and(|folder| {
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
        let before_swap = read_at(&directory, &name)?;
        if !before_swap.as_ref().is_some_and(|observed| {
            same_state(&current.metadata, &observed.metadata) && current.hash == observed.hash
        }) {
            return Ok(false);
        }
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
                    && Some(value.hash.as_str()) == expected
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
        let recovery = directories.join("/") + "/" + staged.name.to_str().unwrap();
        bail!("The file changed during the save. A displaced copy is available at {recovery}.");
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

struct Staged<'a> {
    directory: &'a File,
    name: CString,
    file: File,
    cleanup: bool,
}

impl<'a> Staged<'a> {
    fn new(directory: &'a File) -> Result<Self> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let id = TEMP_ID.fetch_add(1, Ordering::Relaxed);
        let name = c_path(&format!(
            ".workspace-save-{}-{now:x}-{id}",
            std::process::id()
        ));
        let file = raw_open(
            directory,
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

impl Drop for Staged<'_> {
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
