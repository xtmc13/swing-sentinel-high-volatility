use std::{
    net::IpAddr,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{de::DeserializeOwned, Deserialize};
use serde_json::Value;
use tokio::{net::TcpStream, time::timeout};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};

use crate::model::{
    AggTrade, DepthLevel, DepthSnapshot, DepthUpdate, Kline, MarkPrice, PublicEvent,
};

const REST_BASE: &str = "https://fapi.binance.com";
const WS_BASE: &str = "wss://fstream.binance.com/stream?streams=";
const MAX_PUBLIC_MESSAGE_BYTES: usize = 256 * 1024;
const MAX_SNAPSHOT_RESPONSE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_COOLDOWN_RESPONSE_BYTES: u64 = 16 * 1024;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS: i64 = 60_000;
const DEFAULT_COOLDOWN_ENDPOINT: &str = "http://127.0.0.1:3100/internal/binance/cooldown";

#[derive(Debug)]
pub struct PublicError(pub String);

impl std::fmt::Display for PublicError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for PublicError {}

#[derive(Debug)]
pub struct BinancePublicClient {
    http: reqwest::Client,
    timeout: Duration,
    rest_base: url::Url,
    cooldown_endpoint: url::Url,
    local_cooldown: Mutex<Option<RawCooldown>>,
}

impl BinancePublicClient {
    pub fn new(timeout: Duration) -> Result<Self, PublicError> {
        Self::new_with_cooldown_endpoint(timeout, DEFAULT_COOLDOWN_ENDPOINT)
    }

    pub fn new_with_cooldown_endpoint(
        timeout: Duration,
        cooldown_endpoint: &str,
    ) -> Result<Self, PublicError> {
        Self::new_with_endpoints(timeout, REST_BASE, cooldown_endpoint)
    }

    pub fn new_with_endpoints(
        timeout: Duration,
        rest_base: &str,
        cooldown_endpoint: &str,
    ) -> Result<Self, PublicError> {
        if timeout.is_zero() {
            return Err(PublicError("public market timeout must be positive".into()));
        }
        let rest_base = url::Url::parse(rest_base)
            .map_err(|_| PublicError("invalid public REST endpoint".into()))?;
        let cooldown_endpoint = url::Url::parse(cooldown_endpoint)
            .map_err(|_| PublicError("invalid cooldown endpoint".into()))?;
        let cooldown_loopback = cooldown_endpoint
            .host_str()
            .and_then(|host| host.parse::<IpAddr>().ok())
            .map_or(false, |address| address.is_loopback());
        if cooldown_endpoint.scheme() != "http"
            || !cooldown_loopback
            || !cooldown_endpoint.username().is_empty()
            || cooldown_endpoint.password().is_some()
            || cooldown_endpoint.query().is_some()
            || cooldown_endpoint.fragment().is_some()
        {
            return Err(PublicError(
                "cooldown endpoint must be plain loopback HTTP".into(),
            ));
        }
        let rest_loopback = rest_base
            .host_str()
            .and_then(|host| host.parse::<IpAddr>().ok())
            .map_or(false, |address| address.is_loopback());
        let binance_mainnet = rest_base.scheme() == "https"
            && rest_base.host_str() == Some("fapi.binance.com")
            && rest_base.port().is_none();
        if (!rest_loopback && !binance_mainnet)
            || (rest_loopback && rest_base.scheme() != "http")
            || !rest_base.username().is_empty()
            || rest_base.password().is_some()
            || rest_base.query().is_some()
            || rest_base.fragment().is_some()
        {
            return Err(PublicError("invalid public REST endpoint".into()));
        }
        let http = reqwest::Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| PublicError(error.to_string()))?;
        Ok(Self {
            http,
            timeout,
            rest_base,
            cooldown_endpoint,
            local_cooldown: Mutex::new(None),
        })
    }

    pub fn stream_url(symbol: &str) -> String {
        let symbol = symbol.to_ascii_lowercase();
        format!(
            "{WS_BASE}{symbol}@aggTrade/{symbol}@bookTicker/{symbol}@depth@100ms/{symbol}@markPrice@1s/{symbol}@kline_1m"
        )
    }

    fn latch_cooldown(&self, cooldown: RawCooldown) -> Result<(), PublicError> {
        let mut local = self
            .local_cooldown
            .lock()
            .map_err(|_| PublicError("local cooldown lock is poisoned".into()))?;
        if local
            .as_ref()
            .is_none_or(|current| cooldown.blocked_until >= current.blocked_until)
        {
            *local = Some(cooldown);
        }
        Ok(())
    }

    fn latch_rate_limit(
        &self,
        status: u16,
        headers: &reqwest::header::HeaderMap,
    ) -> Result<(), PublicError> {
        let delay = headers
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<i64>().ok())
            .filter(|seconds| *seconds >= 0)
            .and_then(|seconds| seconds.checked_mul(1000))
            .unwrap_or(DEFAULT_RATE_LIMIT_COOLDOWN_MS);
        self.latch_cooldown(RawCooldown {
            blocked_until: now_ms()?.saturating_add(delay),
            reason: format!("HTTP {status}"),
        })
    }

    fn ensure_local_cooldown_finished(&self) -> Result<(), PublicError> {
        let local = self
            .local_cooldown
            .lock()
            .map_err(|_| PublicError("local cooldown lock is poisoned".into()))?;
        if let Some(cooldown) = local.as_ref() {
            if cooldown.blocked_until > now_ms()? {
                return Err(PublicError(format!(
                    "Binance MAINNET cooldown active until {}: {}",
                    cooldown.blocked_until, cooldown.reason
                )));
            }
        }
        Ok(())
    }

    async fn ensure_cooldown_finished(&self) -> Result<(), PublicError> {
        self.ensure_local_cooldown_finished()?;
        let mut endpoint = self.cooldown_endpoint.clone();
        endpoint.query_pairs_mut().append_pair("source", "MAINNET");
        let response = self
            .http
            .get(endpoint)
            .send()
            .await
            .map_err(|error| PublicError(format!("cooldown check failed: {error}")))?
            .error_for_status()
            .map_err(|error| PublicError(format!("cooldown check failed: {error}")))?;
        let cooldown = bounded_json::<Option<RawCooldown>>(response, MAX_COOLDOWN_RESPONSE_BYTES)
            .await
            .map_err(|error| PublicError(format!("cooldown check failed: {error}")))?;
        let Some(cooldown) = cooldown else {
            return Ok(());
        };
        if cooldown.blocked_until < 0 || cooldown.reason.is_empty() || cooldown.reason.len() > 128 {
            return Err(PublicError("invalid cooldown response".into()));
        }
        self.latch_cooldown(cooldown)?;
        self.ensure_local_cooldown_finished()
    }

    async fn report_rate_limit(
        &self,
        status: u16,
        headers: &reqwest::header::HeaderMap,
        body: &str,
    ) -> Result<(), PublicError> {
        let mut header_values = serde_json::Map::new();
        for (name, value) in headers {
            if let Ok(value) = value.to_str() {
                header_values.insert(name.to_string(), Value::String(value.to_owned()));
            }
        }
        self.http
            .post(self.cooldown_endpoint.clone())
            .json(&serde_json::json!({
                "source": "MAINNET",
                "status": status,
                "headers": header_values,
                "body": body,
            }))
            .send()
            .await
            .map_err(|error| PublicError(format!("cooldown report failed: {error}")))?
            .error_for_status()
            .map_err(|error| PublicError(format!("cooldown report failed: {error}")))?;
        Ok(())
    }

    pub async fn depth_snapshot(
        &self,
        symbol: &str,
        limit: u16,
    ) -> Result<DepthSnapshot, PublicError> {
        if !valid_symbol(symbol) || ![5, 10, 20, 50, 100, 500, 1000].contains(&limit) {
            return Err(PublicError("invalid public depth request".into()));
        }
        self.ensure_cooldown_finished().await?;
        let response = self
            .http
            .get(format!("{}fapi/v1/depth", self.rest_base.as_str()))
            .query(&[("symbol", symbol), ("limit", &limit.to_string())])
            .send()
            .await
            .map_err(|error| PublicError(error.to_string()))?;
        if response.status() == reqwest::StatusCode::IM_A_TEAPOT
            || response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS
        {
            let status = response.status().as_u16();
            let headers = response.headers().clone();
            self.latch_rate_limit(status, &headers)?;
            let body = match bounded_text(response, MAX_COOLDOWN_RESPONSE_BYTES).await {
                Ok(body) => body,
                Err(error) => {
                    self.report_rate_limit(status, &headers, "").await?;
                    return Err(PublicError(format!(
                        "Binance REST status {status}; shared cooldown recorded; body read failed: {error}"
                    )));
                }
            };
            if status == 418 {
                if let Some(blocked_until) = parse_banned_until(&body) {
                    self.latch_cooldown(RawCooldown {
                        blocked_until,
                        reason: "HTTP 418".into(),
                    })?;
                }
            }
            self.report_rate_limit(status, &headers, &body).await?;
            return Err(PublicError(format!(
                "Binance REST status {status}; shared cooldown recorded"
            )));
        }
        let response = response
            .error_for_status()
            .map_err(|error| PublicError(error.to_string()))?;
        let raw = bounded_json::<RawSnapshot>(response, MAX_SNAPSHOT_RESPONSE_BYTES).await?;
        Ok(DepthSnapshot {
            last_update_id: raw.last_update_id,
            bids: parse_levels(&raw.bids)?,
            asks: parse_levels(&raw.asks)?,
        })
    }

    pub async fn connect(
        &self,
        symbol: &str,
    ) -> Result<WebSocketStream<MaybeTlsStream<TcpStream>>, PublicError> {
        if !valid_symbol(symbol) {
            return Err(PublicError("invalid public stream symbol".into()));
        }
        let config = WebSocketConfig {
            max_message_size: Some(MAX_PUBLIC_MESSAGE_BYTES),
            max_frame_size: Some(64 * 1024),
            ..WebSocketConfig::default()
        };
        let (socket, _) = timeout(
            self.timeout,
            connect_async_with_config(Self::stream_url(symbol), Some(config), false),
        )
        .await
        .map_err(|_| PublicError("public websocket connect timed out".into()))?
        .map_err(|error| PublicError(error.to_string()))?;
        Ok(socket)
    }

    pub fn parse_text(
        received_time: i64,
        message: &Message,
    ) -> Result<Option<PublicEvent>, PublicError> {
        match message {
            Message::Text(text) => parse_public_message(received_time, text).map(Some),
            Message::Binary(_) => Err(PublicError(
                "binary public messages are not accepted".into(),
            )),
            _ => Ok(None),
        }
    }
}

fn now_ms() -> Result<i64, PublicError> {
    let milliseconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| PublicError("system clock is before UNIX epoch".into()))?
        .as_millis();
    i64::try_from(milliseconds)
        .map_err(|_| PublicError("system clock exceeds i64 milliseconds".into()))
}

fn parse_banned_until(body: &str) -> Option<i64> {
    let normalized = body.to_ascii_lowercase();
    for marker in ["banned until", "banned-until"] {
        let Some(start) = normalized.find(marker) else {
            continue;
        };
        let suffix = &normalized[start + marker.len()..];
        let digits: String = suffix
            .chars()
            .skip_while(|character| !character.is_ascii_digit())
            .take_while(char::is_ascii_digit)
            .collect();
        if !(10..=16).contains(&digits.len()) {
            continue;
        }
        let value = digits.parse::<i64>().ok()?;
        return if value < 1_000_000_000_000 {
            value.checked_mul(1000)
        } else {
            Some(value)
        };
    }
    None
}

async fn bounded_text(
    mut response: reqwest::Response,
    max_bytes: u64,
) -> Result<String, PublicError> {
    if response
        .content_length()
        .is_some_and(|size| size > max_bytes)
    {
        return Err(PublicError("public response exceeds response bound".into()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| PublicError(error.to_string()))?
    {
        if (body.len() as u64).saturating_add(chunk.len() as u64) > max_bytes {
            return Err(PublicError("public response exceeds response bound".into()));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&body).into_owned())
}

async fn bounded_json<T: DeserializeOwned>(
    mut response: reqwest::Response,
    max_bytes: u64,
) -> Result<T, PublicError> {
    if response
        .content_length()
        .is_some_and(|size| size > max_bytes)
    {
        return Err(PublicError("public response exceeds response bound".into()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| PublicError(error.to_string()))?
    {
        if (body.len() as u64).saturating_add(chunk.len() as u64) > max_bytes {
            return Err(PublicError("public response exceeds response bound".into()));
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|error| PublicError(error.to_string()))
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCooldown {
    blocked_until: i64,
    reason: String,
}

#[derive(Deserialize)]
struct RawSnapshot {
    #[serde(rename = "lastUpdateId")]
    last_update_id: u64,
    bids: Vec<[String; 2]>,
    asks: Vec<[String; 2]>,
}

pub fn parse_public_message(received_time: i64, text: &str) -> Result<PublicEvent, PublicError> {
    if received_time < 0 || text.len() > MAX_PUBLIC_MESSAGE_BYTES {
        return Err(PublicError(
            "invalid public message metadata or size".into(),
        ));
    }
    let envelope: Value =
        serde_json::from_str(text).map_err(|error| PublicError(error.to_string()))?;
    let stream = string_field(&envelope, "stream")?;
    let data = envelope
        .get("data")
        .ok_or_else(|| PublicError("missing public event data".into()))?;
    let event_type = string_field(data, "e")?;
    if data.get("s").and_then(Value::as_str).is_some_and(|symbol| {
        !stream
            .to_ascii_lowercase()
            .starts_with(&format!("{}@", symbol.to_ascii_lowercase()))
    }) {
        return Err(PublicError(
            "public event symbol does not match stream".into(),
        ));
    }
    let event_time = integer_field(data, "E")?;
    match event_type {
        "aggTrade" => Ok(PublicEvent::Trade {
            data: AggTrade {
                event_time,
                price: float_field(data, "p")?,
                quantity: float_field(data, "q")?,
                is_buyer_maker: data
                    .get("m")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| PublicError("missing maker flag".into()))?,
            },
            received_time,
        }),
        "bookTicker" => Ok(PublicEvent::BookTicker {
            event_time,
            received_time,
            bid: DepthLevel {
                price: float_field(data, "b")?,
                quantity: float_field(data, "B")?,
            },
            ask: DepthLevel {
                price: float_field(data, "a")?,
                quantity: float_field(data, "A")?,
            },
        }),
        "depthUpdate" => Ok(PublicEvent::Depth {
            data: DepthUpdate {
                first_update_id: unsigned_field(data, "U")?,
                final_update_id: unsigned_field(data, "u")?,
                previous_final_update_id: unsigned_field(data, "pu")?,
                event_time,
                bids: parse_value_levels(data.get("b"))?,
                asks: parse_value_levels(data.get("a"))?,
            },
            received_time,
        }),
        "markPriceUpdate" => Ok(PublicEvent::MarkPrice {
            data: MarkPrice {
                event_time,
                price: float_field(data, "p")?,
            },
            received_time,
        }),
        "kline" => {
            let kline = data
                .get("k")
                .ok_or_else(|| PublicError("missing kline data".into()))?;
            Ok(PublicEvent::Kline {
                data: Kline {
                    event_time,
                    open_time: integer_field(kline, "t")?,
                    close_time: integer_field(kline, "T")?,
                    open: float_field(kline, "o")?,
                    high: float_field(kline, "h")?,
                    low: float_field(kline, "l")?,
                    close: float_field(kline, "c")?,
                    volume: float_field(kline, "v")?,
                    is_closed: kline
                        .get("x")
                        .and_then(Value::as_bool)
                        .ok_or_else(|| PublicError("missing kline close flag".into()))?,
                },
                received_time,
            })
        }
        _ => Err(PublicError("unsupported public event type".into())),
    }
}

fn valid_symbol(symbol: &str) -> bool {
    !symbol.is_empty()
        && symbol.len() <= 20
        && symbol
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
}

fn string_field<'a>(value: &'a Value, field: &str) -> Result<&'a str, PublicError> {
    value
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| PublicError(format!("missing {field}")))
}

fn float_field(value: &Value, field: &str) -> Result<f64, PublicError> {
    string_field(value, field)?
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite())
        .ok_or_else(|| PublicError(format!("invalid {field}")))
}

fn integer_field(value: &Value, field: &str) -> Result<i64, PublicError> {
    value
        .get(field)
        .and_then(Value::as_i64)
        .filter(|number| *number >= 0)
        .ok_or_else(|| PublicError(format!("invalid {field}")))
}

fn unsigned_field(value: &Value, field: &str) -> Result<u64, PublicError> {
    value
        .get(field)
        .and_then(Value::as_u64)
        .ok_or_else(|| PublicError(format!("invalid {field}")))
}

fn parse_value_levels(value: Option<&Value>) -> Result<Vec<DepthLevel>, PublicError> {
    let levels = value
        .and_then(Value::as_array)
        .ok_or_else(|| PublicError("invalid depth levels".into()))?;
    levels
        .iter()
        .map(|level| {
            let pair = level
                .as_array()
                .filter(|pair| pair.len() == 2)
                .ok_or_else(|| PublicError("invalid depth level".into()))?;
            Ok(DepthLevel {
                price: pair[0]
                    .as_str()
                    .ok_or_else(|| PublicError("invalid depth price".into()))?
                    .parse()
                    .map_err(|_| PublicError("invalid depth price".into()))?,
                quantity: pair[1]
                    .as_str()
                    .ok_or_else(|| PublicError("invalid depth quantity".into()))?
                    .parse()
                    .map_err(|_| PublicError("invalid depth quantity".into()))?,
            })
        })
        .collect()
}

fn parse_levels(levels: &[[String; 2]]) -> Result<Vec<DepthLevel>, PublicError> {
    levels
        .iter()
        .map(|level| {
            Ok(DepthLevel {
                price: level[0]
                    .parse()
                    .map_err(|_| PublicError("invalid snapshot price".into()))?,
                quantity: level[1]
                    .parse()
                    .map_err(|_| PublicError("invalid snapshot quantity".into()))?,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn chunked_unknown_length_snapshot_is_rejected_at_cumulative_byte_limit() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 1024];
            let _ = socket.read(&mut request).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
                .await
                .unwrap();
            let body = br#"{"lastUpdateId":1,"bids":[],"asks":[],"padding":"this-chunked-body-exceeds-the-test-limit"}"#;
            for chunk in body.chunks(16) {
                socket
                    .write_all(format!("{:X}\r\n", chunk.len()).as_bytes())
                    .await
                    .unwrap();
                socket.write_all(chunk).await.unwrap();
                socket.write_all(b"\r\n").await.unwrap();
            }
            socket.write_all(b"0\r\n\r\n").await.unwrap();
        });

        let response = reqwest::get(format!("http://{address}/fapi/v1/depth"))
            .await
            .unwrap();
        assert_eq!(response.content_length(), None);
        let error = bounded_json::<RawSnapshot>(response, 64)
            .await
            .err()
            .expect("body must be rejected");
        assert!(
            error.0.contains("exceeds response bound"),
            "unexpected error: {error}"
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn rate_limit_status_and_headers_are_reported_when_bounded_body_read_fails() {
        let rest_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rest_address = rest_listener.local_addr().unwrap();
        let rest_server = tokio::spawn(async move {
            let (mut socket, _) = rest_listener.accept().await.unwrap();
            let mut request = [0; 2048];
            let _ = socket.read(&mut request).await.unwrap();
            socket
                .write_all(
                    b"HTTP/1.1 418 I'm a teapot\r\nContent-Length: 20000\r\nRetry-After: 120\r\nConnection: close\r\n\r\n",
                )
                .await
                .unwrap();
            socket.write_all(b"body read must not block reporting").await.unwrap();
        });

        let cooldown_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cooldown_address = cooldown_listener.local_addr().unwrap();
        let (reported_tx, reported_rx) = tokio::sync::oneshot::channel();
        let mut reported_tx = Some(reported_tx);
        let cooldown_server = tokio::spawn(async move {
            for index in 0..2 {
                let (mut socket, _) = cooldown_listener.accept().await.unwrap();
                let mut request = [0; 8192];
                let read = socket.read(&mut request).await.unwrap();
                let text = String::from_utf8_lossy(&request[..read]).into_owned();
                if index == 1 {
                    reported_tx.take().unwrap().send(text).unwrap();
                }
                let body = if index == 0 { "null" } else { "{}" };
                socket
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            }
        });

        let client = BinancePublicClient::new_with_endpoints(
            Duration::from_secs(2),
            &format!("http://{rest_address}/"),
            &format!("http://{cooldown_address}/internal/binance/cooldown"),
        )
        .unwrap();
        let error = client.depth_snapshot("BTCUSDT", 5).await.unwrap_err();
        assert!(error.0.contains("418"), "unexpected error: {error}");
        let report = reported_rx.await.unwrap();
        assert!(report.contains("\"status\":418"), "missing status: {report}");
        assert!(report.contains("retry-after"), "missing headers: {report}");
        assert!(report.contains("\"body\":\"\""), "body should be empty: {report}");
        rest_server.await.unwrap();
        cooldown_server.await.unwrap();
    }
}
