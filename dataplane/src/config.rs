//! The data plane's settings, from the environment - the same one the Python server reads.

use std::collections::HashMap;
use std::net::SocketAddr;

use hyper::Uri;
use hyper::header::HeaderValue;

/// The shortest QUERYAPIGATE_DATAPLANE_SECRET accepted: it is all that lets a request speak for a client's address.
const MIN_SECRET: usize = 16;

pub struct Config {
    /// QUERYAPIGATE_DATAPLANE_LISTEN: where clients connect (loopback by default, like the Python server's own).
    pub listen: SocketAddr,
    /// QUERYAPIGATE_DATAPLANE_UPSTREAM: the Python server, `http://host:port`.
    pub upstream: Uri,
    /// QUERYAPIGATE_DATAPLANE_SECRET, as the header value sent with every forwarded request.
    pub secret: HeaderValue,
    /// QUERYAPIGATE_DATAPLANE_THREADS: Tokio worker threads (the machine's cores by default).
    pub threads: usize,
}

/// The settings that are secrets (config.SECRET_SETTINGS): each can be given as a file, `NAME_FILE`, as to the Python
/// server - those the data plane reads.
const SECRET_SETTINGS: [&str; 8] = [
    "QUERYAPIGATE_API_KEY",
    "QUERYAPIGATE_ENCRYPTION_KEY",
    "QUERYAPIGATE_SECRET_KEY",
    "QUERYAPIGATE_DATABASE_URL",
    "QUERYAPIGATE_REDIS_URL",
    "QUERYAPIGATE_MASK_KEY",
    "QUERYAPIGATE_RUN_STORE_URL",
    "QUERYAPIGATE_DATAPLANE_SECRET",
];

/// The server's settings: the environment, and what each `NAME_FILE` holds. Not reading the files left this process
/// with other settings than Python's - without QUERYAPIGATE_MASK_KEY_FILE's key, a hash mask gave another hash.
#[derive(Clone, Default)]
pub struct Env {
    files: HashMap<&'static str, String>,
}

impl Env {
    /// Reads each `NAME_FILE` that is set, once. Both set, or a file it can't read, is refused - as Python refuses it.
    pub fn load(env: impl Fn(&str) -> Option<String>) -> Result<Env, String> {
        let mut files = HashMap::new();
        for name in SECRET_SETTINGS {
            let Some(path) = env(&format!("{name}_FILE"))
                .map(|path| path.trim().to_string())
                .filter(|path| !path.is_empty())
            else {
                continue;
            };
            if env(name).is_some_and(|value| !value.trim().is_empty()) {
                return Err(format!("{name} and {name}_FILE are both set - set one"));
            }
            let text = std::fs::read_to_string(&path)
                .map_err(|error| format!("{name}_FILE: {path} could not be read: {error}"))?;
            let value = text
                .strip_suffix("\r\n")
                .or_else(|| text.strip_suffix('\n'))
                .unwrap_or(&text);
            if value.trim().is_empty() {
                return Err(format!("{name}_FILE: {path} is empty"));
            }
            files.insert(name, value.to_string());
        }
        Ok(Env { files })
    }

    /// A setting's value - None when it isn't set, or is blank.
    pub fn get(&self, name: &str) -> Option<String> {
        self.files
            .get(name)
            .cloned()
            .or_else(|| std::env::var(name).ok())
            .filter(|value| !value.trim().is_empty())
    }
}

impl Config {
    pub fn from(get: impl Fn(&str) -> Option<String>) -> Result<Config, String> {
        let listen =
            get("QUERYAPIGATE_DATAPLANE_LISTEN").unwrap_or_else(|| "127.0.0.1:5000".into());
        let listen: SocketAddr = listen.trim().parse().map_err(|_| {
            format!("QUERYAPIGATE_DATAPLANE_LISTEN must be an address and port, not '{listen}'")
        })?;
        let upstream = get("QUERYAPIGATE_DATAPLANE_UPSTREAM")
            .unwrap_or_else(|| "http://127.0.0.1:5001".into());
        let upstream: Uri = upstream
            .trim()
            .parse()
            .ok()
            .filter(|uri: &Uri| uri.scheme_str() == Some("http") && uri.authority().is_some())
            .filter(|uri: &Uri| uri.path() == "/" && uri.query().is_none())
            .ok_or_else(|| {
                format!(
                    "QUERYAPIGATE_DATAPLANE_UPSTREAM must be http://host:port, not '{upstream}'"
                )
            })?;
        let secret = get("QUERYAPIGATE_DATAPLANE_SECRET")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if secret.len() < MIN_SECRET {
            return Err(format!(
                "QUERYAPIGATE_DATAPLANE_SECRET must be set to at least {MIN_SECRET} characters, \
                 and to the same value as the Python server's"
            ));
        }
        let secret = HeaderValue::from_str(&secret)
            .map_err(|_| "QUERYAPIGATE_DATAPLANE_SECRET must be printable ASCII".to_string())?;
        let threads = match get("QUERYAPIGATE_DATAPLANE_THREADS") {
            None => std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(1),
            Some(value) => value
                .trim()
                .parse::<usize>()
                .ok()
                .filter(|n| (1..=256).contains(n))
                .ok_or_else(|| {
                    format!("QUERYAPIGATE_DATAPLANE_THREADS must be 1 to 256, not '{value}'")
                })?,
        };
        Ok(Config {
            listen,
            upstream,
            secret,
            threads,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn config(pairs: &[(&str, &str)]) -> Result<Config, String> {
        let env: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Config::from(|name| env.get(name).cloned())
    }

    const SECRET: (&str, &str) = ("QUERYAPIGATE_DATAPLANE_SECRET", "0123456789abcdef");

    #[test]
    fn defaults_to_loopback_in_front_of_a_local_upstream() {
        let config = config(&[SECRET]).unwrap();
        assert_eq!(config.listen.to_string(), "127.0.0.1:5000");
        assert_eq!(config.upstream.to_string(), "http://127.0.0.1:5001/");
    }

    #[test]
    fn refuses_to_start_without_a_long_enough_secret() {
        assert!(config(&[]).is_err());
        assert!(config(&[("QUERYAPIGATE_DATAPLANE_SECRET", "short")]).is_err());
    }

    #[test]
    fn refuses_an_upstream_that_is_not_plain_http_to_a_host() {
        for upstream in [
            "https://127.0.0.1:5001",
            "127.0.0.1:5001",
            "http://127.0.0.1:5001/api",
            "nonsense",
        ] {
            assert!(
                config(&[SECRET, ("QUERYAPIGATE_DATAPLANE_UPSTREAM", upstream)]).is_err(),
                "{upstream}"
            );
        }
    }

    #[test]
    fn refuses_threads_out_of_range() {
        for threads in ["0", "257", "many"] {
            assert!(
                config(&[SECRET, ("QUERYAPIGATE_DATAPLANE_THREADS", threads)]).is_err(),
                "{threads}"
            );
        }
        assert_eq!(
            config(&[SECRET, ("QUERYAPIGATE_DATAPLANE_THREADS", "4")])
                .unwrap()
                .threads,
            4
        );
    }

    #[test]
    fn a_secret_is_read_from_its_file_as_python_reads_it() {
        let path = std::env::temp_dir().join(format!("qag-secret-{}", std::process::id()));
        let file = path.to_str().unwrap().to_string();
        let given = |name: &str| (name == "QUERYAPIGATE_MASK_KEY_FILE").then(|| file.clone());
        for (text, value) in [("key \n", "key "), ("key\r\n", "key"), ("a\nb", "a\nb")] {
            std::fs::write(&path, text).unwrap();
            let env = Env::load(given).unwrap();
            assert_eq!(env.get("QUERYAPIGATE_MASK_KEY").as_deref(), Some(value));
        }
        std::fs::write(&path, " \n").unwrap();
        assert!(Env::load(given).is_err());
        std::fs::write(&path, "key").unwrap();
        let both = |name: &str| match name {
            "QUERYAPIGATE_MASK_KEY" => Some("another".to_string()),
            _ => given(name),
        };
        assert!(Env::load(both).is_err());
        std::fs::remove_file(&path).unwrap();
        assert!(Env::load(given).is_err());
    }
}
