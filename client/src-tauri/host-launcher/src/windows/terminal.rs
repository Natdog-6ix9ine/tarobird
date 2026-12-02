use super::*;
use std::{
    ffi::OsString,
    io::{self, Read, Write},
    mem::{size_of, zeroed},
    os::windows::{ffi::OsStrExt, io::FromRawHandle},
    sync::mpsc::{channel, Sender},
    thread,
};

const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x00080000;
const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x00020016;
const STD_INPUT_HANDLE: u32 = (-10i32) as u32;
const MAX_INPUT_BYTES: usize = 3 * 65536; // terminalInputSchema counts UTF-16 units.

#[repr(C)]
struct Coord {
    cols: i16,
    rows: i16,
}

#[repr(C)]
struct StartupInfoEx {
    base: StartupInfo,
    attributes: *mut c_void,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreatePipe(read: *mut Handle, write: *mut Handle, attrs: *const c_void, size: u32) -> i32;
    fn GetModuleHandleW(name: *const u16) -> Handle;
    fn GetProcAddress(module: Handle, name: *const u8) -> Handle;
    fn InitializeProcThreadAttributeList(
        list: *mut c_void,
        count: u32,
        flags: u32,
        size: *mut usize,
    ) -> i32;
    fn UpdateProcThreadAttribute(
        list: *mut c_void,
        flags: u32,
        attr: usize,
        value: Handle,
        size: usize,
        previous: Handle,
        previous_size: *mut usize,
    ) -> i32;
    fn DeleteProcThreadAttributeList(list: *mut c_void);
    fn TerminateJobObject(job: Handle, exit_code: u32) -> i32;
    fn GetStdHandle(index: u32) -> Handle;
    fn SetStdHandle(index: u32, handle: Handle) -> i32;
    fn SetConsoleCtrlHandler(
        handler: Option<unsafe extern "system" fn(u32) -> i32>,
        add: i32,
    ) -> i32;
    fn PeekNamedPipe(
        pipe: Handle,
        buffer: Handle,
        size: u32,
        count: *mut u32,
        available: *mut u32,
        left: *mut u32,
    ) -> i32;
    fn ReadFile(
        file: Handle,
        buffer: Handle,
        size: u32,
        count: *mut u32,
        overlapped: Handle,
    ) -> i32;
}

const READY_FD: i32 = 3;
type InvalidParameterHandler = extern "C" fn(*const u16, *const u16, *const u16, u32, usize);

extern "C" {
    fn _get_osfhandle(fd: i32) -> isize;
    fn _write(fd: i32, buffer: *const c_void, count: u32) -> i32;
    fn _close(fd: i32) -> i32;
    fn _set_thread_local_invalid_parameter_handler(
        handler: Option<InvalidParameterHandler>,
    ) -> Option<InvalidParameterHandler>;
}

struct ReadinessPipe;

impl ReadinessPipe {
    fn open() -> Result<Self, String> {
        // Node supplies fd 3 in the MSVCRT startup table. A manual invocation
        // without that descriptor should fail before opening a session.
        extern "C" fn ignore_invalid(
            _: *const u16,
            _: *const u16,
            _: *const u16,
            _: u32,
            _: usize,
        ) {
        }
        let handle = unsafe {
            let previous = _set_thread_local_invalid_parameter_handler(Some(ignore_invalid));
            let handle = _get_osfhandle(READY_FD);
            _set_thread_local_invalid_parameter_handler(previous);
            handle
        };
        if handle == -1 {
            return Err("terminal readiness pipe missing".into());
        }
        Ok(Self)
    }

    fn send_ready(self) -> Result<(), String> {
        if unsafe { _write(READY_FD, [1u8].as_ptr().cast(), 1) } != 1 {
            return Err("cannot signal terminal readiness".into());
        }
        Ok(())
    }
}

impl Drop for ReadinessPipe {
    fn drop(&mut self) {
        unsafe { _close(READY_FD) };
    }
}

type CreateConsole = unsafe extern "system" fn(Coord, Handle, Handle, u32, *mut Handle) -> i32;
type ResizeConsole = unsafe extern "system" fn(Handle, Coord) -> i32;
type CloseConsole = unsafe extern "system" fn(Handle);

struct PseudoConsole {
    handle: Handle,
    resize: ResizeConsole,
    close: CloseConsole,
}

impl PseudoConsole {
    fn open(size: Coord, input: &File, output: &File) -> Result<Self, String> {
        // Keep the service launcher loadable on Windows versions without ConPTY.
        let kernel = unsafe { GetModuleHandleW(wide("kernel32.dll").as_ptr()) };
        let create = unsafe { GetProcAddress(kernel, c"CreatePseudoConsole".as_ptr().cast()) };
        let resize = unsafe { GetProcAddress(kernel, c"ResizePseudoConsole".as_ptr().cast()) };
        let close = unsafe { GetProcAddress(kernel, c"ClosePseudoConsole".as_ptr().cast()) };
        if create.is_null() || resize.is_null() || close.is_null() {
            return Err("ConPTY is unavailable on this version of Windows".into());
        }
        let create = unsafe { std::mem::transmute::<Handle, CreateConsole>(create) };
        let resize = unsafe { std::mem::transmute::<Handle, ResizeConsole>(resize) };
        let close = unsafe { std::mem::transmute::<Handle, CloseConsole>(close) };
        let mut handle = null_mut();
        let status = unsafe {
            create(
                size,
                input.as_raw_handle(),
                output.as_raw_handle(),
                0,
                &mut handle,
            )
        };
        if status < 0 {
            return Err(format!("CreatePseudoConsole: HRESULT {status:#x}"));
        }
        Ok(Self {
            handle,
            resize,
            close,
        })
    }

    fn resize(&self, size: Coord) {
        unsafe { (self.resize)(self.handle, size) };
    }
}

impl Drop for PseudoConsole {
    fn drop(&mut self) {
        unsafe { (self.close)(self.handle) };
    }
}

struct Attributes(Vec<usize>);
impl Attributes {
    fn new(console: &PseudoConsole) -> Result<Self, String> {
        let mut bytes = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut bytes) };
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        if bytes == 0
            || unsafe {
                InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), 1, 0, &mut bytes)
            } == 0
        {
            return Err(error("InitializeProcThreadAttributeList"));
        }
        let mut attributes = Self(storage);
        if unsafe {
            UpdateProcThreadAttribute(
                attributes.pointer(),
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                console.handle,
                size_of::<Handle>(),
                null_mut(),
                null_mut(),
            )
        } == 0
        {
            return Err(error("UpdateProcThreadAttribute"));
        }
        Ok(attributes)
    }

    fn pointer(&mut self) -> *mut c_void {
        self.0.as_mut_ptr().cast()
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.pointer()) };
    }
}

fn pipe() -> Result<(File, File), String> {
    let (mut read, mut write) = (null_mut(), null_mut());
    if unsafe { CreatePipe(&mut read, &mut write, null(), 0) } == 0 {
        return Err(error("CreatePipe"));
    }
    Ok(unsafe { (File::from_raw_handle(read), File::from_raw_handle(write)) })
}

fn start_shell(
    console: &PseudoConsole,
    job: &OwnedHandle,
    command: &[OsString],
) -> Result<OwnedHandle, String> {
    let mut attributes = Attributes::new(console)?;
    let mut startup: StartupInfoEx = unsafe { zeroed() };
    startup.base.cb = size_of::<StartupInfoEx>() as u32;
    // The launcher has redirected stdio. Give the shell its ConPTY streams
    // instead of the launcher's control, output and diagnostic pipes.
    startup.base.flags = STARTF_USESTDHANDLES;
    startup.attributes = attributes.pointer();
    let mut parameters = crate::terminal_command_line::build(
        command.iter().map(|arg| arg.encode_wide().collect()),
    );
    let mut process: ProcessInformation = unsafe { zeroed() };
    if unsafe {
        CreateProcessW(
            null(),
            parameters.as_mut_ptr(),
            null(),
            null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED,
            null(),
            null(),
            &startup.base,
            &mut process,
        )
    } == 0
    {
        return Err(error("CreateProcess"));
    }
    let shell = OwnedHandle(process.process);
    let primary = OwnedHandle(process.thread);
    // Assign before the shell can create children, even children that detach from the console.
    if unsafe { AssignProcessToJobObject(job.0, shell.0) } == 0 {
        let message = error("AssignProcessToJobObject");
        unsafe { TerminateProcess(shell.0, 1) };
        return Err(message);
    }
    if unsafe { ResumeThread(primary.0) } == u32::MAX {
        return Err(error("ResumeThread"));
    }
    Ok(shell)
}

fn control_read(control: Handle, buffer: &mut [u8]) -> io::Result<Option<usize>> {
    let mut available = 0;
    let peeked = unsafe {
        PeekNamedPipe(
            control,
            null_mut(),
            0,
            null_mut(),
            &mut available,
            null_mut(),
        )
    };
    if peeked == 0 {
        return match io::Error::last_os_error() {
            err if matches!(err.raw_os_error(), Some(109 | 232)) => Ok(None),
            err => Err(err),
        };
    }
    if available == 0 {
        return Ok(Some(0));
    }
    let mut count = 0;
    let size = available.min(buffer.len() as u32);
    if unsafe {
        ReadFile(
            control,
            buffer.as_mut_ptr().cast(),
            size,
            &mut count,
            null_mut(),
        )
    } == 0
    {
        return match io::Error::last_os_error() {
            err if matches!(err.raw_os_error(), Some(109 | 232)) => Ok(None),
            err => Err(err),
        };
    }
    Ok((count != 0).then_some(count as usize))
}

fn process_control(
    frames: &mut Vec<u8>,
    console: &PseudoConsole,
    input: &Sender<Vec<u8>>,
) -> Result<bool, String> {
    let mut pending = frames.as_slice();
    while pending.len() >= 5 {
        match pending[0] {
            b'i' => {
                let size = u32::from_le_bytes(pending[1..5].try_into().unwrap()) as usize;
                if size > MAX_INPUT_BYTES {
                    return Err("terminal input exceeds frame limit".into());
                }
                if pending.len() < 5 + size {
                    break;
                }
                let _ = input.send(pending[5..5 + size].to_vec());
                pending = &pending[5 + size..];
            }
            b'r' => {
                let cols = i16::from_le_bytes([pending[1], pending[2]]);
                let rows = i16::from_le_bytes([pending[3], pending[4]]);
                if cols > 0 && rows > 0 {
                    console.resize(Coord { cols, rows });
                }
                pending = &pending[5..];
            }
            b'x' => return Ok(true),
            _ => return Err("invalid terminal control frame".into()),
        }
    }
    let consumed = frames.len() - pending.len();
    frames.drain(..consumed);
    Ok(false)
}

fn supervise(
    control: Handle,
    shell: &OwnedHandle,
    job: &OwnedHandle,
    console: &PseudoConsole,
    input: &Sender<Vec<u8>>,
) -> Result<u32, String> {
    let mut frames = Vec::new();
    let mut buffer = [0u8; 8192];
    let mut wait_ms = 0;
    loop {
        match unsafe { WaitForSingleObject(shell.0, wait_ms) } {
            WAIT_OBJECT_0 => break,
            WAIT_TIMEOUT => {}
            _ => return Err(error("WaitForSingleObject")),
        }
        let should_close = match control_read(control, &mut buffer)
            .map_err(|err| format!("terminal control: {err}"))?
        {
            // A broken controller pipe also closes the job if the Node host disappears.
            None => true,
            Some(0) => {
                wait_ms = 20;
                false
            }
            Some(count) => {
                wait_ms = 0;
                frames.extend_from_slice(&buffer[..count]);
                process_control(&mut frames, console, input)?
            }
        };
        if should_close {
            if unsafe { TerminateJobObject(job.0, 1) } == 0 {
                return Err(error("TerminateJobObject"));
            }
            if unsafe { WaitForSingleObject(shell.0, u32::MAX) } != WAIT_OBJECT_0 {
                return Err(error("WaitForSingleObject"));
            }
            break;
        }
    }
    let mut code = 0;
    if unsafe { GetExitCodeProcess(shell.0, &mut code) } == 0 {
        return Err(error("GetExitCodeProcess"));
    }
    Ok(code)
}

pub fn run_terminal(args: &[OsString]) -> Result<u32, String> {
    let [cols, rows, command @ ..] = args else {
        return Err("terminal arguments missing".into());
    };
    let dimension = |arg: &OsString| {
        arg.to_str()
            .and_then(|s| s.parse::<i16>().ok())
            .filter(|n| *n > 0)
    };
    let (Some(cols), Some(rows)) = (dimension(cols), dimension(rows)) else {
        return Err("invalid terminal dimensions".into());
    };
    if command.is_empty() {
        return Err("terminal command missing".into());
    }

    let readiness = ReadinessPipe::open()?;
    // Conhost can read the launcher's redirected stdin during console creation.
    // Retain that pipe for our control frames and keep it out of the console's stdio.
    let control = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
    if control.is_null() || control as isize == -1 {
        return Err("terminal control pipe missing".into());
    }
    if unsafe { SetStdHandle(STD_INPUT_HANDLE, null_mut()) } == 0 {
        return Err(error("SetStdHandle"));
    }
    // Node starts this launcher in a detached process group. Re-enable Ctrl+C
    // before creating the console and shell so foreground commands can be interrupted.
    if unsafe { SetConsoleCtrlHandler(None, 0) } == 0 {
        return Err(error("SetConsoleCtrlHandler"));
    }
    let job = create_kill_on_close_job()?;
    let (input_read, mut input_write) = pipe()?;
    let (mut output_read, output_write) = pipe()?;
    let console = PseudoConsole::open(Coord { cols, rows }, &input_read, &output_write)?;

    // Drain on a separate thread, including the final frame written by ClosePseudoConsole.
    let output = thread::spawn(move || -> io::Result<()> {
        let mut stdout = io::stdout().lock();
        let mut buffer = [0u8; 8192];
        loop {
            let count = match output_read.read(&mut buffer) {
                Err(err) if matches!(err.raw_os_error(), Some(109 | 232)) => return Ok(()),
                result => result?,
            };
            if count == 0 {
                return Ok(());
            }
            stdout.write_all(&buffer[..count])?;
            stdout.flush()?;
        }
    });
    let shell = start_shell(&console, &job, command);
    drop(input_read);
    drop(output_write);
    let (send, recv) = channel::<Vec<u8>>();
    let input = thread::spawn(move || {
        for bytes in recv {
            if input_write.write_all(&bytes).is_err() {
                break;
            }
        }
    });
    let result = shell.and_then(|shell| {
        // start_shell attached the console in CreateProcessW, assigned the
        // suspended shell to the job and successfully resumed its thread.
        readiness.send_ready()?;
        supervise(control, &shell, &job, &console, &send)
    });
    drop(send);
    drop(job);
    drop(console);
    let input_result = input
        .join()
        .map_err(|_| "terminal input writer panicked".to_owned());
    let output_result = output
        .join()
        .map_err(|_| "terminal output reader panicked".to_owned())
        .and_then(|read| read.map_err(|err| format!("terminal output: {err}")));
    let code = result?;
    input_result?;
    output_result?;
    Ok(code)
}
