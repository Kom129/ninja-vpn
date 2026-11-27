//! Задержка настоящего HTTP-запроса через каждый профиль. Проверочные ядра
//! слушают только случайные порты loopback, отдельно от рабочего подключения.

use std::net::TcpListener;
use std::path::Path;
use std::sync::{Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::engine::{self, ConfigFile, EngineKind, Engines, RunningEngine};
use crate::profile::Profile;
use crate::{singbox, t, xray};

const TARGETS: &[&str] = &["https://www.google.com/generate_204", "https://cp.cloudflare.com/generate_204"];
const ATTEMPT: Duration = Duration::from_secs(4);
const BUDGET: Duration = Duration::from_secs(7);
// Один общий лимит для всех источников и обоих ядер. Если проверяется один
// большой список, он может занять все 64 места, как и в версии 1.2.1.
static SLOTS: (Mutex<usize>, Condvar) = (Mutex::new(64), Condvar::new());

struct ProbeSlot;

impl ProbeSlot {
    fn acquire() -> Self {
        let (available, changed) = &SLOTS;
        let mut free = changed.wait_while(available.lock().unwrap(), |n| *n == 0).unwrap();
        *free -= 1;
        Self
    }
}

impl Drop for ProbeSlot {
    fn drop(&mut self) {
        let (available, changed) = &SLOTS;
        *available.lock().unwrap() += 1;
        changed.notify_one();
    }
}

#[derive(Debug, Clone)]
pub struct ProbeResult {
    pub key: String,
    pub latency: Option<Duration>,
    pub error: Option<String>,
}

pub enum ProbeEvent<'a> {
    Started(&'a str),
    Finished(&'a ProbeResult),
}

pub fn probe_all(items: Vec<(String, Profile)>, engines: &Engines, runtime: &Path) -> Vec<ProbeResult> {
    probe_all_with_progress(items, engines, runtime, |_| {})
}

pub fn probe_all_with_progress(
    items: Vec<(String, Profile)>,
    engines: &Engines,
    runtime: &Path,
    progress: impl Fn(ProbeEvent<'_>) + Sync,
) -> Vec<ProbeResult> {
    if items.is_empty() {
        return Vec::new();
    }
    let workspace = std::fs::create_dir_all(runtime)
        .and_then(|()| tempfile::Builder::new().prefix("probe-").tempdir_in(runtime));
    let workspace = match workspace {
        Ok(dir) => dir,
        Err(e) => return failed(items.iter(), t!("probe.config_write", why = e), &progress),
    };

    let dir = workspace.path();
    let progress = &progress;
    thread::scope(|scope| {
        let mut handles = Vec::new();
        for kind in [EngineKind::SingBox, EngineKind::Xray] {
            let group: Vec<_> = items.iter().filter(|(_, profile)| profile.engine() == kind).collect();
            if !group.is_empty() {
                handles.push(scope.spawn(move || probe_group(kind, &group, engines, dir, progress)));
            }
        }
        handles.into_iter().flat_map(|handle| handle.join().expect("probe worker")).collect()
    })
}

fn failed<'a>(
    group: impl Iterator<Item = &'a (String, Profile)>,
    reason: String,
    progress: &impl Fn(ProbeEvent<'_>),
) -> Vec<ProbeResult> {
    group.map(|(key, _)| {
        let result = ProbeResult { key: key.clone(), latency: None, error: Some(reason.clone()) };
        progress(ProbeEvent::Finished(&result));
        result
    }).collect()
}

fn probe_group(
    kind: EngineKind,
    group: &[&(String, Profile)],
    engines: &Engines,
    dir: &Path,
    progress: &(impl Fn(ProbeEvent<'_>) + Sync),
) -> Vec<ProbeResult> {
    let fail = |reason| failed(group.iter().copied(), reason, progress);
    // Держим выделенные порты до запуска проверочного ядра: другая группа
    // может в это же время готовить конфиг и запрашивать порты у Windows.
    let bindings: std::io::Result<Vec<_>> = (0..group.len()).map(|_| {
        let socket = TcpListener::bind(("127.0.0.1", 0))?;
        let port = socket.local_addr()?.port();
        Ok((socket, port))
    }).collect();
    let bindings = match bindings {
        Ok(list) => list,
        Err(e) => return fail(t!("probe.no_ports", why = e)),
    };
    let pairs: Vec<_> = group.iter().zip(&bindings).map(|((_, profile), (_, port))| (profile, *port)).collect();
    let config = match kind {
        EngineKind::SingBox => singbox::probe_config(&pairs),
        EngineKind::Xray => xray::probe_config(&pairs),
    };
    let file = match ConfigFile::write(dir, kind.name(), &config) {
        Ok(file) => file,
        Err(e) => return fail(t!("probe.config_write", why = e)),
    };
    let exe = engines.path(kind);
    if let Err(e) = engine::check_config(kind, exe, file.path()) {
        return fail(e.to_string());
    }
    let ports: Vec<_> = bindings.into_iter().map(|(_, port)| port).collect();
    let log = dir.join(format!("{}.log", kind.name()));
    let _engine = match RunningEngine::start(kind, exe, file.path(), &log, ports[0]) {
        Ok(engine) => engine,
        Err(e) => return fail(e.to_string()),
    };
    drop(file);

    thread::scope(|scope| {
        let mut handles = Vec::with_capacity(group.len());
        for ((key, _), port) in group.iter().copied().zip(ports) {
            let slot = ProbeSlot::acquire();
            handles.push(scope.spawn(move || {
                let _slot = slot;
                progress(ProbeEvent::Started(key));
                let result = measure(key.clone(), port);
                progress(ProbeEvent::Finished(&result));
                result
            }));
        }
        handles.into_iter().map(|handle| handle.join().expect("probe request")).collect()
    })
}

fn measure(key: String, port: u16) -> ProbeResult {
    let proxy = ureq::Proxy::new(&format!("http://127.0.0.1:{port}")).expect("loopback proxy URL");
    let agent: ureq::Agent = ureq::Agent::config_builder().proxy(Some(proxy)).max_redirects(0).build().into();
    let result = measure_targets(&agent, TARGETS, ATTEMPT, BUDGET);
    match result {
        Ok(elapsed) => ProbeResult { key, latency: Some(elapsed), error: None },
        Err(error) => ProbeResult { key, latency: None, error: Some(error) },
    }
}

fn measure_targets(agent: &ureq::Agent, targets: &[&str], attempt: Duration, budget: Duration) -> Result<Duration, String> {
    let deadline = Instant::now() + budget;
    let mut last = t!("probe.no_answer");
    for url in targets {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() { break; }
        match sample(agent, url, remaining.min(attempt)) {
            Ok(first) => {
                // Как раньше, сохраняем лучший из холодного и повторного замеров.
                // Медленный повтор уже не улучшит первый результат.
                let warm = first.min(deadline.saturating_duration_since(Instant::now()));
                return Ok(if warm.is_zero() { first } else { first.min(sample(agent, url, warm).unwrap_or(first)) });
            }
            Err(reason) => last = reason,
        }
    }
    Err(last)
}

fn sample(agent: &ureq::Agent, url: &str, timeout: Duration) -> Result<Duration, String> {
    let started = Instant::now();
    match agent.get(url).config().timeout_global(Some(timeout)).build().call() {
        Ok(response) if response.status().as_u16() == 204 => Ok(started.elapsed()),
        Ok(response) => Err(format!("HTTP {}", response.status().as_u16())),
        Err(ureq::Error::Timeout(_)) => Err(t!("probe.no_answer")),
        Err(e) => Err(short_reason(&e.to_string())),
    }
}

fn short_reason(raw: &str) -> String {
    if raw.contains("10054") || raw.contains("10053") || raw.contains("разорвал") {
        t!("probe.reset")
    } else if raw.contains("10061") {
        t!("probe.refused")
    } else {
        raw.chars().take(80).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn unexpected_http_status_is_not_a_ping_and_timeout_uses_the_second_target() {
        let agent: ureq::Agent = ureq::Agent::config_builder().proxy(None).build().into();
        let silent = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let responding = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let slow = format!("http://{}/", silent.local_addr().unwrap());
        let fast = format!("http://{}/", responding.local_addr().unwrap());
        let budget = Duration::from_secs(2);
        thread::scope(|scope| {
            scope.spawn(|| {
                for status in ["200 OK", "204 No Content"] {
                    let (mut stream, _) = responding.accept().unwrap();
                    let mut request = [0; 2048];
                    stream.read(&mut request).unwrap();
                    write!(stream, "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                }
            });
            assert_eq!(sample(&agent, &fast, budget).unwrap_err(), "HTTP 200");
            assert!(measure_targets(&agent, &[&slow, &fast], Duration::from_millis(250), budget).is_ok());
        });
    }
}
