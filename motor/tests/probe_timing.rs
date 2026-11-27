use std::net::TcpListener;
use std::path::PathBuf;
use std::time::Instant;

use ninja_motor::{Engines, probe::probe_all, vless::parse_vless};

// Одинаковый сценарий можно запустить на 1.2.1 и на новой версии. Оба локальных
// сервера принимают TCP, но молчат во время TLS. Рабочего подключения здесь нет.
#[test]
fn two_silent_engines() {
    let root = std::env::var_os("NINJA_TEST_ENGINE_ROOT").map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".."));
    let engines = Engines::load(&root).unwrap();
    if ![ninja_motor::EngineKind::SingBox, ninja_motor::EngineKind::Xray].iter().all(|k| engines.path(*k).is_file()) {
        assert!(std::env::var_os("CI").is_none(), "CI requires both pinned engines");
        eprintln!("Skipped: test engines are unavailable");
        return;
    }
    let mut items = Vec::new();
    let mut listeners = Vec::new();
    for transport in ["tcp", "xhttp"] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let link = format!("vless://11111111-2222-4333-8444-555555555555@127.0.0.1:{port}?type={transport}&security=tls&sni=localhost#test");
        items.push((transport.into(), parse_vless(&link).unwrap()));
        listeners.push(listener);
    }
    let runtime = std::env::temp_dir().join(format!("ninja-timing-{}", std::process::id()));
    let started = Instant::now();
    let results = probe_all(items, &engines, &runtime);
    let elapsed = started.elapsed();
    for listener in listeners {
        listener.set_nonblocking(true).unwrap();
        assert!(listener.accept().is_ok(), "probe did not reach the local test server");
    }
    assert_eq!(results.len(), 2);
    assert!(results.iter().all(|r| r.latency.is_none() && r.error.is_some()));
    println!("PROBE_ELAPSED_MS={}", elapsed.as_millis());
    let _ = std::fs::remove_dir_all(runtime);
}
