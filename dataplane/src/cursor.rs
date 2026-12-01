//! Cursor pagination (keyset.py), for the plans whose cursor values are ints or text: a cursor read as Python reads
//! it, and the next page's `Link` written as Python writes it. Anything else - a value of another type, a token Python
//! would read more leniently - is declined, and the call is forwarded for Python to answer.

use base64::Engine;
use serde_json::Value as Json;

use crate::params::Param;

/// keyset.decode(), for a token whose values are ints and text: those values, to bind as `qag_after_<i>` - or None,
/// for Python to answer (an `invalid_cursor`, or values of a type this doesn't bind).
pub fn decode(token: &str, check: &str, size: usize) -> Option<Vec<Param>> {
    if token.is_empty() || token.len() > 8192 {
        return None;
    }
    // Python pads and decodes leniently - discarding what isn't base64 - so only a token both read alike is served
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(token)
        .ok()?;
    let Json::Object(data) = serde_json::from_slice::<Json>(&bytes).ok()? else {
        return None;
    };
    if data.get("k").and_then(Json::as_str) != Some(check) {
        return None;
    }
    let Some(Json::Array(values)) = data.get("v") else {
        return None;
    };
    if values.len() != size {
        return None;
    }
    values
        .iter()
        .map(|value| match value {
            Json::String(text) => Some(Param::Text(text.clone())),
            // an int as json.loads() reads one: digits, no fraction or exponent, within what binds as i64
            Json::Number(number) if !number.to_string().contains(['.', 'e', 'E']) => {
                number.to_string().parse::<i64>().ok().map(Param::Int)
            }
            _ => None,
        })
        .collect()
}

/// urllib.parse.quote_plus(): what `urlencode()` writes each name and value as.
fn quote_plus(text: &str, out: &mut String) {
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.' | b'-' | b'~' => {
                out.push(byte as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
}

/// app._next_page_url()'s query string: the request's arguments - as werkzeug's `args.items(multi=True)` gives them,
/// each name's values together, names in the order first seen - without `page` and `cursor`, then `cursor`.
pub fn next_query(query: Option<&str>, cursor: &str) -> String {
    let mut grouped: Vec<(String, Vec<String>)> = Vec::new();
    if let Some(query) = query {
        for (name, value) in form_urlencoded::parse(query.as_bytes()) {
            if name == "page" || name == "cursor" {
                continue;
            }
            match grouped.iter_mut().find(|(n, _)| *n == name) {
                Some((_, values)) => values.push(value.into_owned()),
                None => grouped.push((name.into_owned(), vec![value.into_owned()])),
            }
        }
    }
    let mut out = String::new();
    for (name, values) in &grouped {
        for value in values {
            if !out.is_empty() {
                out.push('&');
            }
            quote_plus(name, &mut out);
            out.push('=');
            quote_plus(value, &mut out);
        }
    }
    if !out.is_empty() {
        out.push('&');
    }
    out.push_str("cursor=");
    quote_plus(cursor, &mut out);
    out
}

/// keyset.encode(): `{"k":<check>,"v":[...]}`, its values already JSON, in base64url without padding.
pub fn encode(json: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token(json: &str) -> String {
        encode(json)
    }

    #[test]
    fn reads_ints_and_text_and_declines_the_rest() {
        assert_eq!(
            decode(&token(r#"{"k":"c","v":[7,"a b"]}"#), "c", 2),
            Some(vec![Param::Int(7), Param::Text("a b".into())])
        );
        for json in [
            r#"{"k":"x","v":[7]}"#,
            r#"{"k":"c","v":[7, 8]}"#,
            r#"{"k":"c","v":[null]}"#,
            r#"{"k":"c","v":[1.5]}"#,
            r#"{"k":"c","v":[1e3]}"#,
            r#"{"k":"c","v":[true]}"#,
            r#"{"k":"c","v":[{"$dt":"2026-01-01T00:00:00"}]}"#,
            r#"{"k":"c","v":[99999999999999999999]}"#,
            r#"{"k":"c","v":7}"#,
            r#"[]"#,
        ] {
            assert_eq!(decode(&token(json), "c", 1), None, "{json}");
        }
        assert_eq!(decode("!!!", "c", 1), None);
        assert_eq!(
            decode(&format!("{}==", token(r#"{"k":"c","v":[1]}"#)), "c", 1),
            None
        );
        assert_eq!(decode("", "c", 1), None);
    }

    #[test]
    fn writes_the_next_query_as_urlencode_does() {
        assert_eq!(next_query(None, "abc-_"), "cursor=abc-_");
        assert_eq!(
            next_query(
                Some("page_size=10&page=2&cursor=old&q=a+b%2Fc&tag=x&q=%C3%A9~*"),
                "T"
            ),
            "page_size=10&q=a+b%2Fc&q=%C3%A9~%2A&tag=x&cursor=T"
        );
    }
}
