use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_millis(95);

pub fn ports() -> Vec<String> {
    let mut ports: Vec<_> = fs::read_dir("/dev")
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("cu.usbmodem")
        })
        .filter_map(|entry| entry.path().into_os_string().into_string().ok())
        .collect();
    ports.sort();
    ports
}

pub struct Bus {
    file: File,
    pending: Vec<u8>,
}

impl Bus {
    pub fn open(path: &str) -> io::Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
            .open(path)?;
        let fd = file.as_raw_fd();

        // SAFETY: fd remains owned by file, and tcgetattr initializes settings on success.
        unsafe {
            if libc::ioctl(fd, libc::TIOCEXCL as libc::c_ulong) == -1 {
                return Err(io::Error::last_os_error());
            }
            let mut settings = std::mem::MaybeUninit::<libc::termios>::uninit();
            if libc::tcgetattr(fd, settings.as_mut_ptr()) == -1 {
                return Err(io::Error::last_os_error());
            }
            let mut settings = settings.assume_init();
            libc::cfmakeraw(&mut settings);
            settings.c_cflag |= libc::CLOCAL | libc::CREAD;
            if libc::cfsetspeed(&mut settings, libc::B115200) == -1
                || libc::tcsetattr(fd, libc::TCSANOW, &settings) == -1
            {
                return Err(io::Error::last_os_error());
            }
            libc::tcflush(fd, libc::TCIOFLUSH);
        }

        let mut bus = Self {
            file,
            pending: Vec::new(),
        };
        bus.command(b"C\r")?;
        if bus.transact_version()?.is_none() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "适配器未返回 SLCAN 固件版本",
            ));
        }
        Ok(bus)
    }

    pub fn configure(&mut self, fast: bool) -> io::Result<()> {
        let bitrate = if fast { b"S6\r" } else { b"S5\r" };
        for command in [b"C\r".as_slice(), bitrate, b"M0\r", b"A0\r", b"O\r"] {
            self.command(command)?;
        }
        self.pending.clear();
        Ok(())
    }

    fn command(&mut self, command: &[u8]) -> io::Result<()> {
        self.file.write_all(command)?;
        std::thread::sleep(Duration::from_millis(25));
        Ok(())
    }

    fn transact_version(&mut self) -> io::Result<Option<String>> {
        self.file.write_all(b"V\r")?;
        let deadline = Instant::now() + Duration::from_millis(450);
        while let Some(line) = self.line(deadline)? {
            let version = String::from_utf8_lossy(&line);
            if version.to_ascii_lowercase().contains("canable")
                || (version.starts_with('V') && version.len() > 3)
            {
                return Ok(Some(version.into_owned()));
            }
        }
        Ok(None)
    }

    fn line(&mut self, deadline: Instant) -> io::Result<Option<Vec<u8>>> {
        loop {
            if let Some(end) = self.pending.iter().position(|byte| *byte == b'\r') {
                let mut line: Vec<_> = self.pending.drain(..=end).collect();
                line.pop();
                return Ok(Some(line));
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Ok(None);
            };
            let mut poll = libc::pollfd {
                fd: self.file.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            // SAFETY: poll is a valid pointer to one initialized descriptor.
            let result = unsafe { libc::poll(&mut poll, 1, (remaining.as_millis() + 1) as i32) };
            if result == -1 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error);
            }
            if result == 0 {
                return Ok(None);
            }
            if poll.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "CANable 串口已断开",
                ));
            }
            let mut bytes = [0; 512];
            match self.file.read(&mut bytes) {
                Ok(0) => return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "串口已关闭")),
                Ok(count) => {
                    self.pending.extend_from_slice(&bytes[..count]);
                    if self.pending.len() > 8192 {
                        self.pending.clear();
                    }
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) => {}
                Err(error) => return Err(error),
            }
        }
    }

    fn send(&mut self, address: u32, data: &[u8]) -> io::Result<()> {
        use std::fmt::Write as _;
        let mut frame = if address <= 0x7FF {
            format!("t{address:03X}8")
        } else {
            format!("T{address:08X}8")
        };
        for index in 0..8 {
            write!(frame, "{:02X}", data.get(index).copied().unwrap_or(0)).unwrap();
        }
        frame.push('\r');
        self.file.write_all(frame.as_bytes())
    }

    pub fn obd_controllers(&mut self, extended: bool) -> io::Result<BTreeMap<u32, u32>> {
        let tx = if extended { 0x18DB33F1 } else { 0x7DF };
        self.send(tx, &[2, 1, 0])?;
        let deadline = Instant::now() + Duration::from_millis(170);
        let mut controllers = BTreeMap::new();
        while let Some(line) = self.line(deadline)? {
            let Some((id, data)) = parse_frame(&line) else {
                continue;
            };
            let addressed = if extended {
                id >> 8 == 0x18DAF1
            } else {
                (0x7E8..=0x7EF).contains(&id)
            };
            if addressed && data.starts_with(&[6, 0x41, 0]) {
                if let Some(bitmap) = data.get(3..7) {
                    controllers.insert(id, u32::from_be_bytes(bitmap.try_into().unwrap()));
                }
            }
        }
        Ok(controllers)
    }

    pub fn read(&mut self, tx: u32, rx: u32, request: &[u8]) -> io::Result<Option<Vec<u8>>> {
        let mut frame = vec![request.len() as u8];
        frame.extend(request);
        self.send(tx, &frame)?;
        let mut expected = request.to_vec();
        expected[0] += 0x40;
        let deadline = Instant::now() + WAIT;
        let mut transfer: Option<(usize, u8, Vec<u8>)> = None;
        while let Some(line) = self.line(deadline)? {
            let Some((id, data)) = parse_frame(&line) else {
                continue;
            };
            if id != rx {
                continue;
            }
            let Some(&header) = data.first() else {
                continue;
            };
            match header >> 4 {
                0 if (header as usize) < data.len() => {
                    let payload = &data[1..1 + header as usize];
                    if let Some(value) = payload.strip_prefix(expected.as_slice()) {
                        return Ok(Some(value.to_vec()));
                    }
                    if payload.starts_with(&[0x7F, request[0]]) && payload.get(2) != Some(&0x78) {
                        return Ok(None);
                    }
                }
                1 if data.len() >= 2 && data[2..].starts_with(&expected) => {
                    let length = (((header & 15) as usize) << 8) | data[1] as usize;
                    transfer = Some((length, 1, data[2..].to_vec()));
                    self.send(tx, &[0x30, 0, 0])?;
                }
                2 => {
                    if let Some((size, sequence, payload)) = transfer.as_mut() {
                        if header & 15 != *sequence {
                            return Ok(None);
                        }
                        payload.extend_from_slice(&data[1..]);
                        if payload.len() >= *size && *size >= expected.len() {
                            return Ok(Some(payload[expected.len()..*size].to_vec()));
                        }
                        *sequence = (*sequence + 1) & 15;
                    }
                }
                _ => {}
            }
        }
        Ok(None)
    }
}

impl Drop for Bus {
    fn drop(&mut self) {
        let _ = self.command(b"C\r");
    }
}

fn parse_frame(line: &[u8]) -> Option<(u32, Vec<u8>)> {
    let text = std::str::from_utf8(line).ok()?;
    if !text.is_ascii() {
        return None;
    }
    let width = match line.first()? {
        b't' => 3,
        b'T' => 8,
        _ => return None,
    };
    let id = u32::from_str_radix(text.get(1..1 + width)?, 16).ok()?;
    let offset = 2 + width;
    let len = usize::from_str_radix(text.get(offset - 1..offset)?, 16).ok()?;
    if len > 8 || text.len() != offset + len * 2 {
        return None;
    }
    let data = (0..len)
        .map(|index| u8::from_str_radix(&text[offset + index * 2..offset + 2 + index * 2], 16))
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    Some((id, data))
}
