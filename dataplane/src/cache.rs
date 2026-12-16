//! The response cache Python keeps in Redis for a saved query with a `cache_ttl` (rediscache.py, ADR 0036): the same
//! entries, under the same keys, read and written here - so a call answered from the cache by either process is the
//! answer the other would have given, and a result either one stored serves both.
//!
//! Only with Redis, as the rate limits: without it Python's cache is its own process's memory, which nothing here can
//! reach, and the query stays with Python. When Redis fails, the call is forwarded: Python treats that as a miss.

use std::collections::HashMap;

use redis::aio::ConnectionManager;
use serde_json::{Map, Value as Json};
use sha2::{Digest, Sha256};

use crate::params::{Param, Supplied};

/// rediscache._PREFIX: each entry, a hash
const PREFIX: &str = "qag:cache:";
/// rediscache._GENERATIONS: live queries' counters (ADR 0033), one hash shared by every process
const GENERATIONS: &str = "qag:cache-generations";

/// A saved query's cache, as dataplane.build() plans it: its entries' lifetime, the parts of their keys that are the
/// same for every call it plans, the cache browser's description of them, and the live-query counters they depend on.
#[derive(Debug, serde::Deserialize)]
pub struct CachePlan {
    pub ttl: u64,
    /// connection, database, format, mask, name, uuid, version, workspace - as cache.ResponseCache.key() takes them
    pub key: Map<String, Json>,
    /// cache_meta, but its page: name, version, connection, format, workspace
    pub meta: Map<String, Json>,
    /// live.response_fields(): empty unless live queries are on
    #[serde(default)]
    pub fields: Vec<String>,
}

/// `cache.ResponseCache.key()` for this call: the SHA-256 of `json.dumps(parts, sort_keys=True, default=str)`, its
/// parts the plan's and the call's own - its resolved values, page, page size and keyset cursor. None when a value
/// isn't one this writes as Python does (an integer past 64 bits, an object): the call is then Python's.
pub fn key(
    plan: &CachePlan,
    values: &HashMap<String, Supplied>,
    page: i64,
    page_size: i64,
    cursor: Option<&str>,
) -> Option<String> {
    let mut parts: Vec<(&str, String)> = Vec::with_capacity(10);
    for (name, value) in &plan.key {
        parts.push((name.as_str(), crate::pyfmt::dumps(value)));
    }
    let mut cursor_text = String::new();
    match cursor {
        Some(token) => crate::render::json_string(token, &mut cursor_text),
        None => cursor_text.push_str("null"),
    }
    parts.push(("cursor", cursor_text));
    parts.push(("page", page.to_string()));
    parts.push(("page_size", page_size.to_string()));
    parts.push(("values", dump_values(values)?));
    parts.sort_by(|a, b| a.0.cmp(b.0));
    let mut text = String::from("{");
    for (i, (name, value)) in parts.iter().enumerate() {
        if i > 0 {
            text.push_str(", ");
        }
        crate::render::json_string(name, &mut text);
        text.push_str(": ");
        text.push_str(value);
    }
    text.push('}');
    Some(hex::encode(Sha256::digest(text.as_bytes())))
}

/// `json.dumps(values, sort_keys=True)`: names in code point order (UTF-8's byte order is the same), ", " and ": ".
pub fn dump_values(values: &HashMap<String, Supplied>) -> Option<String> {
    let mut names: Vec<&String> = values.keys().collect();
    names.sort();
    let mut out = String::from("{");
    for (i, name) in names.into_iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        crate::render::json_string(name, &mut out);
        out.push_str(": ");
        dump_supplied(&values[name], &mut out)?;
    }
    out.push('}');
    Some(out)
}

fn dump_supplied(value: &Supplied, out: &mut String) -> Option<()> {
    match value {
        Supplied::Value(param) => dump_param(param, out),
        Supplied::List(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                dump_supplied(item, out)?;
            }
            out.push(']');
            Some(())
        }
        Supplied::Unsupported => None,
    }
}

fn dump_param(param: &Param, out: &mut String) -> Option<()> {
    match param {
        Param::Null => out.push_str("null"),
        Param::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Param::Int(n) => out.push_str(&n.to_string()),
        // Python writes NaN and Infinity, which aren't JSON: never resolved here, and Python's if they were
        Param::Float(f) if f.is_finite() => out.push_str(&crate::pyfmt::repr(*f)),
        Param::Float(_) => return None,
        Param::Text(s) => crate::render::json_string(s, out),
        Param::List(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                dump_param(item, out)?;
            }
            out.push(']');
        }
    }
    Some(())
}

/// An entry as RedisResponseCache.lookup() reads it.
#[derive(Debug)]
pub struct Entry {
    pub body: Vec<u8>,
    pub content_type: String,
    /// The response's own headers, replayed on a hit: render()'s X-Page, X-Page-Size, X-Row-Count and X-Has-More,
    /// and a keyset page's X-Next-Cursor (REPLAYED)
    pub headers: Vec<(String, String)>,
    pub etag: String,
}

/// What a lookup found: a fresh entry, or none - with the live-query counters as they are now, which an entry stored
/// for this miss keeps (read before its query runs, so a change during it leaves that entry out of date already).
pub struct Found {
    pub entry: Option<Entry>,
    pub generations: Map<String, Json>,
}

/// RedisResponseCache.lookup(): the entry and its fields' counters, in one round trip. Err when Redis failed.
pub async fn lookup(
    connection: &mut ConnectionManager,
    key: &str,
    fields: &[String],
) -> Result<Found, String> {
    let full = format!("{PREFIX}{key}");
    let (raw, counts): (HashMap<String, Vec<u8>>, Vec<Option<String>>) = if fields.is_empty() {
        let raw = redis::cmd("HGETALL")
            .arg(&full)
            .query_async(connection)
            .await
            .map_err(|e| e.to_string())?;
        (raw, Vec::new())
    } else {
        redis::pipe()
            .cmd("HGETALL")
            .arg(&full)
            .cmd("HMGET")
            .arg(GENERATIONS)
            .arg(fields)
            .query_async(connection)
            .await
            .map_err(|e| e.to_string())?
    };
    let mut generations = Map::new();
    for (field, count) in fields.iter().zip(counts.iter()) {
        // int(count or 0)
        let count = match count.as_deref() {
            None | Some("") => 0,
            Some(text) => text.trim().parse::<i64>().map_err(|e| e.to_string())?,
        };
        generations.insert(field.clone(), Json::from(count));
    }
    if raw.is_empty() {
        return Ok(Found {
            entry: None,
            generations,
        });
    }
    if !fields.is_empty() {
        let snapshot: Map<String, Json> = raw
            .get("generations")
            .and_then(|g| serde_json::from_slice(g).ok())
            .unwrap_or_default();
        if stale(&snapshot, &generations) {
            return Ok(Found {
                entry: None,
                generations,
            });
        }
    }
    // An entry this can't serve as Python wrote it is a miss, not Redis failing: the call runs and stores a good one
    // over it, and other calls still use Redis (graduation review, 2026-12-04)
    Ok(Found {
        entry: entry(&raw),
        generations,
    })
}

/// app.CACHED_HEADERS: the only headers an entry is stored with, and the only ones a hit replays - so an entry planted
/// in Redis can't add a cookie, a weaker policy or a framing header to a response. A keyset page's Link isn't one: a
/// hit writes its own, from its own URL and the stored X-Next-Cursor.
pub const REPLAYED: [&str; 6] = [
    "x-page",
    "x-page-size",
    "x-row-count",
    "x-has-more",
    "x-next-cursor",
    "content-disposition",
];

/// An entry as RedisResponseCache.set() writes one for a JSON page, or None: a field missing or not UTF-8, headers
/// that aren't a JSON list of pairs, an ETag that isn't a SHA-256 in hex, a type other than JSON (the data plane
/// serves only `format=json`).
fn entry(raw: &HashMap<String, Vec<u8>>) -> Option<Entry> {
    let text = |name: &str| String::from_utf8(raw.get(name)?.clone()).ok();
    let headers: Vec<(String, String)> = serde_json::from_str(&text("headers")?).ok()?;
    let etag = text("etag")?;
    let content_type = text("content_type")?;
    if etag.len() != 64
        || !etag.bytes().all(|b| b.is_ascii_hexdigit())
        || content_type != "application/json"
    {
        return None;
    }
    Some(Entry {
        body: raw.get("body")?.clone(),
        content_type,
        headers: headers
            .into_iter()
            .filter(|(name, _)| REPLAYED.contains(&name.to_ascii_lowercase().as_str()))
            .collect(),
        etag,
    })
}

/// cache.stale(): an entry stored at `snapshot` is out of date once any counter it depends on has moved.
pub fn stale(snapshot: &Map<String, Json>, current: &Map<String, Json>) -> bool {
    current.iter().any(|(field, count)| {
        count.as_i64().unwrap_or(0) != snapshot.get(field).and_then(Json::as_i64).unwrap_or(0)
    })
}

/// RedisResponseCache.set(): the entry, and its lifetime, in one transaction. Returns the ETag - a hash of the body -
/// whether or not the write took, as Python does.
#[allow(clippy::too_many_arguments)]
pub async fn store(
    connection: &mut ConnectionManager,
    key: &str,
    body: &[u8],
    content_type: &str,
    headers: &[(String, String)],
    ttl: u64,
    meta: &Map<String, Json>,
    generations: &Map<String, Json>,
) -> Result<(), String> {
    let full = format!("{PREFIX}{key}");
    let etag = etag(body);
    let headers = Json::Array(
        headers
            .iter()
            .map(|(name, value)| {
                Json::Array(vec![Json::from(name.as_str()), Json::from(value.as_str())])
            })
            .collect(),
    );
    redis::pipe()
        .atomic()
        .cmd("HSET")
        .arg(&full)
        .arg("body")
        .arg(body)
        .arg("content_type")
        .arg(content_type)
        .arg("etag")
        .arg(&etag)
        .arg("headers")
        .arg(crate::pyfmt::dumps(&headers))
        .arg("meta")
        .arg(crate::pyfmt::dumps(&Json::Object(meta.clone())))
        .arg("generations")
        .arg(crate::pyfmt::dumps(&Json::Object(generations.clone())))
        .ignore()
        .cmd("EXPIRE")
        .arg(&full)
        .arg(ttl)
        .ignore()
        .query_async::<()>(connection)
        .await
        .map_err(|e| e.to_string())
}

/// The ETag of a body: its SHA-256, in hex (cache.ResponseCache.set()).
pub fn etag(body: &[u8]) -> String {
    hex::encode(Sha256::digest(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn plan(key: Json) -> CachePlan {
        CachePlan {
            ttl: 60,
            key: key.as_object().unwrap().clone(),
            meta: Map::new(),
            fields: Vec::new(),
        }
    }

    #[test]
    fn a_key_as_python_makes_it() {
        // cache.ResponseCache.key(name='q', version=2, connection='shop', values={...}, format='json', page=1,
        // page_size=10, mask=None, workspace='default', cursor=None), in Python 3.12
        let plan = plan(
            json!({"connection": "shop", "format": "json", "mask": null, "name": "q", "version": 2,
                               "workspace": "default"}),
        );
        let mut values = HashMap::new();
        values.insert("id".to_string(), Supplied::Value(Param::Int(5)));
        values.insert("ratio".to_string(), Supplied::Value(Param::Float(1e16)));
        values.insert(
            "who".to_string(),
            Supplied::Value(Param::Text("Zoë \"z\"".into())),
        );
        values.insert("none".to_string(), Supplied::Value(Param::Null));
        values.insert(
            "ids".to_string(),
            Supplied::Value(Param::List(vec![Param::Int(1), Param::Int(2)])),
        );
        values.insert("Upper".to_string(), Supplied::Value(Param::Bool(true)));
        assert_eq!(
            dump_values(&values).unwrap(),
            r#"{"Upper": true, "id": 5, "ids": [1, 2], "none": null, "ratio": 1e+16, "who": "Zo\u00eb \"z\""}"#
        );
        assert_eq!(
            key(&plan, &values, 1, 10, None).unwrap(),
            "6a7a6c211f8a4cd36f80c6673e2add224d2f673a00de36210dd459f9c8179b2c"
        );
    }

    #[test]
    fn an_entry_is_served_only_as_python_writes_one_and_replays_only_its_own_headers() {
        let good = |field: &str, value: &str| {
            let mut raw: HashMap<String, Vec<u8>> = [
                ("body", "[{\"id\": 1}]"),
                ("content_type", "application/json"),
                ("etag", &"ab".repeat(32)),
                (
                    "headers",
                    r#"[["X-Page", "1"], ["Set-Cookie", "s=1"], ["link", "<x>"], ["Content-Security-Policy", "none"]]"#,
                ),
            ]
            .into_iter()
            .map(|(name, value)| (name.to_string(), value.as_bytes().to_vec()))
            .collect();
            if value.is_empty() {
                raw.remove(field);
            } else {
                raw.insert(field.to_string(), value.as_bytes().to_vec());
            }
            entry(&raw)
        };
        let served = good("body", "[{\"id\": 1}]").unwrap();
        // a stored Link isn't replayed either: a hit writes its own
        assert_eq!(served.headers, [("X-Page".to_string(), "1".to_string())]);
        // a planted ETag no header can carry, another type, headers that aren't pairs, a field missing: a miss
        for (field, value) in [
            ("etag", "\"\r\nX: 1"),
            ("etag", "abc"),
            ("content_type", "text/html"),
            ("headers", "{}"),
            ("headers", ""),
            ("body", ""),
        ] {
            assert!(good(field, value).is_none(), "{field}={value:?}");
        }
    }

    #[test]
    fn a_key_held_to_tables_as_python_makes_it() {
        // ... the same, but mask=None, tables=['orders', 'zoë'] and values={'id': 5}: callers held to different
        // tables never share an entry (the plan carries the caller's, sorted)
        let plan = plan(
            json!({"connection": "shop", "format": "json", "mask": null, "name": "q",
                               "tables": ["orders", "zoë"], "version": 2, "workspace": "default"}),
        );
        let mut values = HashMap::new();
        values.insert("id".to_string(), Supplied::Value(Param::Int(5)));
        assert_eq!(
            key(&plan, &values, 1, 10, None).unwrap(),
            "ffb12998ca8a14e301649abb7c799ba8d7503864aa68335c1f38eb3ccd94d574"
        );
    }

    #[test]
    fn a_value_python_writes_otherwise_is_python_s() {
        let plan = plan(json!({"name": "q"}));
        let mut values = HashMap::new();
        values.insert("big".to_string(), Supplied::Unsupported);
        assert_eq!(key(&plan, &values, 1, 10, None), None);
        values.insert(
            "big".to_string(),
            Supplied::Value(Param::Float(f64::INFINITY)),
        );
        assert_eq!(key(&plan, &values, 1, 10, None), None);
    }

    #[test]
    fn stale_as_python_reads_it() {
        let map = |v: Json| v.as_object().unwrap().clone();
        assert!(!stale(&map(json!({"a": 1})), &map(json!({"a": 1}))));
        assert!(stale(&map(json!({"a": 1})), &map(json!({"a": 2}))));
        assert!(stale(&map(json!({})), &map(json!({"a": 1}))));
        assert!(!stale(&map(json!({})), &map(json!({"a": 0}))));
        assert!(!stale(&map(json!({"b": 3})), &map(json!({}))));
    }
}
