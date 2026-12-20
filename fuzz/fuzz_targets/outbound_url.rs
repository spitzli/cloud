#![no_main]

use libfuzzer_sys::fuzz_target;
use url::{Host, Url};

fuzz_target!(|data: &[u8]| {
    let Ok(input) = std::str::from_utf8(data) else {
        return;
    };
    if let Ok(url) = Url::parse(input) {
        let _ = matches!(url.scheme(), "http" | "https");
        if let Some(Host::Ipv4(v4)) = url.host() {
            let _ = v4.is_loopback() || v4.is_private() || v4.is_link_local();
        }
    }
});
