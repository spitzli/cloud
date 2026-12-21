// Included in the pinned crate's test helpers. These keys are never compiled
// into the binary, sent to Cargo, written to disk or printed in readiness.
fn random_sandbox_token() -> String {
    use std::io::Read;
    let mut bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom")
        .unwrap()
        .read_exact(&mut bytes)
        .unwrap();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn sandbox_operator_token() -> &'static str {
    static TOKEN: std::sync::LazyLock<String> = std::sync::LazyLock::new(random_sandbox_token);
    &TOKEN
}

fn sandbox_rpc_token() -> &'static str {
    static TOKEN: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        use std::io::Read;
        if std::env::var_os("SANDBOX_RPC_STDIN").is_none() {
            return random_sandbox_token();
        }
        let mut bytes = [0u8; 64];
        std::io::stdin().read_exact(&mut bytes).unwrap();
        assert!(bytes.iter().all(u8::is_ascii_hexdigit));
        String::from_utf8(bytes.into()).unwrap()
    });
    &TOKEN
}
