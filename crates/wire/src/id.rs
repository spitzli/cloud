//! Canonical positive signed-64-bit identifiers shared by Cloud adapters.

pub fn parse(value: &str) -> Option<i64> {
    if !matches!(value.as_bytes().first(), Some(b'1'..=b'9'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    value.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_canonical_positive_decimals_are_valid() {
        for value in [
            "0",
            "01",
            "+1",
            "-1",
            "9223372036854775808",
            "",
            "abc",
            "1.0",
            "1\n",
        ] {
            assert_eq!(parse(value), None);
        }
        assert_eq!(parse("9223372036854775807"), Some(i64::MAX));
    }
}
