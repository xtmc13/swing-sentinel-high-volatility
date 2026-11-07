use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use swing_sentinel_core::model::PublicEvent;
use swing_sentinel_core::public_market::{parse_public_message, BinancePublicClient};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[test]
fn stream_url_contains_only_required_public_market_channels() {
    let url = BinancePublicClient::stream_url("BTCUSDT");
    assert_eq!(
        url,
        "wss://fstream.binance.com/stream?streams=btcusdt@aggTrade/btcusdt@bookTicker/btcusdt@depth@100ms/btcusdt@markPrice@1s/btcusdt@kline_1m"
    );
    assert!(!url.contains("listenKey"));
}

#[test]
fn parses_all_required_public_event_types() {
    let trade = r#"{"stream":"btcusdt@aggTrade","data":{"e":"aggTrade","E":1000,"s":"BTCUSDT","p":"100.5","q":"2.5","m":false}}"#;
    let PublicEvent::Trade {
        data,
        received_time,
    } = parse_public_message(1001, trade).unwrap()
    else {
        panic!("expected trade")
    };
    assert_eq!(data.price, 100.5);
    assert_eq!(data.quantity, 2.5);
    assert!(!data.is_buyer_maker);
    assert_eq!(received_time, 1001);

    let book = r#"{"stream":"btcusdt@bookTicker","data":{"e":"bookTicker","E":1002,"b":"100.0","B":"3.0","a":"101.0","A":"4.0"}}"#;
    let PublicEvent::BookTicker { bid, ask, .. } = parse_public_message(1003, book).unwrap() else {
        panic!("expected book ticker")
    };
    assert_eq!(bid.price, 100.0);
    assert_eq!(ask.quantity, 4.0);

    let depth = r#"{"stream":"btcusdt@depth@100ms","data":{"e":"depthUpdate","E":1004,"U":10,"u":11,"pu":9,"b":[["100.0","3.0"]],"a":[["101.0","4.0"]]}}"#;
    let PublicEvent::Depth { data, .. } = parse_public_message(1005, depth).unwrap() else {
        panic!("expected depth")
    };
    assert_eq!(
        (
            data.first_update_id,
            data.final_update_id,
            data.previous_final_update_id
        ),
        (10, 11, 9)
    );
    assert_eq!(data.bids[0].price, 100.0);

    let mark =
        r#"{"stream":"btcusdt@markPrice@1s","data":{"e":"markPriceUpdate","E":1006,"p":"100.25"}}"#;
    let PublicEvent::MarkPrice { data, .. } = parse_public_message(1007, mark).unwrap() else {
        panic!("expected mark price")
    };
    assert_eq!(data.price, 100.25);

    let kline = r#"{"stream":"btcusdt@kline_1m","data":{"e":"kline","E":1008,"k":{"t":0,"T":59999,"i":"1m","o":"100","h":"102","l":"99","c":"101","v":"12.5","x":true}}}"#;
    let PublicEvent::Kline { data, .. } = parse_public_message(1009, kline).unwrap() else {
        panic!("expected kline")
    };
    assert!(data.is_closed);
    assert_eq!(data.close, 101.0);
}

#[test]
fn malformed_or_cross_symbol_events_are_rejected() {
    let malformed = r#"{"stream":"btcusdt@aggTrade","data":{"e":"aggTrade","E":1000,"s":"BTCUSDT","p":"not-a-price","q":"2.5","m":false}}"#;
    assert!(parse_public_message(1001, malformed).is_err());

    let wrong_symbol = r#"{"stream":"ethusdt@aggTrade","data":{"e":"aggTrade","E":1000,"s":"BTCUSDT","p":"100.5","q":"2.5","m":false}}"#;
    assert!(parse_public_message(1001, wrong_symbol).is_err());
}

#[tokio::test]
async fn depth_snapshot_stops_before_binance_during_shared_mainnet_cooldown() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let blocked_until = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
        + 120_000;
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = [0; 2048];
        let size = socket.read(&mut request).await.unwrap();
        let request = String::from_utf8_lossy(&request[..size]);
        assert!(request.starts_with("GET /internal/binance/cooldown?source=MAINNET HTTP/1.1"));
        let body = format!(r#"{{"blockedUntil":{blocked_until},"reason":"HTTP 429"}}"#);
        socket
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    });

    let client = BinancePublicClient::new_with_cooldown_endpoint(
        Duration::from_secs(1),
        &format!("http://{address}/internal/binance/cooldown"),
    )
    .unwrap();
    let error = client.depth_snapshot("BTCUSDT", 5).await.unwrap_err();

    assert!(
        error.0.contains("cooldown active"),
        "unexpected error: {error}"
    );
    assert!(error.0.contains(&blocked_until.to_string()));
    server.await.unwrap();
}

#[tokio::test]
async fn rust_rate_limit_is_reported_and_blocks_the_next_snapshot() {
    let cooldown_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cooldown_address = cooldown_listener.local_addr().unwrap();
    let binance_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let binance_address = binance_listener.local_addr().unwrap();
    let reported = Arc::new(AtomicBool::new(false));
    let server_reported = reported.clone();
    let blocked_until = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
        + 120_000;

    let cooldown_server = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut socket, _) = cooldown_listener.accept().await.unwrap();
            let mut request = [0; 8192];
            let size = socket.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..size]);
            let body = if request.starts_with("POST ") {
                assert!(request.contains("/internal/binance/cooldown"));
                assert!(request.contains("\"status\":429"));
                assert!(request.contains("\"retry-after\":\"120\""));
                server_reported.store(true, Ordering::SeqCst);
                r#"{"ok":true}"#.to_owned()
            } else if server_reported.load(Ordering::SeqCst) {
                format!(r#"{{"blockedUntil":{blocked_until},"reason":"HTTP 429"}}"#)
            } else {
                "null".to_owned()
            };
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        }
    });
    let binance_server = tokio::spawn(async move {
        let (mut socket, _) = binance_listener.accept().await.unwrap();
        let mut request = [0; 2048];
        let _ = socket.read(&mut request).await.unwrap();
        let body = r#"{"code":-1003}"#;
        socket
            .write_all(
                format!(
                    "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 120\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    });

    let client = BinancePublicClient::new_with_endpoints(
        Duration::from_secs(1),
        &format!("http://{binance_address}"),
        &format!("http://{cooldown_address}/internal/binance/cooldown"),
    )
    .unwrap();
    let first = client.depth_snapshot("BTCUSDT", 5).await.unwrap_err();
    let second = client.depth_snapshot("BTCUSDT", 5).await.unwrap_err();

    assert!(first.0.contains("429"), "unexpected error: {first}");
    assert!(
        second.0.contains("cooldown active"),
        "unexpected error: {second}"
    );
    assert!(reported.load(Ordering::SeqCst));
    cooldown_server.await.unwrap();
    binance_server.await.unwrap();
}

#[tokio::test]
async fn failed_cooldown_report_keeps_rust_locally_blocked() {
    let cooldown_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cooldown_address = cooldown_listener.local_addr().unwrap();
    let binance_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let binance_address = binance_listener.local_addr().unwrap();
    let cooldown_server = tokio::spawn(async move {
        for index in 0..2 {
            let (mut socket, _) = cooldown_listener.accept().await.unwrap();
            let mut request = [0; 8192];
            let _ = socket.read(&mut request).await.unwrap();
            let (status, body) = if index == 0 {
                ("200 OK", "null")
            } else {
                ("500 Internal Server Error", r#"{"error":"offline"}"#)
            };
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        }
    });
    let binance_server = tokio::spawn(async move {
        let (mut socket, _) = binance_listener.accept().await.unwrap();
        let mut request = [0; 2048];
        let _ = socket.read(&mut request).await.unwrap();
        let body = r#"{"code":-1003}"#;
        socket
            .write_all(
                format!(
                    "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 120\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    });

    let client = BinancePublicClient::new_with_endpoints(
        Duration::from_secs(1),
        &format!("http://{binance_address}"),
        &format!("http://{cooldown_address}/internal/binance/cooldown"),
    )
    .unwrap();
    let first = client.depth_snapshot("BTCUSDT", 5).await.unwrap_err();
    let second = client.depth_snapshot("BTCUSDT", 5).await.unwrap_err();

    assert!(first.0.contains("cooldown report failed"));
    assert!(
        second.0.contains("cooldown active"),
        "unexpected error: {second}"
    );
    cooldown_server.await.unwrap();
    binance_server.await.unwrap();
}

#[tokio::test]
async fn oversized_rate_limit_body_keeps_rust_locally_blocked() {
    let cooldown_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cooldown_address = cooldown_listener.local_addr().unwrap();
    let binance_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let binance_address = binance_listener.local_addr().unwrap();
    let cooldown_server = tokio::spawn(async move {
        for index in 0..2 {
            let (mut socket, _) = cooldown_listener.accept().await.unwrap();
            let mut request = [0; 2048];
            let _ = socket.read(&mut request).await.unwrap();
            let body = if index == 0 { "null" } else { "{}" };
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        }
    });
    let binance_server = tokio::spawn(async move {
        let (mut socket, _) = binance_listener.accept().await.unwrap();
        let mut request = [0; 2048];
        let _ = socket.read(&mut request).await.unwrap();
        let body = vec![b'x'; 16 * 1024 + 1];
        socket
            .write_all(
                format!(
                    "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 120\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        socket.write_all(&body).await.unwrap();
    });

    let client = BinancePublicClient::new_with_endpoints(
        Duration::from_secs(1),
        &format!("http://{binance_address}"),
        &format!("http://{cooldown_address}/internal/binance/cooldown"),
    )
    .unwrap();
    let first = client.depth_snapshot("BTCUSDT", 5).await.unwrap_err();
    let second = client.depth_snapshot("BTCUSDT", 5).await.unwrap_err();

    assert!(first.0.contains("exceeds response bound"));
    assert!(
        second.0.contains("cooldown active"),
        "unexpected error: {second}"
    );
    cooldown_server.await.unwrap();
    binance_server.await.unwrap();
}
