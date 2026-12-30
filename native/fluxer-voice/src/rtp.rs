use std::time::Instant;

pub const OPUS_PAYLOAD_TYPE: u8 = 120;
pub const RED_PAYLOAD_TYPE: u8 = 122;
pub const RTP_TICKS_PER_FRAME: u32 = 960;

const EXTENSION_AUDIO_LEVEL: u8 = 1;
const EXTENSION_TRANSPORT_SEQUENCE: u8 = 5;
const FEEDBACK_STATUSES_MAX: usize = 512;
const NTP_UNIX_OFFSET_SECONDS: u64 = 2_208_988_800;

pub fn audio_level(samples: &[i16]) -> u8 {
    if samples.is_empty() {
        return 127;
    }
    let sum: f64 = samples.iter().map(|sample| f64::from(*sample).powi(2)).sum();
    let rms = (sum / samples.len() as f64).sqrt() / 32_768.0;
    if rms <= 0.0 {
        return 127;
    }
    (-20.0 * rms.log10()).round().clamp(0.0, 127.0) as u8
}

pub fn audio_packet(sequence: u16, timestamp: u32, ssrc: u32, level: u8, payload: &[u8]) -> Vec<u8> {
    let mut packet = Vec::with_capacity(21 + payload.len());
    packet.push(0x00);
    packet.extend([0x90, 0x80 | OPUS_PAYLOAD_TYPE]);
    packet.extend(sequence.to_be_bytes());
    packet.extend(timestamp.to_be_bytes());
    packet.extend(ssrc.to_be_bytes());
    packet.extend([0xBE, 0xDE, 0x00, 0x01]);
    let voice = if level < 127 { 0x80 } else { 0x00 };
    packet.extend([EXTENSION_AUDIO_LEVEL << 4, voice | level, 0x00, 0x00]);
    packet.extend(payload);
    packet
}

pub struct IncomingPacket<'a> {
    pub ssrc: u32,
    pub payload_type: u8,
    pub transport_sequence: Option<u16>,
    pub payload: &'a [u8],
}

pub fn parse_packet(data: &[u8]) -> Option<IncomingPacket<'_>> {
    if data.len() < 12 || data[0] >> 6 != 2 {
        return None;
    }
    let mut offset = 12 + usize::from(data[0] & 0x0F) * 4;
    let mut transport_sequence = None;
    if data[0] & 0x10 != 0 {
        let header = data.get(offset..offset + 4)?;
        let length = usize::from(u16::from_be_bytes([header[2], header[3]])) * 4;
        let body = data.get(offset + 4..offset + 4 + length)?;
        if header[..2] == [0xBE, 0xDE] {
            transport_sequence = read_transport_sequence(body);
        }
        offset += 4 + length;
    }
    let mut end = data.len();
    if data[0] & 0x20 != 0 {
        end = end.checked_sub(usize::from(*data.last()?))?;
    }
    Some(IncomingPacket {
        ssrc: u32::from_be_bytes(data[8..12].try_into().ok()?),
        payload_type: data[1] & 0x7F,
        transport_sequence,
        payload: data.get(offset..end)?,
    })
}

fn read_transport_sequence(mut body: &[u8]) -> Option<u16> {
    while let Some((&head, rest)) = body.split_first() {
        if head == 0 {
            body = rest;
            continue;
        }
        let id = head >> 4;
        if id == 15 {
            return None;
        }
        let length = usize::from(head & 0x0F) + 1;
        let value = rest.get(..length)?;
        if id == EXTENSION_TRANSPORT_SEQUENCE && length >= 2 {
            return Some(u16::from_be_bytes([value[0], value[1]]));
        }
        body = &rest[length..];
    }
    None
}

pub fn red_primary(payload: &[u8]) -> Option<&[u8]> {
    let mut offset = 0;
    let mut redundant = 0;
    while payload.get(offset)? & 0x80 != 0 {
        let header = payload.get(offset..offset + 4)?;
        redundant += (usize::from(header[2] & 0x03) << 8) | usize::from(header[3]);
        offset += 4;
    }
    payload.get(offset + 1 + redundant..)
}

pub fn sender_report(ssrc: u32, unix: std::time::Duration, timestamp: u32, packets: u32, octets: u32) -> Vec<u8> {
    let seconds = (unix.as_secs() + NTP_UNIX_OFFSET_SECONDS) as u32;
    let fraction = ((u64::from(unix.subsec_nanos()) << 32) / 1_000_000_000) as u32;
    let mut report = vec![0x02, 0x80, 200, 0x00, 0x06];
    for word in [ssrc, seconds, fraction, timestamp, packets, octets] {
        report.extend(word.to_be_bytes());
    }
    report
}

#[derive(Default)]
pub struct TransportFeedback {
    arrivals: Vec<(i64, Instant)>,
    newest: i64,
    next_base: Option<i64>,
    count: u8,
}

impl TransportFeedback {
    pub fn record(&mut self, sequence: u16, now: Instant) {
        let unwrapped = if self.arrivals.is_empty() && self.next_base.is_none() {
            i64::from(sequence)
        } else {
            self.newest + i64::from(sequence.wrapping_sub(self.newest as u16) as i16)
        };
        self.newest = self.newest.max(unwrapped);
        if self.next_base.is_none_or(|base| unwrapped >= base) {
            self.arrivals.push((unwrapped, now));
        }
    }

    pub fn build(&mut self, sender: u32, epoch: Instant) -> Option<Vec<u8>> {
        self.arrivals.sort_unstable();
        self.arrivals.dedup_by_key(|arrival| arrival.0);
        let first = *self.arrivals.first()?;
        let base = self.next_base.unwrap_or(first.0).max(first.0 - 64);
        let taken = self
            .arrivals
            .partition_point(|arrival| arrival.0 < base + FEEDBACK_STATUSES_MAX as i64);
        let batch: Vec<_> = self.arrivals.drain(..taken).collect();
        let last = batch.last()?.0;
        self.next_base = Some(last + 1);

        let earliest = batch.iter().map(|arrival| arrival.1).min()?;
        let reference = (earliest.duration_since(epoch).as_micros() / 64_000) as i64;
        let mut clock = reference * 64_000;
        let mut statuses = vec![0_u8; (last - base + 1) as usize];
        let mut deltas = Vec::new();
        for (sequence, arrived) in batch {
            let micros = arrived.duration_since(epoch).as_micros() as i64;
            let delta = (micros - clock).div_euclid(250);
            clock += delta * 250;
            let index = (sequence - base) as usize;
            if let Ok(small) = u8::try_from(delta) {
                statuses[index] = 1;
                deltas.push(small);
            } else {
                statuses[index] = 2;
                let large = delta.clamp(i64::from(i16::MIN), i64::from(i16::MAX)) as i16;
                deltas.extend(large.to_be_bytes());
            }
        }

        let mut body = Vec::new();
        body.extend(sender.to_be_bytes());
        body.extend(0_u32.to_be_bytes());
        body.extend((base as u16).to_be_bytes());
        body.extend((statuses.len() as u16).to_be_bytes());
        body.extend(&(reference as u32).to_be_bytes()[1..]);
        body.push(self.count);
        self.count = self.count.wrapping_add(1);
        for chunk in statuses.chunks(7) {
            let symbols = chunk
                .iter()
                .enumerate()
                .fold(0xC000_u16, |word, (index, status)| {
                    word | u16::from(*status) << (12 - 2 * index)
                });
            body.extend(symbols.to_be_bytes());
        }
        body.extend(deltas);
        let padding = (4 - body.len() % 4) % 4;
        if padding > 0 {
            body.extend(vec![0; padding - 1]);
            body.push(padding as u8);
        }

        let mut datagram = vec![0x02, 0x80, 201, 0x00, 0x01];
        datagram.extend(sender.to_be_bytes());
        datagram.push(if padding > 0 { 0xAF } else { 0x8F });
        datagram.push(205);
        datagram.extend(((body.len() / 4) as u16).to_be_bytes());
        datagram.extend(body);
        Some(datagram)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn audio_packets_survive_a_round_trip() {
        let datagram = audio_packet(7, 960, 42, 20, &[1, 2, 3]);
        assert_eq!(datagram[0], 0);
        let packet = parse_packet(&datagram[1..]).unwrap();
        assert_eq!(packet.ssrc, 42);
        assert_eq!(packet.payload_type, OPUS_PAYLOAD_TYPE);
        assert_eq!(packet.payload, [1, 2, 3]);
        assert_eq!(packet.transport_sequence, None);
    }

    #[test]
    fn red_yields_the_primary_block() {
        assert_eq!(red_primary(&[120, 9, 8]), Some(&[9, 8][..]));
        assert_eq!(red_primary(&[0xF8, 0, 0, 2, 120, 1, 1, 9]), Some(&[9][..]));
        assert_eq!(red_primary(&[0xF8, 0]), None);
    }

    #[test]
    fn levels_cover_silence_and_full_scale() {
        assert_eq!(audio_level(&[0; 8]), 127);
        assert_eq!(audio_level(&[i16::MIN; 8]), 0);
    }

    #[test]
    fn feedback_reports_losses_and_wraps() {
        let epoch = Instant::now();
        let mut feedback = TransportFeedback::default();
        feedback.record(65_535, epoch + Duration::from_millis(10));
        feedback.record(1, epoch + Duration::from_millis(20));
        let report = feedback.build(1, epoch).unwrap();
        let body = &report[9..];
        assert_eq!(report.len() % 4, 1);
        assert_eq!(body[1], 205);
        assert_eq!(&body[12..16], [0xFF, 0xFF, 0, 3]);
        assert_eq!(&body[20..22], (0xC000_u16 | 1 << 12 | 1 << 8).to_be_bytes());
        assert_eq!(&body[22..24], [40, 40]);
        assert!(feedback.build(1, epoch).is_none());
    }
}
