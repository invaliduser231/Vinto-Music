use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use quinn::crypto::rustls::QuicClientConfig;
use quinn::{ClientConfig, Connection, Endpoint, IdleTimeout, RecvStream, SendStream, TransportConfig, VarInt};
use tokio::time::timeout;

use crate::tls;

const STEP_TIMEOUT: Duration = Duration::from_secs(5);
const CAPABILITIES_REQUIRED: u64 = 0b1110;
const DATAGRAM_MAX_BYTES: usize = 1_150;
const CONTROL_FRAME_MAX_BYTES: u64 = 4_096;

const CLOSE_PROTOCOL_VIOLATION: u32 = 1;

pub struct Target {
    pub host: String,
    pub port: u16,
    pub server_name: String,
    pub pinned: Option<Vec<String>>,
    pub token: Vec<u8>,
}

pub struct Transport {
    pub connection: Connection,
    pub control: (SendStream, RecvStream),
    _endpoint: Endpoint,
}

fn client_config(pinned: Option<&[String]>) -> Result<ClientConfig, String> {
    let crypto = QuicClientConfig::try_from(tls::client_config(pinned)?).map_err(|error| error.to_string())?;
    let mut transport = TransportConfig::default();
    transport
        .keep_alive_interval(Some(Duration::from_secs(5)))
        .max_idle_timeout(Some(IdleTimeout::from(VarInt::from_u32(20_000))))
        .datagram_receive_buffer_size(Some(1 << 20))
        .datagram_send_buffer_size(1 << 18);
    let mut config = ClientConfig::new(Arc::new(crypto));
    config.transport_config(Arc::new(transport));
    Ok(config)
}

async fn dial(address: SocketAddr, name: &str, config: ClientConfig) -> Result<(Endpoint, Connection), String> {
    let bind: SocketAddr = if address.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" }
        .parse()
        .map_err(|_| "invalid bind address")?;
    let endpoint = Endpoint::client(bind).map_err(|error| error.to_string())?;
    let connecting = endpoint
        .connect_with(config, address, name)
        .map_err(|error| error.to_string())?;
    let connection = timeout(STEP_TIMEOUT, connecting)
        .await
        .map_err(|_| "handshake timed out".to_owned())?
        .map_err(|error| error.to_string())?;
    Ok((endpoint, connection))
}

pub async fn read_control_frame(stream: &mut RecvStream) -> Result<Vec<u8>, String> {
    let mut length = [0_u8; 8];
    stream.read_exact(&mut length[..1]).await.map_err(|error| error.to_string())?;
    let width = 1_usize << (length[0] >> 6);
    if width > 1 {
        stream.read_exact(&mut length[1..width]).await.map_err(|error| error.to_string())?;
    }
    length[0] &= 0x3F;
    let size = length[..width].iter().fold(0_u64, |value, byte| value << 8 | u64::from(*byte));
    if size == 0 || size > CONTROL_FRAME_MAX_BYTES {
        return Err("the voice server sent a control frame of an invalid size".into());
    }
    let mut body = vec![0; size as usize];
    stream.read_exact(&mut body).await.map_err(|error| error.to_string())?;
    Ok(body)
}

fn client_setup(token: &[u8]) -> Vec<u8> {
    let mut frame = vec![(token.len() + 3) as u8, 0x04, CAPABILITIES_REQUIRED as u8, token.len() as u8];
    frame.extend(token);
    frame
}

async fn authenticate(connection: &Connection, token: &[u8]) -> Result<(SendStream, RecvStream), String> {
    let (mut send, mut receive) = connection.open_bi().await.map_err(|error| error.to_string())?;
    send.write_all(&client_setup(token)).await.map_err(|error| error.to_string())?;
    let setup = read_control_frame(&mut receive).await?;
    if setup.first() != Some(&0x05) || setup.get(1) != Some(&(CAPABILITIES_REQUIRED as u8)) || setup.len() != 2 {
        connection.close(CLOSE_PROTOCOL_VIOLATION.into(), b"unexpected server setup");
        return Err("the voice server answered with an unexpected setup".into());
    }
    Ok((send, receive))
}

pub async fn connect(target: Target) -> Result<Transport, String> {
    if target.token.len() != 32 {
        return Err("the connect token must have 32 bytes".into());
    }
    let config = client_config(target.pinned.as_deref())?;
    let host = target.host.trim_start_matches('[').trim_end_matches(']');
    let addresses: Vec<SocketAddr> = tokio::net::lookup_host((host, target.port))
        .await
        .map_err(|error| format!("could not resolve the media host: {error}"))?
        .collect();
    let mut last_error = "the media host has no address".to_owned();
    for address in addresses {
        let (endpoint, connection) = match dial(address, &target.server_name, config.clone()).await {
            Ok(dialed) => dialed,
            Err(error) => {
                last_error = error;
                continue;
            }
        };
        if connection.max_datagram_size().is_none_or(|size| size < 1_024) {
            connection.close(4_u32.into(), b"datagrams too small");
            last_error = "the path has no room for voice datagrams".into();
            continue;
        }
        let control = timeout(STEP_TIMEOUT, authenticate(&connection, &target.token))
            .await
            .map_err(|_| "media authentication timed out".to_owned())??;
        return Ok(Transport { connection, control, _endpoint: endpoint });
    }
    Err(format!("could not reach the media server: {last_error}"))
}

pub fn send_datagram(connection: &Connection, datagram: Vec<u8>) -> bool {
    datagram.len() <= DATAGRAM_MAX_BYTES && connection.send_datagram(Bytes::from(datagram)).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_setup_is_length_prefixed() {
        let frame = client_setup(&[7; 32]);
        assert_eq!(frame.len(), 36);
        assert_eq!(&frame[..4], [35, 0x04, 14, 32]);
    }
}
