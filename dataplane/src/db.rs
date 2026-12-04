//! Running a plan's statement on PostgreSQL or MySQL as Python's runner does (runners.py, ADR 0027) - one message per
//! query on PostgreSQL, read-only per transaction on MySQL - with each parameter's value written into the SQL as a
//! literal, as both of Python's drivers do client-side.
//!
//! Where this differs from the drivers, it is to stay safe without the session state they track: psycopg2 and
//! mysql-connector quote a string for the session's current `standard_conforming_strings`, encoding or `sql_mode`, which
//! a `SELECT set_config(...)` can change for the next call on the same connection. This quotes so that none of those
//! matter - PostgreSQL strings as pure-ASCII `E'...'` with `\u` escapes, MySQL strings as `_utf8mb4 X'...'` - and ends
//! each PostgreSQL message with `RESET ALL`, so the next message is parsed with nothing a query left behind.

use std::collections::HashMap;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Map, Value as Json};
use sqlx::mysql::{MySqlConnectOptions, MySqlPool, MySqlPoolOptions, MySqlSslMode};
use sqlx::postgres::{PgConnectOptions, PgPool, PgPoolOptions, PgSslMode};
use sqlx::{Column, Executor, Row, TypeInfo, ValueRef};

use crate::params::{Param, Supplied};
use crate::pyfmt;
use crate::tls::{MyMode, PgMode, PgTls};

/// config.CONNECT_TIMEOUT
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// runners._MYSQL_TIMEOUT_ERRNOS: MySQL's MAX_EXECUTION_TIME, MariaDB's max_statement_time.
const MYSQL_TIMEOUT_ERRNOS: [&str; 2] = ["3024", "1969"];

#[derive(Debug)]
pub enum Failure {
    /// Something this doesn't do as Python would: forward the call, and the calls after it.
    Decline,
    /// A connection this can't use as Python does, and why (logged once): forward its calls for a while, as Decline.
    Unusable(String),
    /// This call's own values can't be sent as Python's driver sends them: forward it, and only it.
    Unsent,
    /// The time limit cancelled it: Python's 504.
    Timeout,
    /// The database refused or failed - forwarded, so Python answers it as it would. The text is for the probe.
    Database(#[allow(dead_code)] String),
}

// --------------------------------------------------------------------------------------
// Where to connect
// --------------------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub dialect: Dialect,
    pub host: String,
    pub port: u16,
    /// How it's secured, read as Python's driver reads its settings (tls.rs)
    pub tls: Tls,
    pub user: String,
    pub password: Option<String>,
    pub database: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Tls {
    Postgres(crate::tls::PgTls),
    Mysql(crate::tls::MyTls),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Dialect {
    Postgres,
    Mysql,
}

/// What a connection's `${VAR}` references may read: QUERYAPIGATE_SECRET_ENV_VARS (names, or prefixes ending in `*`),
/// from this process's environment - config.secret_env_vars().
pub fn secret_env_vars(get: impl Fn(&str) -> Option<String>) -> Vec<String> {
    get("QUERYAPIGATE_SECRET_ENV_VARS")
        .unwrap_or_default()
        .split(',')
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .collect()
}

/// secretrefs.CREDENTIAL_PREFIXES: never a connection's to read, whatever the allow-list says.
const CREDENTIAL_PREFIXES: [&str; 7] = [
    "AWS_",
    "AZURE_",
    "ARM_",
    "GOOGLE_",
    "GCP_",
    "VAULT_",
    "KUBERNETES_",
];

/// secretrefs.env_refusal(): why `${name}` may not be read, or None.
fn env_refusal(name: &str, allowed: &[String]) -> Option<String> {
    let upper = name.to_ascii_uppercase();
    if upper.starts_with("QUERYAPIGATE_") || upper.starts_with("OTEL_") || upper == "QAG_API_KEY" {
        return Some(format!("${{{name}}} is one of the server's own settings"));
    }
    if CREDENTIAL_PREFIXES
        .iter()
        .any(|prefix| upper.starts_with(prefix))
    {
        return Some(format!(
            "${{{name}}} is a cloud, Vault or Kubernetes credential"
        ));
    }
    if allowed.is_empty() {
        return Some(format!(
            "${{{name}}} can't be read: QUERYAPIGATE_SECRET_ENV_VARS is unset in the data plane's environment"
        ));
    }
    let listed = allowed.iter().any(|a| match a.strip_suffix('*') {
        Some(prefix) => name.starts_with(prefix),
        None => name == a,
    });
    if !listed {
        return Some(format!(
            "${{{name}}} isn't one of the data plane's QUERYAPIGATE_SECRET_ENV_VARS"
        ));
    }
    None
}

/// secretrefs.expand() for the references this reads - `${VAR}`, from this process's environment, under the rules
/// Python applies - and Err(why) for any other: a provider's (`${file:...}`, `${vault:...}`), a name that isn't plain
/// ASCII, a variable it may not read or that isn't set here. Those connections are left to Python, which reads them.
fn expand(
    value: &str,
    allowed: &[String],
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<String, String> {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(at) = rest.find("${") {
        out.push_str(&rest[..at]);
        let after = &rest[at + 2..];
        let Some(end) = after.find('}') else {
            return Err("a `${` the data plane doesn't read".into());
        };
        let name = &after[..end];
        if name.contains(':') {
            return Err(format!(
                "a secret provider reference (${{{name}}}): only ${{VAR}} is read by the data plane"
            ));
        }
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            return Err("a `${` the data plane doesn't read".into());
        }
        if let Some(why) = env_refusal(name, allowed) {
            return Err(why);
        }
        let Some(found) = env(name) else {
            return Err(format!(
                "${{{name}}} is not set in the data plane's environment"
            ));
        };
        out.push_str(&found);
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

/// What decrypts and resolves a stored connection's secrets: QUERYAPIGATE_ENCRYPTION_KEY's keys, and the variables
/// `${VAR}` may read.
pub struct Secrets<'a> {
    pub keys: &'a [String],
    pub env_vars: &'a [String],
    pub env: &'a dyn Fn(&str) -> Option<String>,
}

/// A stored connection's details (`connections.details_json`) as the runner connects with them (runners._connect_args):
/// every value's `${VAR}` references resolved, then the password decrypted (store.get_connection()). Err(why) for any
/// the prototype leaves to Python: a provider's reference, a credential source, TLS settings it can't follow as libpq
/// or mysql-connector does, a password it can't decrypt.
pub fn target(dialect: &str, details: &str, secrets: &Secrets) -> Result<Target, String> {
    let dialect = match dialect {
        "postgres" => Dialect::Postgres,
        "mysql" => Dialect::Mysql,
        other => return Err(format!("the data plane doesn't serve {other} connections")),
    };
    let mut details: Map<String, Json> =
        serde_json::from_str(details).map_err(|_| "its details aren't a JSON object")?;
    if details.contains_key("credentials") {
        return Err("it takes its credentials from a source (credentials), read by Python".into());
    }
    for value in details.values_mut() {
        if let Json::String(text) = value
            && text.contains("${")
        {
            *text = expand(text, secrets.env_vars, secrets.env)?;
        }
    }
    let text = |key: &str| -> Result<Option<String>, String> {
        match details.get(key) {
            None | Some(Json::Null) => Ok(None),
            Some(Json::String(text)) if text.is_empty() => Ok(None),
            Some(Json::String(text)) => Ok(Some(text.clone())),
            Some(_) => Err(format!("its {key} isn't text")),
        }
    };
    let tls = match dialect {
        Dialect::Postgres => {
            let disabled = details.get("sslmode").and_then(Json::as_str) == Some("disable");
            if let Some(name) = crate::tls::LIBPQ_TLS_ENV
                .iter()
                .find(|name| !disabled && (secrets.env)(name).is_some())
            {
                return Err(format!(
                    "{name} is set where the data plane runs; it reads only the connection's own TLS settings"
                ));
            }
            let home = (secrets.env)("HOME").map(PathBuf::from);
            Tls::Postgres(crate::tls::postgres(&details, home.as_deref())?)
        }
        Dialect::Mysql => Tls::Mysql(crate::tls::mysql(&details)?),
    };
    let host = text("host")?.ok_or("it has no host")?;
    // without one libpq and mysql-connector each pick their own default
    let user = text("user")?.ok_or("it has no user")?;
    let default_port = if dialect == Dialect::Postgres {
        5432
    } else {
        3306
    };
    let port = match details.get("port") {
        None | Some(Json::Null) => default_port,
        Some(Json::String(text)) if text.is_empty() => default_port,
        Some(Json::String(text)) => text.parse().map_err(|_| "its port isn't a port number")?,
        Some(Json::Number(n)) => n
            .to_string()
            .parse()
            .map_err(|_| "its port isn't a port number")?,
        Some(_) => return Err("its port isn't a port number".into()),
    };
    let password = match text("password")? {
        Some(stored) => match stored.strip_prefix("enc:") {
            Some(token) => Some(decrypt(token, secrets.keys).ok_or(
                "its password can't be decrypted with the data plane's QUERYAPIGATE_ENCRYPTION_KEY \
                 - set the same keys as the server's",
            )?),
            None => Some(stored),
        },
        None => None,
    };
    Ok(Target {
        dialect,
        host,
        port,
        tls,
        user,
        password,
        database: text("database")?,
    })
}

/// store._decrypt_password(): Fernet, with whichever of QUERYAPIGATE_ENCRYPTION_KEY's keys opens it.
fn decrypt(token: &str, keys: &[String]) -> Option<String> {
    keys.iter().find_map(|key| {
        let fernet = fernet::Fernet::new(key)?;
        String::from_utf8(fernet.decrypt(token).ok()?).ok()
    })
}

// --------------------------------------------------------------------------------------
// The statement, per call
// --------------------------------------------------------------------------------------

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum Segment {
    Text(String),
    Param { param: String },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum Operand {
    Value { value: i64 },
    Param { param: String },
}

/// A plan's statement (dataplane.statement() in Python).
#[derive(Clone, Debug, Deserialize)]
pub struct Statement {
    pub segments: Vec<Segment>,
    pub paginated: bool,
    pub limit: Option<Operand>,
    pub offset: Option<Operand>,
    pub hint_at: Option<usize>,
}

/// A value as SQL text for `dialect` - or None for one Python couldn't bind either (sqltools._check_value()), or a
/// string PostgreSQL can't hold (a NUL), which then forwards.
pub fn literal(value: &Param, dialect: Dialect) -> Option<String> {
    Some(match value {
        Param::Null => "NULL".into(),
        Param::Bool(b) => match (dialect, b) {
            (Dialect::Postgres, true) => "true".into(),
            (Dialect::Postgres, false) => "false".into(),
            (Dialect::Mysql, true) => "True".into(),
            (Dialect::Mysql, false) => "False".into(),
        },
        // A space before a negative number, as psycopg2 writes it, so `x-:n` can never become `x--5`, a comment
        Param::Int(n) if *n < 0 => format!(" {n}"),
        Param::Int(n) => n.to_string(),
        Param::Float(f) if !f.is_finite() => return None,
        Param::Float(f) if f.is_sign_negative() => format!(" {}", pyfmt::repr(*f)),
        Param::Float(f) => pyfmt::repr(*f),
        Param::Text(text) => match dialect {
            Dialect::Postgres => postgres_string(text)?,
            Dialect::Mysql => mysql_string(text),
        },
        // Each item as its own value, as sqltools.bind_parameters() binds a list: `IN (1, 2, 3)`. Never empty there
        Param::List(items) if items.is_empty() => return None,
        Param::List(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                match item {
                    Param::List(_) => return None,
                    item => out.push(literal(item, dialect)?),
                }
            }
            out.join(", ")
        }
    })
}

/// `E'...'` in ASCII alone: quotes and backslashes doubled, every other character outside printable ASCII a `\u`
/// escape - read the same whatever the session's standard_conforming_strings and client_encoding.
fn postgres_string(text: &str) -> Option<String> {
    let mut out = String::with_capacity(text.len() + 4);
    out.push_str("E'");
    for c in text.chars() {
        match c {
            '\0' => return None, // a PostgreSQL text value can't hold one: psycopg2 refuses it too
            '\'' => out.push_str("''"),
            '\\' => out.push_str("\\\\"),
            ' '..='~' => out.push(c),
            c if (c as u32) <= 0xFFFF => out.push_str(&format!("\\u{:04X}", c as u32)),
            c => out.push_str(&format!("\\U{:08X}", c as u32)),
        }
    }
    out.push('\'');
    Some(out)
}

/// `_utf8mb4 X'...'`: the text's bytes in hex - read the same whatever the session's sql_mode and character set - as a
/// utf8mb4 string, with its default collation (checked equal to the connection's when the pool starts).
fn mysql_string(text: &str) -> String {
    format!("_utf8mb4 X'{}'", hex::encode_upper(text.as_bytes()))
}

/// sqltools._window_value(): a window operand as a non-negative integer - a literal, or a bound value that is an
/// integer or a string of ASCII digits. Anything else Python refuses, or reads as this doesn't (`'٣'`): forward.
fn window_value(operand: &Operand, values: &HashMap<String, Supplied>) -> Option<i64> {
    match operand {
        Operand::Value { value } => Some(*value),
        Operand::Param { param } => match values.get(param)? {
            Supplied::Value(Param::Int(n)) if *n >= 0 => Some(*n),
            Supplied::Value(Param::Text(t))
                if !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()) =>
            {
                t.parse().ok()
            }
            _ => None,
        },
    }
}

/// The text the runner sends for this call (runners._prepare(), the MySQL hint, sqltools.paginate()) - before
/// PostgreSQL's prefix. `hint`: what goes after MySQL's leading SELECT.
pub fn build(
    statement: &Statement,
    values: &HashMap<String, Supplied>,
    dialect: Dialect,
    limit: i64,
    offset: i64,
    hint: Option<&str>,
) -> Option<String> {
    let mut sql = String::new();
    for (i, segment) in statement.segments.iter().enumerate() {
        match segment {
            Segment::Param { param } => match values.get(param)? {
                Supplied::Value(value) => sql.push_str(&literal(value, dialect)?),
                // a list no list parameter checked: Python refuses to bind it
                Supplied::List(_) | Supplied::Unsupported => return None,
            },
            Segment::Text(text) if i == 0 && hint.is_some() => {
                let at = statement.hint_at?;
                if !text.is_char_boundary(at) {
                    return None;
                }
                sql.push_str(&text[..at]);
                sql.push(' ');
                sql.push_str(hint.expect("checked"));
                sql.push_str(&text[at..]);
            }
            Segment::Text(text) => sql.push_str(text),
        }
    }
    if statement.paginated {
        let window = limit + 1; // one more row than the page: has_more
        let own_limit = match &statement.limit {
            Some(operand) => Some(window_value(operand, values)?),
            None => None,
        };
        let own_offset = match &statement.offset {
            Some(operand) => window_value(operand, values)?,
            None => 0,
        };
        let window = match own_limit {
            None => window,
            Some(own) => 0.max(window.min(own - offset)),
        };
        sql.push_str(&format!(
            "\nLIMIT {window} OFFSET {}",
            own_offset.checked_add(offset)?
        ));
    }
    Some(sql)
}

/// runners._millis()
fn millis(timeout: f64) -> i64 {
    1.max((timeout * 1000.0) as i64)
}

/// runners._postgres_prefix(), and what this adds: the session's own TimeZone and DateStyle, which sqlx's startup
/// replaces with UTC and `ISO, MDY` (so `RESET ALL` alone would bring those back), set as psycopg2's session has them.
fn postgres_prefix(defaults: &Defaults, timeout: Option<f64>, search_path: Option<&str>) -> String {
    let quote = |text: &str| format!("'{}'", text.replace('\'', "''"));
    let mut prefix = format!(
        "RESET ALL; SET LOCAL TimeZone = {}; SET LOCAL DateStyle = {}; SET LOCAL DateStyle = ISO; \
         SET TRANSACTION READ ONLY; ",
        quote(&defaults.time_zone),
        quote(&defaults.date_style)
    );
    if let Some(timeout) = timeout.filter(|t| *t > 0.0) {
        prefix.push_str(&format!(
            "SET LOCAL statement_timeout = {}; ",
            millis(timeout)
        ));
    }
    if let Some(path) = search_path {
        prefix.push_str(&format!(
            "SET LOCAL search_path = \"{}\"; ",
            path.replace('"', "\"\"")
        ));
    }
    prefix
}

// --------------------------------------------------------------------------------------
// Connections
// --------------------------------------------------------------------------------------

/// What a PostgreSQL session has before sqlx's startup changes it, learnt once per pool over a connection that sends
/// nothing but client_encoding - as libpq, and so psycopg2, does.
#[derive(Clone, Debug)]
pub struct Defaults {
    pub time_zone: String,
    pub date_style: String,
}

pub enum Pool {
    Postgres {
        pool: PgPool,
        defaults: Defaults,
        /// Where its connections are made, when its certificate is verified (tls::Bridge): kept as long as the pool
        _bridge: Option<crate::tls::Bridge>,
    },
    Mysql {
        pool: MySqlPool,
        mariadb: bool,
    },
}

/// How long a connection whose pool couldn't be opened is left to Python before trying again.
const RETRY_OPEN_AFTER: Duration = Duration::from_secs(30);

/// One pool per connection, as its row stands: a changed connection gets a new pool.
#[derive(Default)]
pub struct Pools {
    pools: Mutex<HashMap<String, (Target, Arc<Pool>)>>,
    /// Connections whose pool failed to open, until when: their calls go straight to Python, rather than each
    /// waiting up to CONNECT_TIMEOUT on a database that is down.
    failed: Mutex<HashMap<String, (Target, std::time::Instant)>>,
}

impl Pools {
    pub async fn get(&self, name: &str, target: &Target, size: u32) -> Result<Arc<Pool>, Failure> {
        if let Some((known, pool)) = self.pools.lock().expect("pools").get(name)
            && known == target
        {
            return Ok(pool.clone());
        }
        if let Some((known, until)) = self.failed.lock().expect("failed pools").get(name)
            && known == target
            && std::time::Instant::now() < *until
        {
            return Err(Failure::Database("its pool failed to open just now".into()));
        }
        let pool = match open(target, size).await {
            Ok(pool) => Arc::new(pool),
            Err(failure) => {
                let until = std::time::Instant::now() + RETRY_OPEN_AFTER;
                self.failed
                    .lock()
                    .expect("failed pools")
                    .insert(name.to_string(), (target.clone(), until));
                return Err(failure);
            }
        };
        self.failed.lock().expect("failed pools").remove(name);
        self.pools
            .lock()
            .expect("pools")
            .insert(name.to_string(), (target.clone(), pool.clone()));
        Ok(pool)
    }
}

pub async fn open(target: &Target, size: u32) -> Result<Pool, Failure> {
    let failed = |error: sqlx::Error| Failure::Database(error.to_string());
    match target.dialect {
        Dialect::Postgres => {
            let Tls::Postgres(tls) = &target.tls else {
                unreachable!("a PostgreSQL target has PostgreSQL's TLS")
            };
            let bridge = match tls.bridged() {
                true => Some(
                    crate::tls::Bridge::open(&target.host, target.port, tls, CONNECT_TIMEOUT)
                        .map_err(|why| Failure::Unusable(format!("its TLS: {why}")))?,
                ),
                false => None,
            };
            let defaults = postgres_defaults(target, tls, bridge.as_ref()).await?;
            let mut options = PgConnectOptions::new()
                .port(target.port)
                .username(&target.user)
                .extra_float_digits(None);
            options = match &bridge {
                // The bridge does the TLS
                Some(bridge) => options.socket(&bridge.dir).ssl_mode(PgSslMode::Disable),
                None => {
                    let options = options.host(&target.host).ssl_mode(match tls.mode {
                        PgMode::Disable => PgSslMode::Disable,
                        PgMode::Prefer => PgSslMode::Prefer,
                        PgMode::Require => PgSslMode::Require,
                    });
                    match &tls.client {
                        Some((cert, key)) => options.ssl_client_cert(cert).ssl_client_key(key),
                        None => options,
                    }
                }
            };
            if let Some(password) = &target.password {
                options = options.password(password);
            }
            if let Some(database) = &target.database {
                options = options.database(database);
            }
            let pool = PgPoolOptions::new()
                .max_connections(size)
                .test_before_acquire(false)
                .acquire_timeout(CONNECT_TIMEOUT)
                .connect_with(options)
                .await
                .map_err(failed)?;
            Ok(Pool::Postgres {
                pool,
                defaults,
                _bridge: bridge,
            })
        }
        Dialect::Mysql => {
            let mut options = MySqlConnectOptions::new()
                .host(&target.host)
                .port(target.port)
                .username(&target.user)
                .charset("utf8mb4")
                .pipes_as_concat(false)
                .no_engine_substitution(false)
                .timezone(None);
            let Tls::Mysql(tls) = &target.tls else {
                unreachable!("a MySQL target has MySQL's TLS")
            };
            options = options.ssl_mode(match tls.mode {
                MyMode::Disabled => MySqlSslMode::Disabled,
                MyMode::Preferred => MySqlSslMode::Preferred,
                MyMode::Required => MySqlSslMode::Required,
            });
            if let Some((cert, key)) = &tls.client {
                options = options.ssl_client_cert(cert).ssl_client_key(key);
            }
            if let Some(password) = &target.password {
                options = options.password(password);
            }
            if let Some(database) = &target.database {
                options = options.database(database);
            }
            let pool = MySqlPoolOptions::new()
                .max_connections(size)
                .test_before_acquire(false)
                .acquire_timeout(CONNECT_TIMEOUT)
                .after_connect(|conn, _| {
                    Box::pin(async move {
                        // The session mysql-connector has: sqlx's handshake asks for IGNORE_SPACE, which adds it to
                        // sql_mode (making function names reserved words), and mysql-connector turns autocommit off
                        conn.execute("SET SESSION sql_mode = @@GLOBAL.sql_mode")
                            .await?;
                        conn.execute("SET autocommit = 0").await?;
                        // Read-only per transaction (runners._MySQL.connect(), ADR 0027)
                        conn.execute("SET SESSION TRANSACTION READ ONLY").await?;
                        conn.execute("START TRANSACTION READ ONLY").await?;
                        Ok(())
                    })
                })
                .connect_with(options)
                .await
                .map_err(failed)?;
            let row = sqlx::query(
                "SELECT VERSION(), @@collation_connection, COLLATION(_utf8mb4'a'), @@character_set_connection",
            )
            .fetch_one(&pool)
            .await
            .map_err(failed)?;
            let text = |i: usize| row.try_get::<String, _>(i).unwrap_or_default();
            // `_utf8mb4 X'..'` has utf8mb4's default collation; a plain literal, the connection's - they must agree
            if text(1) != text(2) || text(3) != "utf8mb4" {
                return Err(Failure::Unusable(format!(
                    "its server's connection collation ({}) isn't utf8mb4's default ({}), which the data plane's \
                     literals take",
                    text(1),
                    text(2)
                )));
            }
            Ok(Pool::Mysql {
                pool,
                mariadb: text(0).to_ascii_lowercase().contains("mariadb"),
            })
        }
    }
}

/// The session's TimeZone and DateStyle as the server's defaults set them - read on a connection of its own, as sqlx
/// sets both at startup. Made as the pool's are: through `bridge` when there is one, and otherwise through a bridge
/// of its own when TLS may be used (tokio_postgres has no TLS here), which carries it unverified, as sqlx would.
async fn postgres_defaults(
    target: &Target,
    tls: &PgTls,
    bridge: Option<&crate::tls::Bridge>,
) -> Result<Defaults, Failure> {
    let own = match (bridge, tls.mode) {
        (Some(_), _) | (None, PgMode::Disable) => None,
        (None, _) => Some(
            crate::tls::Bridge::open(&target.host, target.port, tls, CONNECT_TIMEOUT)
                .map_err(|why| Failure::Unusable(format!("its TLS: {why}")))?,
        ),
    };
    let mut config = tokio_postgres::Config::new();
    match bridge.or(own.as_ref()) {
        Some(bridge) => config.host_path(&bridge.dir),
        None => config.host(&target.host),
    };
    config
        .port(target.port)
        .user(&target.user)
        .connect_timeout(CONNECT_TIMEOUT);
    if let Some(password) = &target.password {
        config.password(password);
    }
    if let Some(database) = &target.database {
        config.dbname(database);
    }
    let (client, connection) = config
        .connect(tokio_postgres::NoTls)
        .await
        .map_err(|error| Failure::Database(error.to_string()))?;
    let driver = tokio::spawn(connection);
    let show = |name: &'static str| {
        let client = &client;
        async move {
            let rows = client
                .simple_query(&format!("SHOW {name}"))
                .await
                .map_err(|_| Failure::Decline)?;
            rows.iter()
                .find_map(|message| match message {
                    tokio_postgres::SimpleQueryMessage::Row(row) => row.get(0).map(str::to_string),
                    _ => None,
                })
                .ok_or(Failure::Decline)
        }
    };
    let defaults = Defaults {
        time_zone: show("TimeZone").await?,
        date_style: show("DateStyle").await?,
    };
    drop(client);
    let _ = driver.await;
    Ok(defaults)
}

// --------------------------------------------------------------------------------------
// Running it
// --------------------------------------------------------------------------------------

/// A result as the database sent it: column names and type names, each value's text (both protocols send text).
#[derive(Debug, Default)]
pub struct Output {
    pub columns: Vec<(String, String)>,
    pub rows: Vec<Vec<Option<Vec<u8>>>>,
}

/// Column names and types (as `kind` names them), and each value's bytes as `bytes` reads them from the row's raw
/// value.
fn collect<R: Row>(
    rows: Vec<R>,
    kind: impl Fn(&<R::Database as sqlx::Database>::TypeInfo) -> String,
    bytes: impl Fn(<R::Database as sqlx::Database>::ValueRef<'_>) -> Option<Vec<u8>>,
) -> Output
where
    usize: sqlx::ColumnIndex<R>,
{
    let columns = rows
        .first()
        .map(|row| {
            row.columns()
                .iter()
                .map(|c| (c.name().to_string(), kind(c.type_info())))
                .collect()
        })
        .unwrap_or_default();
    let rows = rows
        .iter()
        .map(|row| {
            (0..row.columns().len())
                .map(|i| {
                    let raw = row.try_get_raw(i).ok()?;
                    if raw.is_null() { None } else { bytes(raw) }
                })
                .collect()
        })
        .collect();
    Output { columns, rows }
}

/// A PostgreSQL value's text, as the simple-query protocol sent it.
fn postgres_bytes(raw: sqlx::postgres::PgValueRef<'_>) -> Option<Vec<u8>> {
    raw.as_bytes().ok().map(<[u8]>::to_vec)
}

/// A PostgreSQL column's type, as sqlx names it.
fn postgres_kind(info: &sqlx::postgres::PgTypeInfo) -> String {
    info.name().to_string()
}

/// A MySQL column's type, as sqlx names it - but a string's as a string unless its collation is `binary` (63): sqlx
/// names one by the BINARY flag, which a `_bin` collation sets too (`JSON_UNQUOTE()`, a `utf8mb4_bin` TEXT), while
/// the Python driver reads only `binary` as bytes - and renders those as base64 (rc1), so the two must agree.
fn mysql_kind(info: &sqlx::mysql::MySqlTypeInfo) -> String {
    let name = info.name();
    let binary_named = matches!(
        name,
        "VARBINARY" | "BINARY" | "BLOB" | "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB"
    );
    match (binary_named, mysql_collation(info)) {
        (true, Some(63)) | (false, _) => name.to_string(),
        (true, Some(_)) => "TEXT".into(), // a string's bytes, read as UTF-8 as Python reads them
        (true, None) => "UNKNOWN".into(), // nothing to tell them apart by: declined, Python answers
    }
}

/// The column's collation id. sqlx keeps it to itself but for its Debug form, `collation: Collation(63)`.
fn mysql_collation(info: &sqlx::mysql::MySqlTypeInfo) -> Option<u16> {
    let debug = format!("{info:?}");
    let rest = &debug[debug.find("collation: Collation(")? + "collation: Collation(".len()..];
    rest[..rest.find(')')?].parse().ok()
}

/// A MySQL value's text, as the text protocol sent it: `&[u8]`'s decoding hands the bytes over as they are, whatever
/// the column's type (it is only `try_get` that checks the type).
fn mysql_bytes(raw: sqlx::mysql::MySqlValueRef<'_>) -> Option<Vec<u8>> {
    <&[u8] as sqlx::Decode<sqlx::MySql>>::decode(raw)
        .ok()
        .map(<[u8]>::to_vec)
}

/// One page of the plan's statement: at most `limit + 1` rows from `offset`, as runners._fetch_page() returns them.
pub async fn run(
    pool: &Pool,
    statement: &Statement,
    values: &HashMap<String, Supplied>,
    limit: i64,
    offset: i64,
    timeout: Option<f64>,
    search_path: Option<&str>,
) -> Result<Output, Failure> {
    let mut output = match pool {
        Pool::Postgres { pool, defaults, .. } => {
            let sql = build(statement, values, Dialect::Postgres, limit, offset, None)
                .ok_or(Failure::Unsent)?;
            // ...and RESET ALL after it, in the same transaction: the next message is parsed with nothing set
            let message = format!(
                "{}{sql}; RESET ALL",
                postgres_prefix(defaults, timeout, search_path)
            );
            let rows = sqlx::raw_sql(sqlx::AssertSqlSafe(message))
                .fetch_all(pool)
                .await
                .map_err(|error| {
                    match error.as_database_error().and_then(|e| e.code()) {
                        Some(code) if code == "57014" => Failure::Timeout, // query_canceled
                        _ => Failure::Database(error.to_string()),
                    }
                })?;
            collect(rows, postgres_kind, postgres_bytes)
        }
        Pool::Mysql { pool, mariadb } => {
            let timeout = timeout.filter(|t| *t > 0.0);
            let (sql, wrap) = match (timeout, *mariadb) {
                (None, _) => (
                    build(statement, values, Dialect::Mysql, limit, offset, None),
                    None,
                ),
                (Some(t), false) => {
                    let hint = format!("/*+ MAX_EXECUTION_TIME({}) */", millis(t));
                    (
                        build(
                            statement,
                            values,
                            Dialect::Mysql,
                            limit,
                            offset,
                            Some(&hint),
                        ),
                        None,
                    )
                }
                (Some(t), true) => (
                    build(statement, values, Dialect::Mysql, limit, offset, None),
                    Some(format!(
                        "SET STATEMENT max_statement_time = {} FOR ",
                        pyfmt::general(t)
                    )),
                ),
            };
            let sql = sql.ok_or(Failure::Unsent)?;
            let sql = match wrap {
                Some(wrap) => format!("{wrap}{sql}"),
                None => sql,
            };
            let mut conn = pool
                .acquire()
                .await
                .map_err(|e| Failure::Database(e.to_string()))?;
            let result = sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
                .fetch_all(&mut *conn)
                .await;
            // Ends the transaction and starts the next read-only one (runners._MySQL.reset()), off the response's path
            tokio::spawn(async move {
                if conn.execute("ROLLBACK AND CHAIN").await.is_err() {
                    let _ = conn.detach(); // not returned to the pool in an unknown state
                }
            });
            let rows =
                result.map_err(
                    |error| match error.as_database_error().and_then(|e| e.code()) {
                        Some(code) if MYSQL_TIMEOUT_ERRNOS.contains(&code.as_ref()) => {
                            Failure::Timeout
                        }
                        _ => Failure::Database(error.to_string()),
                    },
                )?;
            collect(rows, mysql_kind, mysql_bytes)
        }
    };
    if !statement.paginated {
        // fetchmany(offset + limit + 1)[offset:], for a statement the runner doesn't page itself
        let keep = (offset + limit + 1) as usize;
        output.rows.truncate(keep);
        output
            .rows
            .drain(..(offset as usize).min(output.rows.len()));
    }
    Ok(output)
}

impl FromStr for Dialect {
    type Err = ();
    fn from_str(text: &str) -> Result<Dialect, ()> {
        match text {
            "postgres" => Ok(Dialect::Postgres),
            "mysql" => Ok(Dialect::Mysql),
            _ => Err(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn values(pairs: &[(&str, Param)]) -> HashMap<String, Supplied> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), Supplied::Value(v.clone())))
            .collect()
    }

    #[test]
    fn postgres_strings_are_ascii_and_read_alike_whatever_the_session() {
        assert_eq!(postgres_string("O'Brien").unwrap(), "E'O''Brien'");
        assert_eq!(postgres_string("a\\b").unwrap(), "E'a\\\\b'");
        assert_eq!(
            postgres_string("é😀\n").unwrap(),
            "E'\\u00E9\\U0001F600\\u000A'"
        );
        assert!(postgres_string("nul\0").is_none());
    }

    #[test]
    fn mysql_strings_are_hex() {
        assert_eq!(mysql_string("O'Brien"), "_utf8mb4 X'4F27427269656E'");
        assert_eq!(mysql_string(""), "_utf8mb4 X''");
    }

    #[test]
    fn numbers_as_the_drivers_write_them() {
        let pg = |v: Param| literal(&v, Dialect::Postgres).unwrap();
        assert_eq!(pg(Param::Int(-5)), " -5");
        assert_eq!(pg(Param::Float(1e16)), "1e+16");
        assert_eq!(pg(Param::Float(-0.0)), " -0.0");
        assert_eq!(pg(Param::Bool(true)), "true");
        assert_eq!(
            literal(&Param::Bool(false), Dialect::Mysql).unwrap(),
            "False"
        );
        assert_eq!(pg(Param::Null), "NULL");
        // A list: each item its own literal, as bind_parameters() binds one per item
        let list = Param::List(vec![
            Param::Int(1),
            Param::Int(-5),
            Param::Text("O'B".into()),
        ]);
        assert_eq!(pg(list.clone()), "1,  -5, E'O''B'");
        assert_eq!(
            literal(&list, Dialect::Mysql).unwrap(),
            "1,  -5, _utf8mb4 X'4F2742'"
        );
        assert_eq!(literal(&Param::List(vec![]), Dialect::Postgres), None);
        assert_eq!(
            literal(
                &Param::List(vec![Param::List(vec![Param::Int(1)])]),
                Dialect::Postgres
            ),
            None
        );
        assert_eq!(
            literal(
                &Param::List(vec![Param::Text("a\0b".into())]),
                Dialect::Postgres
            ),
            None
        );
    }

    #[test]
    fn builds_the_page_within_the_statement_s_own_window() {
        let statement: Statement = serde_json::from_value(serde_json::json!({
            "segments": ["SELECT id FROM t WHERE a = ", {"param": "a"}, " ORDER BY id"],
            "paginated": true, "limit": {"param": "n", "clause": "LIMIT"}, "offset": {"value": 2}, "hint_at": 6,
        }))
        .unwrap();
        let v = values(&[("a", Param::Text("x".into())), ("n", Param::Int(5))]);
        assert_eq!(
            build(
                &statement,
                &v,
                Dialect::Mysql,
                10,
                3,
                Some("/*+ MAX_EXECUTION_TIME(500) */")
            )
            .unwrap(),
            "SELECT /*+ MAX_EXECUTION_TIME(500) */ id FROM t WHERE a = _utf8mb4 X'78' ORDER BY id\nLIMIT 2 OFFSET 5"
        );
        let unsafe_window = values(&[
            ("a", Param::Text("x".into())),
            ("n", Param::Text("٣".into())),
        ]);
        assert!(build(&statement, &unsafe_window, Dialect::Mysql, 10, 0, None).is_none());
        // an offset past what an i64 holds is never wrapped round to a small one
        let huge = values(&[("a", Param::Text("x".into())), ("n", Param::Int(5))]);
        let unpaged: Statement = serde_json::from_value(serde_json::json!({
            "segments": ["SELECT id FROM t WHERE a = ", {"param": "a"}],
            "paginated": true, "limit": null, "offset": {"value": 2}, "hint_at": null,
        }))
        .unwrap();
        assert!(build(&unpaged, &huge, Dialect::Mysql, 10, i64::MAX, None).is_none());
    }

    fn no_env(_: &str) -> Option<String> {
        None
    }

    fn secrets<'a>(
        keys: &'a [String],
        env_vars: &'a [String],
        env: &'a dyn Fn(&str) -> Option<String>,
    ) -> Secrets<'a> {
        Secrets {
            keys,
            env_vars,
            env,
        }
    }

    #[test]
    fn a_connection_the_prototype_leaves_to_python() {
        let keys: Vec<String> = Vec::new();
        let plain = secrets(&keys, &[], &no_env);
        assert!(target("postgres", r#"{"host": "h", "user": "u"}"#, &plain).is_ok());
        for (details, why) in [
            (
                r#"{"host": "h", "user": "u", "password": "${DB_PASSWORD}"}"#,
                "QUERYAPIGATE_SECRET_ENV_VARS is unset",
            ),
            (
                r#"{"host": "h", "user": "u", "sslmode": "verify-full"}"#,
                "root certificate",
            ),
            (
                r#"{"host": "h", "user": "u", "credentials": {"source": "vault-database"}}"#,
                "credentials",
            ),
            (
                r#"{"host": "h", "user": "u", "password": "enc:not-a-token"}"#,
                "QUERYAPIGATE_ENCRYPTION_KEY",
            ),
            (r#"{"user": "u"}"#, "no host"),
            (r#"{"host": "h"}"#, "no user"),
        ] {
            let why_not = target("postgres", details, &plain).unwrap_err();
            assert!(why_not.contains(why), "{details}: {why_not}");
        }
        assert!(target("sqlite", r#"{"host": "h", "user": "u"}"#, &plain).is_err());
    }

    #[test]
    fn env_references_are_read_as_python_reads_them() {
        let keys: Vec<String> = Vec::new();
        let env = |name: &str| match name {
            "DB_PASSWORD" => Some("s3cret".to_string()),
            "DB_HOST" => Some("db.internal".to_string()),
            "DB_PORT" => Some("3307".to_string()),
            "WAREHOUSE_USER" => Some("reader".to_string()),
            "QUERYAPIGATE_API_KEY" | "AWS_SECRET_ACCESS_KEY" | "OTHER" => {
                Some("not yours".to_string())
            }
            _ => None,
        };
        let allowed: Vec<String> = [
            "DB_PASSWORD",
            "DB_HOST",
            "DB_PORT",
            "WAREHOUSE_*",
            "QUERYAPIGATE_*",
            "AWS_*",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let resolving = secrets(&keys, &allowed, &env);
        let found = target(
            "mysql",
            r#"{"host": "${DB_HOST}", "port": "${DB_PORT}", "user": "${WAREHOUSE_USER}",
                "password": "${DB_PASSWORD}", "database": "pre-${DB_HOST}-post"}"#,
            &resolving,
        )
        .unwrap();
        assert_eq!(found.host, "db.internal");
        assert_eq!(found.port, 3307);
        assert_eq!(found.user, "reader");
        assert_eq!(found.password.as_deref(), Some("s3cret"));
        assert_eq!(found.database.as_deref(), Some("pre-db.internal-post"));
        // a replacement is never read again for references
        let env_with_ref = |name: &str| (name == "DB_PASSWORD").then(|| "${DB_HOST}".to_string());
        let found = target(
            "mysql",
            r#"{"host": "h", "user": "u", "password": "${DB_PASSWORD}"}"#,
            &secrets(&keys, &allowed, &env_with_ref),
        )
        .unwrap();
        assert_eq!(found.password.as_deref(), Some("${DB_HOST}"));
        for (password, why) in [
            ("${QUERYAPIGATE_API_KEY}", "server's own settings"),
            ("${queryapigate_api_key}", "server's own settings"),
            ("${OTEL_EXPORTER_OTLP_HEADERS}", "server's own settings"),
            ("${QAG_API_KEY}", "server's own settings"),
            ("${AWS_SECRET_ACCESS_KEY}", "credential"),
            ("${OTHER}", "isn't one of"),
            ("${WAREHOUSE_PASSWORD}", "not set"),
            ("${file:/run/secrets/db}", "provider"),
            ("${vault:db#password}", "provider"),
            ("${}", "doesn't read"),
            ("${DB-PASSWORD}", "doesn't read"),
            ("${PASSWORDé}", "doesn't read"),
            ("${DB_PASSWORD", "doesn't read"),
        ] {
            let details =
                serde_json::json!({"host": "h", "user": "u", "password": password}).to_string();
            let why_not = target("mysql", &details, &resolving).unwrap_err();
            assert!(why_not.contains(why), "{password}: {why_not}");
        }
        // the allow-list read as config.secret_env_vars() reads it
        assert_eq!(
            secret_env_vars(|_| Some(" A, B_* ,,".to_string())),
            vec!["A".to_string(), "B_*".to_string()]
        );
        assert!(secret_env_vars(|_| None).is_empty());
    }

    #[test]
    fn decrypts_a_password_python_encrypted() {
        // cryptography.fernet.Fernet(key).encrypt(b"s3cret") in Python
        let key = "kM2dxV3DnnqfDBOwT2wGvbjDKr2HzHJH7-QYG1rSd4Q=".to_string();
        let token = include_str!("../tests/fernet_vector.txt").trim();
        let details = format!(r#"{{"host": "h", "user": "u", "password": "enc:{token}"}}"#);
        let keys = vec![
            "wrong-but-valid-AAAAAAAAAAAAAAAAAAAAAAAAAAAA=".to_string(),
            key,
        ];
        let found = target("postgres", &details, &secrets(&keys, &[], &no_env)).unwrap();
        assert_eq!(found.password.as_deref(), Some("s3cret"));
    }
}
