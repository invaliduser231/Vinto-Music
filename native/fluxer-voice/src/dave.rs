use std::ffi::{CString, c_char, c_int, c_void};
use std::hash::Hasher;
use std::ptr;

use openssl_sys as _;
use siphasher::sip::SipHasher13;

type Handle = *mut c_void;

const CODEC_OPUS: c_int = 1;
const MEDIA_AUDIO: c_int = 0;

unsafe extern "C" {
    fn daveFree(ptr: *mut c_void);
    fn daveSetLogSinkCallback(
        callback: Option<extern "C" fn(c_int, *const c_char, c_int, *const c_char)>,
    );
    fn daveSessionCreate(
        context: *mut c_void,
        auth_session_id: *const c_char,
        callback: Option<extern "C" fn(*const c_char, *const c_char, *mut c_void)>,
        user_data: *mut c_void,
    ) -> Handle;
    fn daveSessionDestroy(session: Handle);
    fn daveSessionInit(session: Handle, version: u16, group_id: u64, self_user_id: *const c_char);
    fn daveSessionSetExternalSender(session: Handle, data: *const u8, length: usize);
    fn daveSessionProcessProposals(
        session: Handle,
        proposals: *const u8,
        length: usize,
        recognized: *const *const c_char,
        recognized_length: usize,
        output: *mut *mut u8,
        output_length: *mut usize,
    );
    fn daveSessionProcessCommit(session: Handle, commit: *const u8, length: usize) -> Handle;
    fn daveSessionProcessWelcome(
        session: Handle,
        welcome: *const u8,
        length: usize,
        recognized: *const *const c_char,
        recognized_length: usize,
    ) -> Handle;
    fn daveSessionGetMarshalledKeyPackage(
        session: Handle,
        output: *mut *mut u8,
        length: *mut usize,
    );
    fn daveSessionGetKeyRatchet(session: Handle, user_id: *const c_char) -> Handle;
    fn daveKeyRatchetDestroy(ratchet: Handle);
    fn daveCommitResultIsFailed(result: Handle) -> bool;
    fn daveCommitResultIsIgnored(result: Handle) -> bool;
    fn daveCommitResultDestroy(result: Handle);
    fn daveWelcomeResultDestroy(result: Handle);
    fn daveEncryptorCreate() -> Handle;
    fn daveEncryptorDestroy(encryptor: Handle);
    fn daveEncryptorSetKeyRatchet(encryptor: Handle, ratchet: Handle);
    fn daveEncryptorSetPassthroughMode(encryptor: Handle, passthrough: bool);
    fn daveEncryptorAssignSsrcToCodec(encryptor: Handle, ssrc: u32, codec: c_int);
    fn daveEncryptorGetMaxCiphertextByteSize(
        encryptor: Handle,
        media: c_int,
        frame_size: usize,
    ) -> usize;
    fn daveEncryptorHasKeyRatchet(encryptor: Handle) -> bool;
    fn daveEncryptorIsPassthroughMode(encryptor: Handle) -> bool;
    fn daveEncryptorEncrypt(
        encryptor: Handle,
        media: c_int,
        ssrc: u32,
        frame: *const u8,
        frame_length: usize,
        output: *mut u8,
        capacity: usize,
        written: *mut usize,
    ) -> c_int;
    fn daveDecryptorCreate() -> Handle;
    fn daveDecryptorDestroy(decryptor: Handle);
    fn daveDecryptorTransitionToKeyRatchet(decryptor: Handle, ratchet: Handle);
    fn daveDecryptorTransitionToPassthroughMode(decryptor: Handle, passthrough: bool);
    fn daveDecryptorDecrypt(
        decryptor: Handle,
        media: c_int,
        frame: *const u8,
        frame_length: usize,
        output: *mut u8,
        capacity: usize,
        written: *mut usize,
    ) -> c_int;
    fn daveDecryptorGetMaxPlaintextByteSize(
        decryptor: Handle,
        media: c_int,
        frame_size: usize,
    ) -> usize;
}

extern "C" fn discard_log(_: c_int, _: *const c_char, _: c_int, _: *const c_char) {}

pub fn silence_logs() {
    unsafe { daveSetLogSinkCallback(Some(discard_log)) }
}

pub fn member_id(user_id: &str, connection_id: &str) -> u64 {
    let mut hasher = SipHasher13::new_with_keys(0x9E37_79B9_7F4A_7C15, 0xC2B2_AE3D_27D4_EB4F);
    hasher.write(format!("{user_id}:{connection_id}").as_bytes());
    hasher.finish() | 1
}

fn take_bytes(data: *mut u8, length: usize) -> Option<Vec<u8>> {
    if data.is_null() {
        return None;
    }
    let bytes = unsafe { std::slice::from_raw_parts(data, length) }.to_vec();
    unsafe { daveFree(data.cast()) };
    (!bytes.is_empty()).then_some(bytes)
}

struct Names {
    _owned: Vec<CString>,
    pointers: Vec<*const c_char>,
}

impl Names {
    fn new(members: &[u64]) -> Self {
        let owned: Vec<CString> = members
            .iter()
            .map(|member| CString::new(member.to_string()).unwrap_or_default())
            .collect();
        let pointers = owned.iter().map(|name| name.as_ptr()).collect();
        Self { _owned: owned, pointers }
    }
}

pub struct KeyRatchet(Handle);

unsafe impl Send for KeyRatchet {}

impl Drop for KeyRatchet {
    fn drop(&mut self) {
        unsafe { daveKeyRatchetDestroy(self.0) }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CommitOutcome {
    Applied,
    Ignored,
    Failed,
}

pub struct Session(Handle);

unsafe impl Send for Session {}

impl Session {
    pub fn new() -> Self {
        Self(unsafe { daveSessionCreate(ptr::null_mut(), ptr::null(), None, ptr::null_mut()) })
    }

    pub fn init(&mut self, version: u16, group_id: u64, self_id: u64) {
        let name = CString::new(self_id.to_string()).unwrap_or_default();
        unsafe { daveSessionInit(self.0, version, group_id, name.as_ptr()) }
    }

    pub fn set_external_sender(&mut self, package: &[u8]) {
        unsafe { daveSessionSetExternalSender(self.0, package.as_ptr(), package.len()) }
    }

    pub fn key_package(&mut self) -> Option<Vec<u8>> {
        let (mut data, mut length) = (ptr::null_mut(), 0);
        unsafe { daveSessionGetMarshalledKeyPackage(self.0, &mut data, &mut length) };
        take_bytes(data, length)
    }

    pub fn process_proposals(&mut self, proposals: &[u8], recognized: &[u64]) -> Option<Vec<u8>> {
        let names = Names::new(recognized);
        let (mut data, mut length) = (ptr::null_mut(), 0);
        unsafe {
            daveSessionProcessProposals(
                self.0,
                proposals.as_ptr(),
                proposals.len(),
                names.pointers.as_ptr(),
                names.pointers.len(),
                &mut data,
                &mut length,
            )
        };
        take_bytes(data, length)
    }

    pub fn process_commit(&mut self, commit: &[u8]) -> CommitOutcome {
        unsafe {
            let result = daveSessionProcessCommit(self.0, commit.as_ptr(), commit.len());
            if result.is_null() {
                return CommitOutcome::Failed;
            }
            let outcome = if daveCommitResultIsFailed(result) {
                CommitOutcome::Failed
            } else if daveCommitResultIsIgnored(result) {
                CommitOutcome::Ignored
            } else {
                CommitOutcome::Applied
            };
            daveCommitResultDestroy(result);
            outcome
        }
    }

    pub fn process_welcome(&mut self, welcome: &[u8], recognized: &[u64]) -> bool {
        let names = Names::new(recognized);
        unsafe {
            let result = daveSessionProcessWelcome(
                self.0,
                welcome.as_ptr(),
                welcome.len(),
                names.pointers.as_ptr(),
                names.pointers.len(),
            );
            if result.is_null() {
                return false;
            }
            daveWelcomeResultDestroy(result);
            true
        }
    }

    pub fn key_ratchet(&mut self, member: u64) -> Option<KeyRatchet> {
        let name = CString::new(member.to_string()).unwrap_or_default();
        let ratchet = unsafe { daveSessionGetKeyRatchet(self.0, name.as_ptr()) };
        (!ratchet.is_null()).then_some(KeyRatchet(ratchet))
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        unsafe { daveSessionDestroy(self.0) }
    }
}

pub struct Encryptor(Handle);

unsafe impl Send for Encryptor {}

impl Encryptor {
    pub fn new() -> Self {
        Self(unsafe { daveEncryptorCreate() })
    }

    pub fn assign_opus(&mut self, ssrc: u32) {
        unsafe { daveEncryptorAssignSsrcToCodec(self.0, ssrc, CODEC_OPUS) }
    }

    pub fn set_ratchet(&mut self, ratchet: Option<&KeyRatchet>) {
        unsafe {
            daveEncryptorSetKeyRatchet(self.0, ratchet.map_or(ptr::null_mut(), |ratchet| ratchet.0))
        }
    }

    pub fn set_passthrough(&mut self, passthrough: bool) {
        unsafe { daveEncryptorSetPassthroughMode(self.0, passthrough) }
    }

    pub fn ready(&self) -> bool {
        unsafe { daveEncryptorIsPassthroughMode(self.0) || daveEncryptorHasKeyRatchet(self.0) }
    }

    pub fn encrypt(&mut self, ssrc: u32, frame: &[u8]) -> Option<Vec<u8>> {
        unsafe {
            let capacity = daveEncryptorGetMaxCiphertextByteSize(self.0, MEDIA_AUDIO, frame.len());
            let mut output = vec![0; capacity];
            let mut written = 0;
            let code = daveEncryptorEncrypt(
                self.0,
                MEDIA_AUDIO,
                ssrc,
                frame.as_ptr(),
                frame.len(),
                output.as_mut_ptr(),
                capacity,
                &mut written,
            );
            output.truncate(written);
            (code == 0 && written > 0).then_some(output)
        }
    }
}

impl Drop for Encryptor {
    fn drop(&mut self) {
        unsafe { daveEncryptorDestroy(self.0) }
    }
}

pub struct Decryptor(Handle);

unsafe impl Send for Decryptor {}

impl Decryptor {
    pub fn new(passthrough: bool) -> Self {
        let decryptor = Self(unsafe { daveDecryptorCreate() });
        unsafe { daveDecryptorTransitionToPassthroughMode(decryptor.0, passthrough) };
        decryptor
    }

    pub fn transition(&mut self, ratchet: &KeyRatchet) {
        unsafe { daveDecryptorTransitionToKeyRatchet(self.0, ratchet.0) }
    }

    pub fn decrypt(&mut self, frame: &[u8]) -> Option<Vec<u8>> {
        unsafe {
            let capacity = daveDecryptorGetMaxPlaintextByteSize(self.0, MEDIA_AUDIO, frame.len());
            let mut output = vec![0; capacity];
            let mut written = 0;
            let code = daveDecryptorDecrypt(
                self.0,
                MEDIA_AUDIO,
                frame.as_ptr(),
                frame.len(),
                output.as_mut_ptr(),
                capacity,
                &mut written,
            );
            output.truncate(written);
            (code == 0 && written > 0).then_some(output)
        }
    }
}

impl Drop for Decryptor {
    fn drop(&mut self) {
        unsafe { daveDecryptorDestroy(self.0) }
    }
}
