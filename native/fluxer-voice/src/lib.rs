mod audio;
mod dave;
mod realtime;
mod rtp;
mod tls;
mod transport;

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use napi::Status;
use napi::bindgen_prelude::{Buffer, Error, Int16Array, Result};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use parking_lot::Mutex;
use quinn::{Connection, ConnectionError};
use tokio::time::{MissedTickBehavior, interval};

use audio::{AudioSender, FRAME_MS, Tick};
use dave::{CommitOutcome, Decryptor, Encryptor, KeyRatchet, Session};
use rtp::TransportFeedback;

const FEEDBACK_INTERVAL: Duration = Duration::from_millis(100);
const REPORT_INTERVAL: Duration = Duration::from_secs(1);
const REPORT_ACTIVE_WINDOW: Duration = Duration::from_secs(5);
const DECODED_SAMPLES_MAX: usize = 5_760;
const SEND_LATE_LIMIT: Duration = Duration::from_millis(10);
const RECEIVE_GAP_LIMIT: Duration = Duration::from_millis(40);
const RECEIVE_GAP_IGNORED: Duration = Duration::from_millis(1_000);

type Events = ThreadsafeFunction<MediaEvent, (), MediaEvent, Status, false, true>;

#[napi(object)]
pub struct MediaOptions {
    pub host: String,
    pub port: u16,
    pub server_name: String,
    pub certificate_hashes: Option<Vec<String>>,
    pub connect_token: Buffer,
    pub ssrc: u32,
    pub bitrate: i32,
    pub receive_audio: bool,
}

#[napi(object)]
pub struct MediaEvent {
    #[napi(ts_type = "'audio' | 'silent' | 'closed'")]
    pub kind: String,
    pub ssrc: Option<u32>,
    pub samples: Option<Int16Array>,
    pub code: Option<u32>,
    pub reason: Option<String>,
}

impl MediaEvent {
    fn new(kind: &str) -> Self {
        Self { kind: kind.into(), ssrc: None, samples: None, code: None, reason: None }
    }
}

#[napi(object)]
pub struct MediaStats {
    pub packets_sent: u32,
    pub bytes_sent: u32,
    pub frames_without_key: u32,
    pub packets_received: u32,
    pub frames_decrypted: u32,
    pub rtt_ms: f64,
    pub packets_lost: f64,
    pub congestion_events: f64,
    pub congestion_window: f64,
    pub send_late_max_ms: f64,
    pub sends_late: u32,
    pub receive_gap_max_ms: f64,
    pub receive_gaps: u32,
}

#[derive(Default)]
struct Counters {
    packets: AtomicU32,
    payload_bytes: AtomicU32,
    without_key: AtomicU32,
    received: AtomicU32,
    decrypted: AtomicU32,
    send_late_max_us: AtomicU32,
    sends_late: AtomicU32,
    receive_gap_max_us: AtomicU32,
    receive_gaps: AtomicU32,
}

fn note_delay(delay: Duration, max: &AtomicU32, count: &AtomicU32, limit: Duration) {
    max.fetch_max(delay.as_micros().min(u128::from(u32::MAX)) as u32, Ordering::Relaxed);
    if delay > limit {
        count.fetch_add(1, Ordering::Relaxed);
    }
}

struct RemoteAudio {
    member: u64,
    last_arrival: Option<Instant>,
    decryptor: Decryptor,
    decoder: opus::Decoder,
}

struct Group {
    session: Session,
    pending: HashMap<u16, Option<KeyRatchet>>,
    self_member: u64,
    passthrough: bool,
}

struct Shared {
    connection: Connection,
    ssrc: u32,
    receive_audio: AtomicBool,
    sender: Mutex<AudioSender>,
    encryptor: Mutex<Encryptor>,
    group: Mutex<Group>,
    remotes: Mutex<HashMap<u32, RemoteAudio>>,
    counters: Counters,
    events: Events,
}

impl Shared {
    fn emit(&self, event: MediaEvent) {
        self.events.call(event, ThreadsafeFunctionCallMode::NonBlocking);
    }

    fn refresh_receivers(&self, group: &mut Group) {
        for remote in self.remotes.lock().values_mut() {
            if let Some(ratchet) = group.session.key_ratchet(remote.member) {
                remote.decryptor.transition(&ratchet);
            }
        }
    }
}

fn failure(message: impl Into<String>) -> Error {
    Error::new(Status::GenericFailure, message.into())
}

fn parse_id(value: &str) -> Result<u64> {
    value.parse().map_err(|_| failure("expected a decimal id"))
}

fn parse_ids(values: &[String]) -> Result<Vec<u64>> {
    values.iter().map(|value| parse_id(value)).collect()
}

#[napi]
pub fn dave_member_id(user_id: String, connection_id: String) -> String {
    dave::member_id(&user_id, &connection_id).to_string()
}

#[napi(object)]
pub struct RaisedThreads {
    pub matching: u32,
    pub raised: u32,
}

#[napi(object)]
pub struct AudioClock {
    pub late_max_ms: f64,
    pub late: u32,
}

#[napi]
pub fn audio_clock() -> AudioClock {
    let (late_max_ms, late) = realtime::clock();
    AudioClock { late_max_ms, late }
}

#[napi]
pub fn raise_audio_threads(prefixes: Vec<String>) -> RaisedThreads {
    let realtime::Raised { matching, raised } = realtime::raise_threads(&prefixes);
    RaisedThreads { matching, raised }
}

#[napi]
pub struct FluxerVoiceMedia {
    shared: Arc<Shared>,
}

#[napi]
pub async fn connect_media(options: MediaOptions, on_event: Events) -> Result<FluxerVoiceMedia> {
    dave::silence_logs();
    let target = transport::Target {
        host: options.host,
        port: options.port,
        server_name: options.server_name,
        pinned: options.certificate_hashes,
        token: options.connect_token.to_vec(),
    };
    let transport = realtime::spawn(transport::connect(target))
        .await
        .map_err(|error| failure(error.to_string()))?
        .map_err(failure)?;

    let mut encryptor = Encryptor::new();
    encryptor.assign_opus(options.ssrc);
    let shared = Arc::new(Shared {
        connection: transport.connection.clone(),
        ssrc: options.ssrc,
        receive_audio: AtomicBool::new(options.receive_audio),
        sender: Mutex::new(AudioSender::new(options.bitrate).map_err(|error| failure(error.to_string()))?),
        encryptor: Mutex::new(encryptor),
        group: Mutex::new(Group {
            session: Session::new(),
            pending: HashMap::new(),
            self_member: 0,
            passthrough: false,
        }),
        remotes: Mutex::new(HashMap::new()),
        counters: Counters::default(),
        events: on_event,
    });
    realtime::spawn(run_sender(shared.clone()));
    realtime::spawn(run_receiver(shared.clone(), transport));
    Ok(FluxerVoiceMedia { shared })
}

async fn run_sender(shared: Arc<Shared>) {
    let mut ticks = interval(Duration::from_millis(FRAME_MS as u64));
    ticks.set_missed_tick_behavior(MissedTickBehavior::Burst);
    let mut sequence: u16 = rand::random();
    let mut timestamp: u32 = rand::random();
    let mut last_sent: Option<Instant> = None;
    let mut last_report = Instant::now();
    loop {
        tokio::select! {
            _ = shared.connection.closed() => return,
            due = ticks.tick() => {
                let late = due.elapsed();
                if last_sent.is_some_and(|sent| sent.elapsed() < REPORT_ACTIVE_WINDOW) {
                    note_delay(late, &shared.counters.send_late_max_us, &shared.counters.sends_late, SEND_LATE_LIMIT);
                }
            }
        }
        timestamp = timestamp.wrapping_add(rtp::RTP_TICKS_PER_FRAME);
        let tick = shared.sender.lock().tick();
        match tick {
            Tick::Idle => {}
            Tick::Finished => shared.emit(MediaEvent::new("silent")),
            Tick::Frame { payload, level } => {
                let sealed = {
                    let mut encryptor = shared.encryptor.lock();
                    if encryptor.ready() { encryptor.encrypt(shared.ssrc, &payload) } else { None }
                };
                if let Some(sealed) = sealed {
                    let datagram = rtp::audio_packet(sequence, timestamp, shared.ssrc, level, &sealed);
                    if transport::send_datagram(&shared.connection, datagram) {
                        sequence = sequence.wrapping_add(1);
                        shared.counters.packets.fetch_add(1, Ordering::Relaxed);
                        shared.counters.payload_bytes.fetch_add(sealed.len() as u32, Ordering::Relaxed);
                        last_sent = Some(Instant::now());
                    }
                } else {
                    shared.counters.without_key.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
        if last_report.elapsed() >= REPORT_INTERVAL
            && last_sent.is_some_and(|sent| sent.elapsed() < REPORT_ACTIVE_WINDOW)
        {
            last_report = Instant::now();
            let report = rtp::sender_report(
                shared.ssrc,
                SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default(),
                timestamp,
                shared.counters.packets.load(Ordering::Relaxed),
                shared.counters.payload_bytes.load(Ordering::Relaxed),
            );
            transport::send_datagram(&shared.connection, report);
        }
    }
}

async fn run_receiver(shared: Arc<Shared>, mut transport: transport::Transport) {
    let epoch = Instant::now();
    let mut feedback = TransportFeedback::default();
    let mut feedback_ticks = interval(FEEDBACK_INTERVAL);
    let mut control_open = true;
    let error = loop {
        tokio::select! {
            datagram = shared.connection.read_datagram() => match datagram {
                Ok(datagram) => handle_datagram(&shared, &datagram, &mut feedback),
                Err(error) => break error,
            },
            _ = feedback_ticks.tick() => {
                if let Some(report) = feedback.build(shared.ssrc, epoch) {
                    transport::send_datagram(&shared.connection, report);
                }
            }
            frame = transport::read_control_frame(&mut transport.control.1), if control_open => {
                if frame.is_err() {
                    control_open = false;
                    shared.connection.close(3_u32.into(), b"control stream ended");
                }
            }
        }
    };
    let (code, reason) = match &error {
        ConnectionError::ApplicationClosed(close) => (
            Some(close.error_code.into_inner() as u32),
            String::from_utf8_lossy(&close.reason).into_owned(),
        ),
        ConnectionError::LocallyClosed => return,
        other => (None, other.to_string()),
    };
    shared.emit(MediaEvent { code, reason: Some(reason), ..MediaEvent::new("closed") });
}

fn handle_datagram(shared: &Shared, datagram: &[u8], feedback: &mut TransportFeedback) {
    let Some((&kind, body)) = datagram.split_first() else { return };
    if !matches!(kind, 0x00 | 0x01 | 0x04) {
        return;
    }
    let Some(packet) = rtp::parse_packet(body) else { return };
    shared.counters.received.fetch_add(1, Ordering::Relaxed);
    if let Some(sequence) = packet.transport_sequence {
        feedback.record(sequence, Instant::now());
    }
    if kind != 0x00 || !shared.receive_audio.load(Ordering::Relaxed) {
        return;
    }
    let sealed = match packet.payload_type {
        rtp::OPUS_PAYLOAD_TYPE => packet.payload,
        rtp::RED_PAYLOAD_TYPE => match rtp::red_primary(packet.payload) {
            Some(primary) => primary,
            None => return,
        },
        _ => return,
    };
    let samples = {
        let mut remotes = shared.remotes.lock();
        let Some(remote) = remotes.get_mut(&packet.ssrc) else { return };
        let now = Instant::now();
        if let Some(gap) = remote.last_arrival.replace(now).map(|last| now - last).filter(|gap| *gap < RECEIVE_GAP_IGNORED) {
            note_delay(gap, &shared.counters.receive_gap_max_us, &shared.counters.receive_gaps, RECEIVE_GAP_LIMIT);
        }
        let Some(frame) = remote.decryptor.decrypt(sealed) else { return };
        let mut samples = vec![0_i16; DECODED_SAMPLES_MAX];
        let Ok(count) = remote.decoder.decode(&frame, &mut samples, false) else { return };
        samples.truncate(count);
        samples
    };
    shared.counters.decrypted.fetch_add(1, Ordering::Relaxed);
    shared.emit(MediaEvent {
        ssrc: Some(packet.ssrc),
        samples: Some(samples.into()),
        ..MediaEvent::new("audio")
    });
}

#[napi]
impl FluxerVoiceMedia {
    #[napi]
    pub fn push_audio(&self, samples: Int16Array) {
        self.shared.sender.lock().push(&samples);
    }

    #[napi]
    pub fn clear_audio(&self) {
        self.shared.sender.lock().clear();
    }

    #[napi(getter)]
    pub fn queued_ms(&self) -> f64 {
        self.shared.sender.lock().queued_ms()
    }

    #[napi]
    pub fn set_receive_audio(&self, enabled: bool) {
        self.shared.receive_audio.store(enabled, Ordering::Relaxed);
    }

    #[napi]
    pub fn add_remote_audio(&self, ssrc: u32, member: String) -> Result<()> {
        let member = parse_id(&member)?;
        let mut group = self.shared.group.lock();
        let mut remotes = self.shared.remotes.lock();
        if remotes.get(&ssrc).is_some_and(|remote| remote.member == member) {
            return Ok(());
        }
        let mut decryptor = Decryptor::new(group.passthrough);
        if let Some(ratchet) = group.session.key_ratchet(member) {
            decryptor.transition(&ratchet);
        }
        let decoder = opus::Decoder::new(48_000, opus::Channels::Mono).map_err(|error| failure(error.to_string()))?;
        remotes.insert(ssrc, RemoteAudio { member, last_arrival: None, decryptor, decoder });
        Ok(())
    }

    #[napi]
    pub fn remove_remote_audio(&self, member: String) -> Result<()> {
        let member = parse_id(&member)?;
        self.shared.remotes.lock().retain(|_, remote| remote.member != member);
        Ok(())
    }

    #[napi]
    pub fn dave_init(&self, version: u16, group_id: String, self_member: String) -> Result<()> {
        let mut group = self.shared.group.lock();
        group.self_member = parse_id(&self_member)?;
        group.passthrough = version == 0;
        group.pending.clear();
        let mut encryptor = self.shared.encryptor.lock();
        encryptor.set_ratchet(None);
        encryptor.set_passthrough(version == 0);
        drop(encryptor);
        if version > 0 {
            let (group_id, self_member) = (parse_id(&group_id)?, group.self_member);
            group.session.init(version, group_id, self_member);
        }
        Ok(())
    }

    #[napi]
    pub fn dave_set_external_sender(&self, package: Buffer) {
        self.shared.group.lock().session.set_external_sender(&package);
    }

    #[napi]
    pub fn dave_key_package(&self) -> Option<Buffer> {
        self.shared.group.lock().session.key_package().map(Buffer::from)
    }

    #[napi]
    pub fn dave_process_proposals(&self, proposals: Buffer, members: Vec<String>) -> Result<Option<Buffer>> {
        let members = parse_ids(&members)?;
        Ok(self.shared.group.lock().session.process_proposals(&proposals, &members).map(Buffer::from))
    }

    #[napi(ts_return_type = "'applied' | 'ignored' | 'failed'")]
    pub fn dave_process_commit(&self, transition_id: u16, commit: Buffer) -> String {
        let mut group = self.shared.group.lock();
        match group.session.process_commit(&commit) {
            CommitOutcome::Failed => "failed".into(),
            CommitOutcome::Ignored => "ignored".into(),
            CommitOutcome::Applied => {
                self.stage(&mut group, transition_id);
                "applied".into()
            }
        }
    }

    #[napi]
    pub fn dave_process_welcome(&self, transition_id: u16, welcome: Buffer, members: Vec<String>) -> Result<bool> {
        let members = parse_ids(&members)?;
        let mut group = self.shared.group.lock();
        let joined = group.session.process_welcome(&welcome, &members);
        if joined {
            self.stage(&mut group, transition_id);
        }
        Ok(joined)
    }

    #[napi]
    pub fn dave_execute_transition(&self, transition_id: u16) -> bool {
        let mut group = self.shared.group.lock();
        let Some(ratchet) = group.pending.remove(&transition_id) else { return false };
        self.shared.encryptor.lock().set_ratchet(ratchet.as_ref());
        true
    }

    #[napi(getter)]
    pub fn encrypts(&self) -> bool {
        self.shared.encryptor.lock().ready()
    }

    #[napi]
    pub fn stats(&self) -> MediaStats {
        let counters = &self.shared.counters;
        let path = self.shared.connection.stats().path;
        MediaStats {
            packets_sent: counters.packets.load(Ordering::Relaxed),
            bytes_sent: counters.payload_bytes.load(Ordering::Relaxed),
            frames_without_key: counters.without_key.load(Ordering::Relaxed),
            packets_received: counters.received.load(Ordering::Relaxed),
            frames_decrypted: counters.decrypted.load(Ordering::Relaxed),
            rtt_ms: path.rtt.as_secs_f64() * 1_000.0,
            packets_lost: path.lost_packets as f64,
            congestion_events: path.congestion_events as f64,
            congestion_window: path.cwnd as f64,
            send_late_max_ms: f64::from(counters.send_late_max_us.load(Ordering::Relaxed)) / 1_000.0,
            sends_late: counters.sends_late.load(Ordering::Relaxed),
            receive_gap_max_ms: f64::from(counters.receive_gap_max_us.load(Ordering::Relaxed)) / 1_000.0,
            receive_gaps: counters.receive_gaps.load(Ordering::Relaxed),
        }
    }

    #[napi]
    pub fn close(&self) {
        self.shared.connection.close(0_u32.into(), b"leave");
    }

    fn stage(&self, group: &mut Group, transition_id: u16) {
        let member = group.self_member;
        let ratchet = group.session.key_ratchet(member);
        group.pending.insert(transition_id, ratchet);
        self.shared.refresh_receivers(group);
    }
}

impl Drop for FluxerVoiceMedia {
    fn drop(&mut self) {
        self.close();
    }
}
