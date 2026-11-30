//! Exercise production routing with two loopback SOCKS egresses that return distinct bytes.
//! Only the opt-in disposable Windows CI case installs routes, limited to two test addresses.
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::thread;
use std::time::Duration;

use ninja_motor::{EngineKind, Engines, engine, session, tun, vless};
use serde_json::{Value, json};

struct Egress {
    port: u16,
    worker: Option<thread::JoinHandle<()>>,
}

fn read<const N: usize>(socket: &mut TcpStream) -> [u8; N] {
    let mut bytes = [0; N];
    socket.read_exact(&mut bytes).unwrap();
    bytes
}

impl Egress {
    fn new(marker: u8) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let worker = thread::spawn(move || {
            for stream in listener.incoming() {
                let mut s = stream.unwrap();
                s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut head = [0; 2];
                if s.read_exact(&mut head).is_err() { break; }
                let mut methods = vec![0; head[1] as usize];
                s.read_exact(&mut methods).unwrap();
                s.write_all(&[5, 0]).unwrap();
                let addr_type = read::<4>(&mut s)[3];
                let len = match addr_type { 1 => 4, 4 => 16, 3 => read::<1>(&mut s)[0] as usize, _ => panic!("invalid SOCKS address") };
                s.read_exact(&mut vec![0; len + 2]).unwrap();
                s.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]).unwrap();
                let mut request = [0u8; 512];
                if s.read(&mut request).unwrap_or(0) > 0 { s.write_all(&[marker]).unwrap(); }
            }
        });
        Self { port, worker: Some(worker) }
    }
}

impl Drop for Egress {
    fn drop(&mut self) {
        drop(TcpStream::connect(("127.0.0.1", self.port)));
        if let Some(worker) = self.worker.take() { let _ = worker.join(); }
    }
}

fn socket(addr: SocketAddr) -> TcpStream {
    let s = TcpStream::connect_timeout(&addr, Duration::from_secs(5)).unwrap_or_else(|err| panic!("TCP connect to {addr}: {err}"));
    s.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
    s
}

fn through_proxy(port: u16, destination: &str) -> TcpStream {
    let mut s = socket(([127, 0, 0, 1], port).into());
    s.write_all(&[5, 1, 0]).unwrap();
    assert_eq!(read::<2>(&mut s), [5, 0]);
    let mut request = vec![5, 1, 0];
    match destination.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => { request.push(1); request.extend(ip.octets()); }
        Ok(IpAddr::V6(ip)) => { request.push(4); request.extend(ip.octets()); }
        Err(_) => { request.extend([3, destination.len() as u8]); request.extend(destination.as_bytes()); }
    }
    request.extend(80u16.to_be_bytes());
    s.write_all(&request).unwrap();
    let reply = read::<4>(&mut s);
    assert_eq!(reply[1], 0);
    match reply[3] { 1 => { read::<6>(&mut s); }, 4 => { read::<18>(&mut s); }, n => panic!("reply address type {n}") }
    s
}

fn expect_marker(mut s: TcpStream, host: Option<&str>, marker: u8, case: &str) {
    match host {
        Some(host) => write!(s, "GET / HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").unwrap(),
        None => s.write_all(b"PING\r\n").unwrap(),
    }
    assert_eq!(read::<1>(&mut s)[0] as char, marker as char, "{case} ({host:?})");
}

fn engine_root() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().into()
}

fn check_and_run(config: &mut Value, kind: EngineKind, port: u16, forward: &Egress, direct: &Egress,
    test: impl FnOnce()) {
    let engines = Engines::load(&engine_root()).unwrap();
    let exe = engines.path(kind);
    let scratch = tempfile::tempdir().unwrap();
    let original = engine::ConfigFile::write(scratch.path(), "production", config).unwrap();
    engine::check_config(kind, exe, original.path()).unwrap();
    for outbound in config["outbounds"].as_array_mut().unwrap() {
        let tag = outbound["tag"].as_str().unwrap();
        let egress = if tag == "direct" { direct.port } else { forward.port };
        *outbound = match kind {
            EngineKind::SingBox => json!({"type":"socks","tag":tag,"version":"5","server":"127.0.0.1","server_port":egress}),
            EngineKind::Xray => json!({"protocol":"socks","tag":tag,"settings":{"servers":[{"address":"127.0.0.1","port":egress}]}}),
        };
    }
    let file = engine::ConfigFile::write(scratch.path(), "fixture", config).unwrap();
    let log = scratch.path().join("engine.log");
    let _engine = engine::RunningEngine::start(kind, exe, file.path(), &log, port).unwrap();
    if let Err(reason) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(test)) {
        eprintln!("{}", std::fs::read_to_string(log).unwrap_or_default());
        std::panic::resume_unwind(reason);
    }
}

fn port() -> u16 {
    TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port()
}

#[test]
fn local_proxy_routes_in_both_engines() {
    let engines = Engines::load(&engine_root()).unwrap();
    if !engines.path(EngineKind::Xray).exists() || !engines.path(EngineKind::SingBox).exists() {
        assert!(std::env::var_os("CI").is_none(), "CI requires the actual engines");
        return;
    }
    let direct = Egress::new(b'D');
    let vpn = Egress::new(b'V');
    for transport in ["tcp", "xhttp"] {
        let link = format!("vless://11111111-2222-4333-8444-555555555555@vpn.example.org:443?type={transport}&security=tls");
        let profile = vless::parse_vless(&link).unwrap();
        for enabled in [false, true] {
            let port = port();
            let mut cfg = session::proxy_config(&profile, port, enabled);
            check_and_run(&mut cfg, profile.engine(), port, &vpn, &direct, || {
                for (destination, host, russian) in [
                    ("service.example.ru", None, true), ("xn--e1afmkfd.xn--p1ai", None, true),
                    ("cdn.vk.com", None, true), ("mvideo.edna.io", None, true),
                    ("other.mvideo.edna.io", None, false), ("vk.com.example.net", None, false),
                    ("www.google.com", None, false), ("77.88.8.8", None, true),
                    ("2a02:6b8::feed:0ff", None, true), ("1.0.0.1", None, false),
                    ("192.0.2.24", Some("www.vk.com"), true),
                    ("77.88.8.8", Some("foreign.example.net"), false),
                    ("77.88.8.8", Some("77.88.8.8:80"), true),
                ] {
                    let marker = if enabled && russian { b'D' } else { b'V' };
                    expect_marker(through_proxy(port, destination), host, marker, &format!("{transport}, {enabled}, {destination}"));
                }
            });
        }
    }
}

#[test]
fn windows_device_routes_real_app_connections() {
    if std::env::var_os("NINJA_TEST_DEVICE_ROUTES").is_none() { return; }
    assert!(cfg!(windows) && std::env::var_os("GITHUB_ACTIONS").is_some());
    let direct = Egress::new(b'D');
    let vpn = Egress::new(b'V');
    let port = port();
    let mut cfg = tun::config(&tun::TunOptions {
        split: tun::Split::Except(vec![]), direct_ru: true, proxy_port: 2080, bypass: vec![], servers: vec![],
        only_routes: vec!["77.88.8.8/32".into(), "192.0.2.24/32".into()], verbose: true,
    });
    assert_eq!(cfg["dns"]["strategy"], "prefer_ipv4");
    assert_eq!(cfg["inbounds"][0]["address"].as_array().unwrap().len(), 2);
    cfg["inbounds"].as_array_mut().unwrap().push(json!({"type":"mixed","listen":"127.0.0.1","listen_port":port}));
    check_and_run(&mut cfg, EngineKind::SingBox, port, &vpn, &direct, || {
        // A loopback listener is ready before Windows necessarily selects the new Wintun routes.
        // Check the actual route table before opening any connection to the two fixture addresses.
        let ready = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", r#"
                $end = (Get-Date).AddSeconds(30)
                do {
                    $ok = @(foreach ($ip in '77.88.8.8','192.0.2.24') {
                        Find-NetRoute -RemoteIPAddress $ip -ErrorAction SilentlyContinue |
                            Where-Object { $_.InterfaceAlias -eq 'ninja-vpn' -and $_.DestinationPrefix -eq "$ip/32" }
                    })
                    if ($ok.Count -eq 2) { exit 0 }
                    Start-Sleep -Milliseconds 250
                } while ((Get-Date) -lt $end)
                Get-NetRoute -InterfaceAlias 'ninja-vpn' -ErrorAction SilentlyContinue | Out-String | Write-Host
                exit 1
            "#])
            .status().unwrap();
        assert!(ready.success(), "Windows did not select the two scoped Ninja routes");
        for (ip, host, expected) in [
            ("77.88.8.8", None, b'D'), ("192.0.2.24", None, b'V'),
            ("192.0.2.24", Some("app.vk.com"), b'D'), ("77.88.8.8", Some("shop.example.net"), b'V'),
        ] {
            expect_marker(socket(format!("{ip}:80").parse().unwrap()), host, expected, ip);
        }
    });
}
