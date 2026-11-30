//! Offline routing policy shared by the device tunnel and both local proxy engines.
use serde_json::{Value, json};

const SUFFIXES: &str = include_str!("../data/ru-domains.txt");
const HOSTS: &str = include_str!("../data/ru-hosts.txt");
const NETWORKS: &str = include_str!("../data/ru-networks.txt");

fn lines(data: &'static str) -> Vec<&'static str> {
    data.lines().collect()
}

pub(crate) fn domain_match() -> Value {
    json!({ "domain_suffix": lines(SUFFIXES), "domain": lines(HOSTS) })
}

/// Keep a recognized foreign hostname on the VPN even when it shares a Russian IP.
pub(crate) fn sing_rules() -> [Value; 2] {
    let mut domains = domain_match();
    domains["outbound"] = json!("direct");
    [domains, json!({
        "type": "logical", "mode": "and", "rules": [
            { "domain_regex": [".+"], "invert": true },
            { "ip_cidr": lines(NETWORKS) }
        ], "outbound": "direct"
    })]
}

pub(crate) fn enable_proxy(config: &mut Value, kind: crate::EngineKind) {
    let outbounds = config["outbounds"].as_array_mut().expect("local proxy outbounds");
    match kind {
        crate::EngineKind::SingBox => {
            outbounds.push(json!({"type": "direct", "tag": "direct"}));
            let mut rules = vec![json!({ "action": "sniff" })];
            rules.extend(sing_rules());
            config["route"]["rules"] = json!(rules);
        }
        crate::EngineKind::Xray => {
            outbounds.push(json!({"protocol": "freedom", "tag": "direct"}));
            config["inbounds"][0]["sniffing"] = json!({
                "enabled": true, "destOverride": ["http", "tls", "quic"], "routeOnly": true
            });
            let domains: Vec<_> = SUFFIXES.lines().map(|d| format!("domain:{d}"))
                .chain(HOSTS.lines().map(|d| format!("full:{d}"))).collect();
            config["routing"] = json!({
                "domainStrategy": "AsIs", "rules": [
                    {"type":"field", "domain": domains, "outboundTag":"direct"},
                    {"type":"field", "domain":["regexp:.+"], "outboundTag":"proxy"},
                    {"type":"field", "ip":lines(NETWORKS), "outboundTag":"direct"}
                ]
            });
        }
    }
}
