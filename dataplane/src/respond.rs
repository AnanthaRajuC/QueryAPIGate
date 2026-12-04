//! The response around a body, as Python sends it for a `/q/` call: render()'s paging headers, after_request's request
//! ID and security headers (secheaders.py), and the 504 a time limit ends in. CORS is never needed here: a request
//! with an Origin is forwarded. HSTS is added to a call that arrived over HTTPS, which only a trusted proxy can say
//! (proxy.rs).

use std::io::Write;

use bytes::Bytes;
use flate2::Compression;
use flate2::write::GzEncoder;
use http_body_util::{BodyExt, Full};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::{Response, StatusCode};

use crate::forward::Body;
use crate::pyfmt;
use crate::render::json_string;

/// secheaders.API_CSP
const API_CSP: &str = "default-src 'none'; frame-ancestors 'none'";

/// app.new_request_id(): the caller's X-Request-Id when it has the accepted shape (`[A-Za-z0-9._:-]{1,64}`), else
/// twelve random hex digits, as `uuid4().hex[:12]` gives.
pub fn request_id(supplied: Option<&str>) -> String {
    if let Some(id) = supplied
        && (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    {
        return id.to_string();
    }
    let mut random = [0u8; 6];
    getrandom::fill(&mut random).expect("the system's random source");
    hex::encode(random)
}

fn with_headers(status: StatusCode, body: String, request_id: &str) -> Response<Body> {
    let mut response = Response::new(
        Full::new(Bytes::from(body))
            .map_err(|never| match never {})
            .boxed(),
    );
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(
        HeaderName::from_static("x-request-id"),
        HeaderValue::from_str(request_id).expect("checked"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(API_CSP),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    // compression.py's: a JSON body may be compressed for one client and not another
    headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    response
}

/// compression.MIN_BYTES: a smaller body is sent as it is
const MIN_COMPRESSED: usize = 1024;

/// compression.accepts_gzip(): `gzip`, `x-gzip` or `*` with a q-value above 0, and gzip not refused by name.
pub fn accepts_gzip(headers: &HeaderMap) -> bool {
    let mut named: Option<f64> = None;
    let mut star: Option<f64> = None;
    for line in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(text) = line.to_str() else { continue };
        for item in text.split(',') {
            let mut pieces = item.trim().split(';');
            let coding = pieces
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            let mut q = 1.0;
            for param in pieces {
                let (name, value) = param.trim().split_once('=').unwrap_or((param.trim(), ""));
                if name.trim().eq_ignore_ascii_case("q") {
                    q = value.trim().parse::<f64>().unwrap_or(0.0);
                }
            }
            if coding == "gzip" || coding == "x-gzip" {
                named = Some(named.map_or(q, |n: f64| n.max(q)));
            } else if coding == "*" {
                star = Some(q);
            }
        }
    }
    match named {
        Some(q) => q > 0.0,
        None => star.is_some_and(|q| q > 0.0),
    }
}

/// `body` gzipped at compression.LEVEL, when it is worth it: None for a body under MIN_COMPRESSED.
fn gzipped(body: &str) -> Option<Vec<u8>> {
    gzip_bytes(body.as_bytes())
}

fn gzip_bytes(body: &[u8]) -> Option<Vec<u8>> {
    if body.len() < MIN_COMPRESSED {
        return None;
    }
    let mut encoder = GzEncoder::new(
        Vec::with_capacity(body.len() / 4),
        Compression::new(COMPRESSION_LEVEL),
    );
    encoder.write_all(body).ok()?;
    encoder.finish().ok()
}

/// compression.LEVEL
const COMPRESSION_LEVEL: u32 = 5;

/// A page: the body, and render()'s X-Page, X-Page-Size, X-Row-Count and X-Has-More - gzipped when `gzip` (the
/// client accepts it and compression is on) and the body is large enough.
pub fn page(
    body: String,
    page: i64,
    page_size: i64,
    rows: usize,
    has_more: bool,
    request_id: &str,
    gzip: bool,
) -> Response<Body> {
    let packed = if gzip { gzipped(&body) } else { None };
    let compressed = packed.is_some();
    let mut response = match packed {
        Some(bytes) => {
            let mut response = with_headers(StatusCode::OK, String::new(), request_id);
            *response.body_mut() = Full::new(Bytes::from(bytes))
                .map_err(|never| match never {})
                .boxed();
            response
        }
        None => with_headers(StatusCode::OK, body, request_id),
    };
    let headers = response.headers_mut();
    if compressed {
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
    let number = |n: String| HeaderValue::from_str(&n).expect("digits");
    headers.insert(HeaderName::from_static("x-page"), number(page.to_string()));
    headers.insert(
        HeaderName::from_static("x-page-size"),
        number(page_size.to_string()),
    );
    headers.insert(
        HeaderName::from_static("x-row-count"),
        number(rows.to_string()),
    );
    headers.insert(
        HeaderName::from_static("x-has-more"),
        HeaderValue::from_static(if has_more { "true" } else { "false" }),
    );
    response
}

/// A keyset page's next one (app._run_saved()): `X-Next-Cursor`, and `Link: <path?query>; rel="next"`.
pub fn next_page(
    mut response: Response<Body>,
    cursor: &str,
    path: &str,
    query: &str,
) -> Response<Body> {
    let headers = response.headers_mut();
    if let (Ok(cursor), Ok(link)) = (
        HeaderValue::from_str(cursor),
        HeaderValue::from_str(&format!("<{path}?{query}>; rel=\"next\"")),
    ) {
        headers.insert(HeaderName::from_static("x-next-cursor"), cursor);
        headers.append(header::LINK, link);
    }
    response
}

/// app._client_cache_control(): only the caller's own client may keep a cached query's answer.
fn private_for(ttl: u64) -> HeaderValue {
    HeaderValue::from_str(&format!("private, max-age={ttl}")).expect("digits")
}

/// The headers app.cache_store() and app.cache_lookup() add to a cached query's answer: its ETag (a hash of the body),
/// how long the caller may keep it, and whether it came from the cache.
fn cache_headers(headers: &mut HeaderMap, etag: &str, ttl: u64, hit: bool) {
    headers.insert(
        header::ETAG,
        HeaderValue::from_str(&format!("\"{etag}\"")).expect("hex"),
    );
    headers.insert(header::CACHE_CONTROL, private_for(ttl));
    headers.insert(
        HeaderName::from_static("x-cache"),
        HeaderValue::from_static(if hit { "HIT" } else { "MISS" }),
    );
}

/// A page just run for a cached query, as app.cache_store() sends it: `X-Cache: MISS`.
pub fn cache_miss(mut response: Response<Body>, etag: &str, ttl: u64) -> Response<Body> {
    cache_headers(response.headers_mut(), etag, ttl, false);
    response
}

/// An answer from the cache, as app.cache_lookup() makes one: the entry's body and type, its own headers replayed, and
/// `X-Cache: HIT` - gzipped as page() gzips one. None for an entry whose headers no response can carry.
pub fn cache_hit(
    entry: &crate::cache::Entry,
    ttl: u64,
    request_id: &str,
    gzip: bool,
) -> Option<Response<Body>> {
    let content_type = HeaderValue::from_str(&entry.content_type).ok()?;
    let mut replayed = Vec::with_capacity(entry.headers.len());
    for (name, value) in &entry.headers {
        replayed.push((
            HeaderName::from_bytes(name.as_bytes()).ok()?,
            HeaderValue::from_str(value).ok()?,
        ));
    }
    let packed = if gzip { gzip_bytes(&entry.body) } else { None };
    let compressed = packed.is_some();
    let mut response = with_headers(StatusCode::OK, String::new(), request_id);
    *response.body_mut() = Full::new(Bytes::from(packed.unwrap_or_else(|| entry.body.clone())))
        .map_err(|never| match never {})
        .boxed();
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, content_type);
    if compressed {
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
    for (name, value) in replayed {
        headers.insert(name, value); // response.headers[name] = value: one of each
    }
    cache_headers(headers, &entry.etag, ttl, true);
    Some(response)
}

/// The 304 app.cache_lookup() answers a client that has the entry already (If-None-Match): no body, and what a
/// bodiless text/html response gets on its way out - no Content-Type (Werkzeug drops it from a 304), and none of the
/// security headers secheaders.apply() gives only other types.
pub fn not_modified(etag: &str, ttl: u64, request_id: &str) -> Response<Body> {
    let mut response = Response::new(
        Full::new(Bytes::new())
            .map_err(|never| match never {})
            .boxed(),
    );
    *response.status_mut() = StatusCode::NOT_MODIFIED;
    let headers = response.headers_mut();
    cache_headers(headers, etag, ttl, true);
    headers.insert(
        HeaderName::from_static("x-request-id"),
        HeaderValue::from_str(request_id).expect("checked"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

/// compression.etag_matches() of the request's If-None-Match (its lines joined, as the WSGI server joins them): `*`,
/// or one of a list, its weak `W/` form included. None for a value that isn't visible ASCII - Python's to read.
pub fn etag_matches(headers: &HeaderMap, etag: &str) -> Option<bool> {
    let mut lines = Vec::new();
    for value in headers.get_all(header::IF_NONE_MATCH) {
        lines.push(value.to_str().ok()?);
    }
    let text = lines.join(",");
    if text.is_empty() {
        return Some(false);
    }
    if text.trim() == "*" {
        return Some(true);
    }
    Some(
        text.split(',')
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .any(|candidate| candidate.strip_prefix("W/").unwrap_or(candidate) == etag),
    )
}

/// secheaders.apply()'s Strict-Transport-Security, given QUERYAPIGATE_HSTS_MAX_AGE for a call that arrived over HTTPS.
pub fn hsts(mut response: Response<Body>, max_age: Option<u64>) -> Response<Body> {
    if let Some(seconds) = max_age {
        response.headers_mut().insert(
            header::STRICT_TRANSPORT_SECURITY,
            HeaderValue::from_str(&format!("max-age={seconds}")).expect("digits"),
        );
    }
    response
}

/// The rate-limit buckets a call was counted in, `(limit, remaining)` each: what after_request's X-RateLimit-*
/// headers say (ADR 0032).
#[derive(Default, Clone, Copy)]
pub struct RateLimits {
    /// QUERYAPIGATE_RATE_LIMIT's, by client address
    pub client: Option<(u64, i64)>,
    /// The key's own
    pub key: Option<(u64, i64)>,
}

/// after_request's X-RateLimit-Limit and -Remaining (the server's limit) and X-RateLimit-Key-Limit and -Remaining (the
/// key's), for the buckets the call was counted in.
pub fn rate_limits(mut response: Response<Body>, counted: RateLimits) -> Response<Body> {
    let headers = response.headers_mut();
    let number = |n: String| HeaderValue::from_str(&n).expect("digits");
    if let Some((limit, remaining)) = counted.client {
        headers.insert("x-ratelimit-limit", number(limit.to_string()));
        headers.insert("x-ratelimit-remaining", number(remaining.to_string()));
    }
    if let Some((limit, remaining)) = counted.key {
        headers.insert("x-ratelimit-key-limit", number(limit.to_string()));
        headers.insert("x-ratelimit-key-remaining", number(remaining.to_string()));
    }
    response
}

/// app._too_many(): a 429 with Retry-After, the body error_body() gives it - its keys in that order - and the limit
/// headers of the buckets counted.
pub fn too_many(
    message: &str,
    retry_after: i64,
    request_id: &str,
    counted: RateLimits,
) -> Response<Body> {
    let mut body = String::from("{\"error\":");
    json_string(message, &mut body);
    body.push_str(",\"code\":\"rate_limited\",\"retry_after\":");
    body.push_str(&retry_after.to_string());
    body.push_str(",\"request_id\":");
    json_string(request_id, &mut body);
    body.push_str("}\n");
    let mut response = with_headers(StatusCode::TOO_MANY_REQUESTS, body, request_id);
    response.headers_mut().insert(
        header::RETRY_AFTER,
        HeaderValue::from_str(&retry_after.to_string()).expect("digits"),
    );
    rate_limits(response, counted)
}

/// limits.acquire()'s refusals by a saved query's own limits, as handle_api_error() answers them: `query_rate_limited`
/// (its rate_limit) or `query_busy` (its max_concurrent, which the body names), with Retry-After.
pub fn query_refused(
    message: &str,
    code: &str,
    retry_after: i64,
    max_concurrent: Option<u64>,
    request_id: &str,
) -> Response<Body> {
    let mut body = String::from("{\"error\":");
    json_string(message, &mut body);
    body.push_str(",\"code\":");
    json_string(code, &mut body);
    body.push_str(",\"retry_after\":");
    body.push_str(&retry_after.to_string());
    if let Some(maximum) = max_concurrent {
        body.push_str(",\"max_concurrent\":");
        body.push_str(&maximum.to_string());
    }
    body.push_str(",\"request_id\":");
    json_string(request_id, &mut body);
    body.push_str("}\n");
    let mut response = with_headers(StatusCode::TOO_MANY_REQUESTS, body, request_id);
    response.headers_mut().insert(
        header::RETRY_AFTER,
        HeaderValue::from_str(&retry_after.to_string()).expect("digits"),
    );
    response
}

/// runners._timed_out(), as handle_api_error() answers it: error_body()'s keys in its order.
pub fn timed_out(timeout: pyfmt::Seconds, request_id: &str) -> (Response<Body>, String) {
    let message = format!(
        "The query exceeded the time limit of {} seconds and was cancelled",
        pyfmt::general(timeout.value)
    );
    let mut body = String::from("{\"error\":");
    json_string(&message, &mut body);
    body.push_str(",\"code\":\"query_timeout\",\"timeout\":");
    body.push_str(&timeout.repr());
    body.push_str(",\"request_id\":");
    json_string(request_id, &mut body);
    body.push_str("}\n");
    (
        with_headers(StatusCode::GATEWAY_TIMEOUT, body, request_id),
        message,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn accepting(values: &[&str]) -> bool {
        let mut headers = HeaderMap::new();
        for value in values {
            headers.append(
                header::ACCEPT_ENCODING,
                HeaderValue::from_str(value).unwrap(),
            );
        }
        accepts_gzip(&headers)
    }

    #[test]
    fn reads_accept_encoding_as_python_does() {
        for yes in [
            &["gzip"][..],
            &["deflate, gzip;q=0.5"],
            &["br", "GZIP"],
            &["*"],
            &["x-gzip"],
            &["gzip;q=0, gzip;q=0.1"],
        ] {
            assert!(accepting(yes), "{yes:?}");
        }
        for no in [
            &[][..],
            &["identity"],
            &["br, deflate"],
            &["gzip;q=0"],
            &["gzip;q=0, *"],
            &["*;q=0"],
            &["gzip;q=nonsense"],
        ] {
            assert!(!accepting(no), "{no:?}");
        }
    }

    #[test]
    fn gzips_a_page_only_when_asked_and_large_enough() {
        let body = format!("[{}]", vec![r#"{"id": 1, "name": "a"}"#; 200].join(", "));
        let response = page(body.clone(), 1, 200, 200, false, "r", true);
        assert_eq!(response.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(response.headers()[header::VARY], "Accept-Encoding");
        let packed = gzipped(&body).unwrap();
        assert!(packed.len() * 5 < body.len());
        let mut unpacked = String::new();
        flate2::read::GzDecoder::new(&packed[..])
            .read_to_string(&mut unpacked)
            .unwrap();
        assert_eq!(unpacked, body);
        for (body, gzip) in [(body.clone(), false), ("[]".to_string(), true)] {
            let response = page(body, 1, 10, 0, false, "r", gzip);
            assert!(!response.headers().contains_key(header::CONTENT_ENCODING));
            assert_eq!(response.headers()[header::VARY], "Accept-Encoding");
        }
    }

    #[test]
    fn keeps_an_acceptable_request_id_and_replaces_any_other() {
        assert_eq!(request_id(Some("trace-1.2:3")), "trace-1.2:3");
        for bad in [
            None,
            Some(""),
            Some("has space"),
            Some("é"),
            Some(&"x".repeat(65)[..]),
        ] {
            let made = request_id(bad);
            assert_eq!(made.len(), 12);
            assert!(made.bytes().all(|b| b.is_ascii_hexdigit()));
        }
    }

    #[test]
    fn a_timeout_as_python_answers_it() {
        let (response, _) = timed_out(pyfmt::Seconds::float(0.5), "rid");
        assert_eq!(response.status(), 504);
        // jsonify(error_body('The query exceeded ...', 504, {'timeout': 0.5}, 'query_timeout')) in Python
        let python = "{\"error\":\"The query exceeded the time limit of 0.5 seconds and was cancelled\",\
                      \"code\":\"query_timeout\",\"timeout\":0.5,\"request_id\":\"rid\"}\n";
        let body = futures_body(response);
        assert_eq!(body, python);
        let (thirty, _) = timed_out(pyfmt::Seconds::float(30.0), "rid");
        assert!(futures_body(thirty).contains(
            "limit of 30 seconds and was cancelled\",\"code\":\"query_timeout\",\"timeout\":30.0,"
        ));
        // A key's own whole-number query_timeout, an int in Python
        let whole = pyfmt::Seconds::from_json(&serde_json::Number::from(2)).unwrap();
        assert!(futures_body(timed_out(whole, "rid").0).contains(
            "limit of 2 seconds and was cancelled\",\"code\":\"query_timeout\",\"timeout\":2,"
        ));
    }

    fn futures_body(response: Response<Body>) -> String {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let bytes = runtime
            .block_on(response.into_body().collect())
            .unwrap()
            .to_bytes();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    #[test]
    fn a_429_as_python_answers_it() {
        let counted = RateLimits {
            client: Some((100, 7)),
            key: Some((3, 0)),
        };
        let response = too_many("Rate limit exceeded for this API key", 20, "rid", counted);
        assert_eq!(response.status(), 429);
        let headers = response.headers().clone();
        assert_eq!(headers["retry-after"], "20");
        assert_eq!(headers["x-ratelimit-limit"], "100");
        assert_eq!(headers["x-ratelimit-remaining"], "7");
        assert_eq!(headers["x-ratelimit-key-limit"], "3");
        assert_eq!(headers["x-ratelimit-key-remaining"], "0");
        assert_eq!(headers["x-request-id"], "rid");
        // jsonify(error_body('Rate limit exceeded for this API key', 429, {'retry_after': 20})) in Python
        assert_eq!(
            futures_body(response),
            "{\"error\":\"Rate limit exceeded for this API key\",\"code\":\"rate_limited\",\"retry_after\":20,\
             \"request_id\":\"rid\"}\n"
        );
        let client = too_many(
            "Rate limit exceeded",
            1,
            "rid",
            RateLimits {
                client: Some((5, 0)),
                key: None,
            },
        );
        assert!(!client.headers().contains_key("x-ratelimit-key-limit"));
        assert_eq!(client.headers()["x-ratelimit-remaining"], "0");
    }

    #[test]
    fn hsts_only_when_it_is_given() {
        let sent = hsts(
            page("[]\n".into(), 1, 10, 0, false, "rid", false),
            Some(600),
        );
        assert_eq!(sent.headers()["strict-transport-security"], "max-age=600");
        let none = hsts(page("[]\n".into(), 1, 10, 0, false, "rid", false), None);
        assert!(!none.headers().contains_key("strict-transport-security"));
    }

    #[test]
    fn the_security_headers_python_adds() {
        let response = page("[]\n".into(), 2, 10, 0, false, "rid", false);
        let headers = response.headers();
        assert_eq!(headers["x-content-type-options"], "nosniff");
        assert_eq!(headers["content-security-policy"], API_CSP);
        assert_eq!(headers["referrer-policy"], "no-referrer");
        assert_eq!(headers["cache-control"], "no-store");
        assert_eq!(
            (
                &headers["x-page"],
                &headers["x-page-size"],
                &headers["x-has-more"]
            ),
            (
                &"2".parse().unwrap(),
                &"10".parse().unwrap(),
                &"false".parse().unwrap()
            )
        );
    }
}
