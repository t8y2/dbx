use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::Path;
use std::ptr::{null_mut, NonNull};
use std::slice;

use windows_sys::Win32::Foundation::{LocalFree, ERROR_SUCCESS, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
use windows_sys::Win32::Security::{
    GetAce, GetLengthSid, GetSecurityDescriptorControl, ACE_HEADER, DACL_SECURITY_INFORMATION,
    GROUP_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PSID, SECURITY_ATTRIBUTES, SE_DACL_PROTECTED,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, CREATE_NEW, DELETE, FILE_ATTRIBUTE_TEMPORARY, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, READ_CONTROL,
};

/// Windows owns the descriptor and all pointers returned into it until LocalFree.
struct Descriptor(NonNull<c_void>);

impl Drop for Descriptor {
    fn drop(&mut self) {
        // SAFETY: GetSecurityInfo and SDDL conversion allocate with LocalAlloc.
        unsafe { LocalFree(self.0.as_ptr()) };
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct FilePolicy {
    owner: Vec<u8>,
    group: Vec<u8>,
    entries: Option<Vec<Vec<u8>>>,
    protected: bool,
}

fn sid_bytes(sid: PSID) -> io::Result<Vec<u8>> {
    if sid.is_null() {
        return Err(io::Error::other("File security descriptor lacks an owner or group"));
    }
    // SAFETY: The SID is borrowed from a live descriptor returned by Windows.
    Ok(unsafe { slice::from_raw_parts(sid.cast::<u8>(), GetLengthSid(sid) as usize) }.to_vec())
}

fn read_policy(file: &File) -> io::Result<(Descriptor, FilePolicy)> {
    let mut descriptor = null_mut();
    let mut owner = null_mut();
    let mut group = null_mut();
    let mut acl = null_mut();
    // SAFETY: The live file has READ_CONTROL, and Windows populates the output
    // pointers. The owning buffer is kept alive while its SIDs and ACEs are read.
    let status = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            &mut group,
            &mut acl,
            null_mut(),
            &mut descriptor,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let descriptor =
        Descriptor(NonNull::new(descriptor).ok_or_else(|| io::Error::other("Missing security descriptor"))?);
    let mut control = 0u16;
    let mut revision = 0u32;
    // SAFETY: The descriptor is live and the output slots match the SDK types.
    if unsafe { GetSecurityDescriptorControl(descriptor.0.as_ptr(), &mut control, &mut revision) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let entries = if acl.is_null() {
        None
    } else {
        let mut entries = Vec::new();
        // SAFETY: GetSecurityInfo returned this ACL inside the live descriptor.
        for index in 0..u32::from(unsafe { (*acl).AceCount }) {
            let mut ace = null_mut();
            // SAFETY: The index is in bounds; GetAce returns a pointer inside the live ACL.
            if unsafe { GetAce(acl, index, &mut ace) } == 0 {
                return Err(io::Error::last_os_error());
            }
            let ace = NonNull::new(ace.cast::<ACE_HEADER>()).ok_or_else(|| io::Error::other("Missing access entry"))?;
            // SAFETY: Windows supplied a complete ACE according to GetAce. Copying it
            // preserves type, order, flags, rights, and SID without comparing buffer padding.
            let bytes = unsafe { slice::from_raw_parts(ace.as_ptr().cast::<u8>(), ace.as_ref().AceSize as usize) };
            entries.push(bytes.to_vec());
        }
        Some(entries)
    };
    let policy = FilePolicy {
        owner: sid_bytes(owner)?,
        group: sid_bytes(group)?,
        entries,
        protected: control & SE_DACL_PROTECTED != 0,
    };
    Ok((descriptor, policy))
}

fn read_destination(path: &Path) -> io::Result<Option<(Descriptor, FilePolicy)>> {
    match OpenOptions::new().access_mode(READ_CONTROL).open(path) {
        Ok(file) => read_policy(&file).map(Some),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn create_private_file(path: &Path, descriptor: &Descriptor) -> io::Result<File> {
    let mut path = path.as_os_str().encode_wide().collect::<Vec<_>>();
    if path.contains(&0) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "Temporary export path contains a null character"));
    }
    path.push(0);
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0.as_ptr(),
        bInheritHandle: 0,
    };
    // SAFETY: The path is terminated and the descriptor survives the call. CREATE_NEW
    // opens only a new file, with its access policy in effect from creation.
    let handle = unsafe {
        CreateFileW(
            path.as_ptr(),
            FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_TEMPORARY,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: CreateFileW returned a new, owned HANDLE.
    Ok(unsafe { File::from_raw_handle(handle) })
}

pub(super) fn create_stage(
    builder: &tempfile::Builder<'_, '_>,
    parent: &Path,
    destination: &Path,
) -> io::Result<(tempfile::TempPath, Option<FilePolicy>)> {
    let Some((descriptor, policy)) = read_destination(destination)? else {
        return Ok((builder.tempfile_in(parent)?.into_temp_path(), None));
    };
    let temporary = builder.make_in(parent, |path| create_private_file(path, &descriptor))?;
    if read_policy(temporary.as_file())?.1 != policy {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Could not preserve export destination access policy",
        ));
    }
    Ok((temporary.into_temp_path(), Some(policy)))
}

pub(super) fn confirm_stage(destination: &Path, stage_file: &File, expected: &FilePolicy) -> io::Result<()> {
    if read_policy(stage_file)?.1 != *expected
        || read_destination(destination)?.as_ref().map(|(_, policy)| policy) != Some(expected)
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Export destination or temporary file access policy changed",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Seek, SeekFrom};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SetSecurityInfo, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{GetSecurityDescriptorDacl, PROTECTED_DACL_SECURITY_INFORMATION};
    use windows_sys::Win32::Storage::FileSystem::WRITE_DAC;

    fn set_protected_dacl(file: &File, sddl: &str) {
        let text: Vec<u16> = sddl.encode_utf16().chain([0]).collect();
        let mut descriptor = null_mut();
        // SAFETY: The fixture string is UTF-16 and null-terminated. The output is freed below.
        assert_ne!(
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    text.as_ptr(),
                    SDDL_REVISION_1,
                    &mut descriptor,
                    null_mut(),
                )
            },
            0,
            "{}",
            io::Error::last_os_error()
        );
        let descriptor = Descriptor(NonNull::new(descriptor).unwrap());
        let mut present = 0;
        let mut defaulted = 0;
        let mut dacl = null_mut();
        // SAFETY: The descriptor and SDK-typed output slots remain live through the call.
        assert_ne!(
            unsafe { GetSecurityDescriptorDacl(descriptor.0.as_ptr(), &mut present, &mut dacl, &mut defaulted) },
            0
        );
        assert_ne!(present, 0);
        assert!(!dacl.is_null());
        // SAFETY: The fixture file grants WRITE_DAC. The DACL borrows the live descriptor.
        assert_eq!(
            unsafe {
                SetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    dacl,
                    null_mut(),
                )
            },
            ERROR_SUCCESS
        );
    }

    fn test_destination(path: &Path) -> File {
        std::fs::write(path, "original contents").unwrap();
        OpenOptions::new().access_mode(FILE_GENERIC_READ | WRITE_DAC).open(path).unwrap()
    }

    #[test]
    fn windows_export_stage_applies_the_original_access_policy_before_data_and_after_rename() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("replace.csv");
        let source = test_destination(&destination);
        let (_, inherited) = read_policy(&source).unwrap();
        set_protected_dacl(&source, "D:P(A;;FA;;;OW)");
        let (_, restricted) = read_policy(&source).unwrap();
        assert_ne!(inherited.entries, restricted.entries);
        assert_eq!(inherited.owner, restricted.owner);
        assert!(restricted.protected);
        drop(source);

        let (stage, policy) = create_stage(&tempfile::Builder::new(), directory.path(), &destination).unwrap();
        assert_eq!(policy.as_ref(), Some(&restricted));
        let empty = File::open(&stage).unwrap();
        assert_eq!(empty.metadata().unwrap().len(), 0);
        assert_eq!(read_policy(&empty).unwrap().1, restricted);
        drop(empty);

        std::fs::write(&stage, "replacement contents").unwrap();
        confirm_stage(&destination, &File::open(&stage).unwrap(), policy.as_ref().unwrap()).unwrap();
        stage.persist(&destination).unwrap();
        assert_eq!(read_destination(&destination).unwrap().unwrap().1, restricted);
        assert_eq!(std::fs::read_to_string(destination).unwrap(), "replacement contents");
    }

    #[test]
    fn windows_export_stage_accepts_inherited_permissions_and_rejects_a_policy_change() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("inherited.csv");
        let source = test_destination(&destination);
        let (stage, policy) = create_stage(&tempfile::Builder::new(), directory.path(), &destination).unwrap();
        let stage_file = File::open(&stage).unwrap();
        let policy = policy.as_ref().unwrap();
        confirm_stage(&destination, &stage_file, policy).unwrap();

        set_protected_dacl(&source, "D:P(A;;FA;;;OW)");
        let error = confirm_stage(&destination, &stage_file, policy).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(std::fs::read_to_string(&destination).unwrap(), "original contents");

        drop(stage_file);
        stage.close().unwrap();
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn windows_export_stage_rechecks_destination_policy_after_the_publication_callback() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("inherited.csv");
        let source = test_destination(&destination);
        let target = super::super::StagedExportTarget::new(&destination).unwrap();
        let staged = target.path().to_path_buf();
        std::fs::write(&staged, "replacement contents").unwrap();

        let completion = target.commit_with_completion_after(|| {
            set_protected_dacl(&source, "D:P(A;;FA;;;OW)");
            Ok(())
        });

        let error = completion.result.unwrap_err();
        assert!(error.contains("verify export destination permissions"), "{error}");
        assert!(completion.cleanup.is_ok());
        assert!(!staged.exists());
        assert_eq!(std::fs::read_to_string(destination).unwrap(), "original contents");
    }

    #[test]
    fn windows_export_stage_leaves_original_in_place_when_read_control_is_denied() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("blocked.csv");
        let mut source = test_destination(&destination);
        set_protected_dacl(&source, "D:P(D;;RC;;;OW)(A;;FA;;;OW)");

        let result = create_stage(&tempfile::Builder::new(), directory.path(), &destination);
        // The original handle retains its granted rights. Restore the fixture for clean teardown.
        set_protected_dacl(&source, "D:P(A;;FA;;;OW)");
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
        let mut original = String::new();
        source.seek(SeekFrom::Start(0)).unwrap();
        source.read_to_string(&mut original).unwrap();
        assert_eq!(original, "original contents");
    }
}
