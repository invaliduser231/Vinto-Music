use std::collections::VecDeque;

use opus::{Application, Bitrate, Channels, Encoder};

pub const CHANNELS: usize = 2;
pub const SAMPLES_PER_FRAME: usize = 960 * CHANNELS;
pub const FRAME_MS: usize = 20;

const PAYLOAD_MAX_BYTES: usize = 1_090;
const SILENCE_FRAME: [u8; 3] = [0xF8, 0xFF, 0xFE];
const SILENCE_TAIL_FRAMES: u8 = 5;

pub enum Tick {
    Frame { payload: Vec<u8>, level: u8 },
    Finished,
    Idle,
}

pub struct AudioSender {
    encoder: Encoder,
    queue: VecDeque<i16>,
    tail: Option<u8>,
}

impl AudioSender {
    pub fn new(bitrate: i32) -> Result<Self, opus::Error> {
        let mut encoder = Encoder::new(48_000, Channels::Stereo, Application::Audio)?;
        encoder.set_bitrate(Bitrate::Bits(bitrate))?;
        encoder.set_vbr(true)?;
        encoder.set_vbr_constraint(true)?;
        Ok(Self { encoder, queue: VecDeque::new(), tail: None })
    }

    pub fn push(&mut self, samples: &[i16]) {
        self.queue.extend(samples);
    }

    pub fn clear(&mut self) {
        self.queue.clear();
    }

    pub fn queued_ms(&self) -> f64 {
        self.queue.len() as f64 / (48 * CHANNELS) as f64
    }

    pub fn tick(&mut self) -> Tick {
        if self.queue.is_empty() {
            return match self.tail {
                None => Tick::Idle,
                Some(0) => {
                    self.tail = None;
                    let _ = self.encoder.reset_state();
                    Tick::Finished
                }
                Some(left) => {
                    self.tail = Some(left - 1);
                    Tick::Frame { payload: SILENCE_FRAME.to_vec(), level: 127 }
                }
            };
        }
        self.tail = Some(SILENCE_TAIL_FRAMES);
        let available = self.queue.len().min(SAMPLES_PER_FRAME);
        let mut frame: Vec<i16> = self.queue.drain(..available).collect();
        frame.resize(SAMPLES_PER_FRAME, 0);
        let level = crate::rtp::audio_level(&frame);
        match self.encoder.encode_vec(&frame, PAYLOAD_MAX_BYTES) {
            Ok(payload) => Tick::Frame { payload, level },
            Err(_) => Tick::Frame { payload: SILENCE_FRAME.to_vec(), level: 127 },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_ends_with_five_silence_frames() {
        let mut sender = AudioSender::new(192_000).unwrap();
        sender.push(&[1_000; SAMPLES_PER_FRAME + 10]);
        assert!(matches!(sender.tick(), Tick::Frame { level, .. } if level < 127));
        assert!(matches!(sender.tick(), Tick::Frame { .. }));
        for _ in 0..5 {
            assert!(matches!(sender.tick(), Tick::Frame { payload, .. } if payload == SILENCE_FRAME));
        }
        assert!(matches!(sender.tick(), Tick::Finished));
        assert!(matches!(sender.tick(), Tick::Idle));
    }

    #[test]
    fn loud_noise_stays_inside_one_datagram() {
        let mut sender = AudioSender::new(510_000).unwrap();
        let noise: Vec<i16> = (0..SAMPLES_PER_FRAME as i64 * 5).map(|i| (i * 7_919 % 65_536 - 32_768) as i16).collect();
        sender.push(&noise);
        for _ in 0..5 {
            match sender.tick() {
                Tick::Frame { payload, .. } => assert!(payload.len() <= PAYLOAD_MAX_BYTES),
                _ => panic!("expected a frame"),
            }
        }
    }
}
