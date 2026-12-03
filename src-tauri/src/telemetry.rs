use crate::can::Bus;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone, Serialize)]
pub struct Reading {
    value: f64,
    at: u64,
}

#[derive(Clone, Default, Serialize)]
pub struct Snapshot {
    #[serde(default)]
    status: Status,
    error: Option<String>,
    readings: BTreeMap<&'static str, Reading>,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    #[default]
    Disconnected,
    Connecting,
    Live,
    Waiting,
    Error,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Profile {
    Generic,
    AudiA5,
}

#[derive(Default)]
pub struct Telemetry {
    snapshot: Arc<Mutex<Snapshot>>,
    worker: Mutex<Option<Worker>>,
}

struct Worker {
    stop: Arc<AtomicBool>,
    handle: JoinHandle<()>,
}

impl Worker {
    fn stop(self) {
        self.stop.store(true, Ordering::Relaxed);
        let _ = self.handle.join();
    }
}

impl Telemetry {
    pub fn start(&self, port: String, profile: Profile) -> Result<(), String> {
        let mut worker = self.worker.lock().unwrap();
        if let Some(previous) = worker.take() {
            previous.stop();
        }
        *self.snapshot.lock().unwrap() = Snapshot {
            status: Status::Connecting,
            ..Snapshot::default()
        };
        let snapshot = Arc::clone(&self.snapshot);
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = Arc::clone(&stop);
        let handle = thread::Builder::new()
            .name("canable-telemetry".into())
            .spawn(move || {
                if let Err(error) = sample(&port, profile, &snapshot, &stopped) {
                    let mut current = snapshot.lock().unwrap();
                    current.status = Status::Error;
                    current.error = Some(error.to_string());
                }
            })
            .map_err(|error| {
                let mut snapshot = self.snapshot.lock().unwrap();
                snapshot.status = Status::Error;
                snapshot.error = Some(error.to_string());
                error.to_string()
            })?;
        *worker = Some(Worker { stop, handle });
        Ok(())
    }

    pub fn stop(&self) {
        let mut active = self.worker.lock().unwrap();
        if let Some(worker) = active.take() {
            worker.stop();
        }
        *self.snapshot.lock().unwrap() = Snapshot::default();
    }

    pub fn snapshot(&self) -> Snapshot {
        self.snapshot.lock().unwrap().clone()
    }
}

impl Drop for Telemetry {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.get_mut().unwrap().take() {
            worker.stop();
        }
    }
}

#[derive(Clone, Copy)]
struct Sensor {
    key: &'static str,
    tx: u32,
    rx: u32,
    request: &'static [u8],
    period: Duration,
    decode: fn(&[u8]) -> Option<f64>,
}

const fn obd(
    key: &'static str,
    request: &'static [u8],
    ms: u64,
    decode: fn(&[u8]) -> Option<f64>,
) -> Sensor {
    uds(key, 0x7E0, 0x7E8, request, ms, decode)
}

const fn uds(
    key: &'static str,
    tx: u32,
    rx: u32,
    request: &'static [u8],
    ms: u64,
    decode: fn(&[u8]) -> Option<f64>,
) -> Sensor {
    Sensor {
        key,
        tx,
        rx,
        request,
        period: Duration::from_millis(ms),
        decode,
    }
}

fn byte(data: &[u8]) -> Option<f64> {
    data.first().map(|&number| f64::from(number))
}

fn word(data: &[u8]) -> Option<f64> {
    Some(f64::from(u16::from_be_bytes(
        data.get(..2)?.try_into().ok()?,
    )))
}

fn temperature(data: &[u8]) -> Option<f64> {
    Some(byte(data)? - 40.0)
}

fn percent(data: &[u8]) -> Option<f64> {
    Some(byte(data)? * 100.0 / 255.0)
}

fn wheel(data: &[u8]) -> Option<f64> {
    Some(word(data)? / 10.0)
}

const STANDARD: &[Sensor] = &[
    obd("rpm", &[1, 0x0C], 300, |d| Some(word(d)? / 4.0)),
    obd("speed", &[1, 0x0D], 300, byte),
    obd("coolant", &[1, 0x05], 950, temperature),
    obd("intake", &[1, 0x0F], 950, temperature),
    obd("throttle", &[1, 0x11], 600, percent),
    obd("load", &[1, 0x04], 600, percent),
    obd("fuel", &[1, 0x2F], 2200, percent),
    obd("manifold", &[1, 0x0B], 600, byte),
    obd("module_voltage", &[1, 0x42], 1700, |d| {
        Some(word(d)? / 1000.0)
    }),
    obd("ambient", &[1, 0x46], 2200, temperature),
    obd("pedal", &[1, 0x49], 700, percent),
    obd("oil", &[1, 0x5C], 1400, temperature),
];

const AUDI_A5: &[Sensor] = &[
    uds("oil", 0x7E0, 0x7E8, &[0x22, 0x11, 0xBD], 1400, |d| {
        let value = word(d)? / 10.0 - 273.1;
        (-60.0..150.0).contains(&value).then_some(value)
    }),
    uds(
        "transmission",
        0x7E1,
        0x7E9,
        &[0x22, 0x21, 0x04],
        1400,
        temperature,
    ),
    uds("battery", 0x710, 0x77A, &[0x22, 0x2A, 0x07], 1400, |d| {
        Some(word(d)? / 1000.0 + 4.0)
    }),
    uds(
        "battery_soc",
        0x710,
        0x77A,
        &[0x22, 0x2A, 0x0C],
        2600,
        |d| byte(d).filter(|v| *v <= 100.0),
    ),
    uds("wheel_fl", 0x7E1, 0x7E9, &[0x22, 0x10, 0x02], 850, wheel),
    uds("wheel_fr", 0x7E1, 0x7E9, &[0x22, 0x10, 0x01], 850, wheel),
    uds("wheel_rl", 0x7E1, 0x7E9, &[0x22, 0x10, 0x04], 850, wheel),
    uds("wheel_rr", 0x7E1, 0x7E9, &[0x22, 0x10, 0x03], 850, wheel),
    uds("steering", 0x713, 0x77D, &[0x22, 0x2B, 0x29], 800, |d| {
        let angle = i16::from_be_bytes(d.get(..2)?.try_into().ok()?);
        Some((f64::from(angle) / 1000.0).to_degrees())
    }),
];

fn physical_request(response: u32) -> u32 {
    if response <= 0x7FF {
        response - 8
    } else {
        0x18DA00F1 | ((response & 0xFF) << 8)
    }
}

fn discover(bus: &mut Bus, profile: Profile, stop: &AtomicBool) -> std::io::Result<Vec<Sensor>> {
    for fast in [true, false] {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        bus.configure(fast)?;
        for extended in [false, true] {
            if stop.load(Ordering::Relaxed) {
                return Ok(Vec::new());
            }
            let mut selected = BTreeMap::new();
            for (rx, first_page) in bus.obd_controllers(extended)? {
                if stop.load(Ordering::Relaxed) {
                    return Ok(Vec::new());
                }
                let tx = physical_request(rx);
                let mut pages = [first_page, 0, 0];
                for index in 1..pages.len() {
                    if pages[index - 1] & 1 == 0 {
                        break;
                    }
                    let page = (index * 32) as u8;
                    if let Some(bytes) = bus.read(tx, rx, &[1, page])? {
                        if let Ok(bitmap) = bytes.try_into() {
                            pages[index] = u32::from_be_bytes(bitmap);
                        }
                    }
                }
                for &sensor in STANDARD {
                    let pid = usize::from(sensor.request[1]) - 1;
                    if pages[pid / 32] & (1 << (31 - pid % 32)) != 0 {
                        selected
                            .entry(sensor.key)
                            .or_insert(Sensor { tx, rx, ..sensor });
                    }
                }
            }
            if !selected.is_empty() {
                if profile == Profile::AudiA5 && fast && !extended {
                    for &sensor in AUDI_A5 {
                        if sensor.key != "oil" || !selected.contains_key("oil") {
                            selected.insert(sensor.key, sensor);
                        }
                    }
                }
                return Ok(selected.into_values().collect());
            }
        }
    }
    Ok(Vec::new())
}

fn sample(
    port: &str,
    profile: Profile,
    snapshot: &Mutex<Snapshot>,
    stop: &AtomicBool,
) -> std::io::Result<()> {
    let mut bus = Bus::open(port)?;
    while !stop.load(Ordering::Relaxed) {
        let sensors = discover(&mut bus, profile, stop)?;
        if !sensors.is_empty() {
            poll_sensors(&mut bus, &sensors, snapshot, stop)?;
        }
        let mut state = snapshot.lock().unwrap();
        state.status = Status::Waiting;
        state.readings.clear();
    }
    Ok(())
}

fn poll_sensors(
    bus: &mut Bus,
    sensors: &[Sensor],
    snapshot: &Mutex<Snapshot>,
    stop: &AtomicBool,
) -> std::io::Result<()> {
    let start = Instant::now();
    let mut due = vec![start; sensors.len()];
    let mut last_reply = start;
    while !stop.load(Ordering::Relaxed) {
        let (index, &scheduled) = due
            .iter()
            .enumerate()
            .min_by_key(|(_, time)| **time)
            .unwrap();
        let now = Instant::now();
        if scheduled > now {
            thread::sleep((scheduled - now).min(Duration::from_millis(25)));
            continue;
        }

        let sensor = &sensors[index];
        let response = bus.read(sensor.tx, sensor.rx, sensor.request)?;
        let sampled = Instant::now();
        let timeout = response.is_none();
        due[index] = sampled
            + if timeout {
                sensor.period.max(Duration::from_secs(3))
            } else {
                sensor.period
            };
        if response.is_some() {
            last_reply = sampled;
        } else if sampled - last_reply >= Duration::from_secs(3) {
            break;
        }
        {
            let mut state = snapshot.lock().unwrap();
            if response.is_some() {
                state.status = Status::Live;
            }
            if let Some(value) = response.as_deref().and_then(sensor.decode) {
                let at = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64;
                state.readings.insert(sensor.key, Reading { value, at });
            } else if response.is_some() {
                state.readings.remove(sensor.key);
            }
        }
        thread::sleep(Duration::from_millis(22));
    }
    Ok(())
}
