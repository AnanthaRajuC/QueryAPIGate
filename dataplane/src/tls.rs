//! TLS to a database as Python's drivers make it, from the same connection settings (runners.POSTGRES_TLS, MYSQL_TLS).
//!
//! **PostgreSQL** is read as libpq reads it: `sslmode` (`prefer` when unset), `sslrootcert`, `sslcrl`, `sslcert` and
//! `sslkey`, with libpq's own defaults in `~/.postgresql/` (`root.crt`, `root.crl`, `postgresql.crt`, `postgresql.key`).
//! A server's certificate is verified only against the root certificate libpq finds - sqlx's TLS would also trust a
//! public CA's, so a connection that verifies one goes through a [`Bridge`] instead: sqlx and the TimeZone/DateStyle
//! probe speak plain PostgreSQL to a private Unix socket, and the bridge opens the real connection with libpq's
//! handshake and checks. A connection that verifies nothing is left to sqlx's own TLS, which then does just what
//! libpq does.
//!
//! **MySQL** is read as mysql-connector's C extension reads it (measured against MySQL 8.4): TLS when the server offers
//! it and unverified by default; none with `ssl_disabled`; required, and still unverified, with `ssl_ca` or a client
//! certificate. `ssl_verify_cert` and `ssl_verify_identity` check the server's certificate against `ssl_ca` alone,
//! which sqlx can't do, so those connections are left to Python.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{
    CertificateDer, CertificateRevocationListDer, PrivateKeyDer, ServerName, UnixTime,
};
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, Error as TlsError, RootCertStore,
    SignatureScheme,
};
use serde_json::{Map, Value as Json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UnixListener, UnixStream};

/// PostgreSQL's SSLRequest: length 8, code 80877103.
const SSL_REQUEST: [u8; 8] = [0, 0, 0, 8, 4, 210, 22, 47];

// --------------------------------------------------------------------------------------
// PostgreSQL, as libpq reads its settings
// --------------------------------------------------------------------------------------

/// Whether TLS is tried: `prefer` falls back to a plain connection, as libpq does, `require` doesn't.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PgMode {
    Disable,
    Prefer,
    Require,
}

/// What of the server's certificate is checked: nothing, its chain to the root certificate, or that and its name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verify {
    Nothing,
    Ca,
    Full,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PgTls {
    pub mode: PgMode,
    pub verify: Verify,
    pub root_cert: Option<PathBuf>,
    pub crl: Option<PathBuf>,
    /// The client certificate and its key
    pub client: Option<(PathBuf, PathBuf)>,
    /// Each of those files' modified time and size, read with the rest on every call: one that changes - a new CA, a
    /// CRL that revokes the server's certificate - makes the target another, so its pool is opened again and reads it,
    /// as libpq reads them on every connection (graduation review, 2026-12-04)
    pub stamps: Vec<(Option<std::time::SystemTime>, u64)>,
}

impl PgTls {
    pub const PLAIN: PgTls = PgTls {
        mode: PgMode::Disable,
        verify: Verify::Nothing,
        root_cert: None,
        crl: None,
        client: None,
        stamps: Vec::new(),
    };

    /// Whether this connection goes through a [`Bridge`]: sqlx's TLS can't verify a certificate as libpq does.
    pub fn bridged(&self) -> bool {
        self.mode != PgMode::Disable && self.verify != Verify::Nothing
    }
}

fn text<'a>(details: &'a Map<String, Json>, key: &str) -> Result<Option<&'a str>, String> {
    match details.get(key) {
        None | Some(Json::Null) => Ok(None),
        Some(Json::String(text)) if text.is_empty() => Ok(None),
        Some(Json::String(text)) => Ok(Some(text)),
        Some(_) => Err(format!("its {key} isn't text")),
    }
}

/// The files libpq reads from `~/.postgresql/` for a setting a connection leaves out.
const DEFAULT_FILES: [(&str, &str); 4] = [
    ("sslrootcert", "root.crt"),
    ("sslcrl", "root.crl"),
    ("sslcert", "postgresql.crt"),
    ("sslkey", "postgresql.key"),
];

/// The environment variables libpq reads TLS settings from (and sqlx reads some of): where one is set, a connection
/// is left to Python - the data plane reads only the connection's own settings.
/// PGCHANNELBINDING among them: sqlx never binds SCRAM to the TLS channel, which libpq can be told to require.
pub const LIBPQ_TLS_ENV: [&str; 14] = [
    "PGSSLMODE",
    "PGREQUIRESSL",
    "PGSSLROOTCERT",
    "PGSSLCERT",
    "PGSSLKEY",
    "PGSSLCRL",
    "PGSSLCRLDIR",
    "PGSSLCERTMODE",
    "PGSSLNEGOTIATION",
    "PGSSLSNI",
    "PGSSLMINPROTOCOLVERSION",
    "PGSERVICE",
    "PGSERVICEFILE",
    "PGCHANNELBINDING",
];

/// A connection's TLS settings as libpq reads them, `home` the directory its `~/.postgresql/` defaults are in - or
/// why the data plane leaves the connection to Python.
pub fn postgres(details: &Map<String, Json>, home: Option<&Path>) -> Result<PgTls, String> {
    let mode = text(details, "sslmode")?.unwrap_or("prefer");
    let (mode, verify) = match mode {
        "disable" => return Ok(PgTls::PLAIN),
        "prefer" => (PgMode::Prefer, Verify::Nothing),
        "require" => (PgMode::Require, Verify::Nothing),
        "verify-ca" => (PgMode::Require, Verify::Ca),
        "verify-full" => (PgMode::Require, Verify::Full),
        "allow" => return Err("its sslmode is allow, which the data plane doesn't serve".into()),
        other => return Err(format!("its sslmode {other} isn't one libpq reads")),
    };
    // What libpq would add from ~/.postgresql/ - which may not be what Python's libpq finds, in another container:
    // a connection such a file would change is left to Python, which reads its own
    if let Some(dir) = home.map(|home| home.join(".postgresql")) {
        for (key, name) in DEFAULT_FILES {
            let path = dir.join(name);
            if text(details, key)?.is_none() && path.exists() {
                return Err(format!(
                    "{} is there, which libpq reads in place of its {key}; the data plane reads only the \
                     connection's own settings",
                    path.display()
                ));
            }
        }
    }
    // A file the connection names but this process can't see may be in Python's container (Helm's extraVolumeMounts
    // are Python's alone): its libpq would verify with it, or check revocation, or present it - a connection read
    // without it would be weaker here, so it is Python's (graduation review, 2026-12-04)
    let existing = |key: &str, path: Option<&str>| -> Result<Option<PathBuf>, String> {
        match path.map(PathBuf::from) {
            Some(path) if !path.exists() => Err(format!(
                "its {key} {} isn't there for the data plane; Python's libpq may read it",
                path.display()
            )),
            path => Ok(path),
        }
    };
    let root_cert = match text(details, "sslrootcert")? {
        Some("system") => {
            return Err("its sslrootcert is system, which the data plane doesn't serve yet".into());
        }
        path => existing("sslrootcert", path)?,
    };
    // libpq checks a server's certificate whenever it finds a root certificate, whatever the mode: `require` and
    // `prefer` then verify its chain, as verify-ca does
    let verify = match (verify, &root_cert) {
        (Verify::Nothing, Some(_)) => Verify::Ca,
        (Verify::Ca | Verify::Full, None) => {
            return Err(
                "its sslmode verifies the server's certificate, and there is no root certificate to verify it with"
                    .into(),
            );
        }
        (verify, _) => verify,
    };
    // libpq binds a SCRAM login to the TLS channel (channel_binding=prefer), so a man-in-the-middle can't relay it;
    // sqlx never does. Where nothing verifies the server, that binding is all that stops one - Python's connection has
    // it, the data plane's wouldn't (graduation review, 2026-12-04). `prefer` can be stripped of TLS for Python too.
    if mode == PgMode::Require && verify == Verify::Nothing {
        return Err(
            "its sslmode is require with no root certificate: Python's libpq binds the login to the TLS channel, which \
             the data plane can't - verify-full, with an sslrootcert, has it served here"
                .into(),
        );
    }
    let crl = existing("sslcrl", text(details, "sslcrl")?)?.filter(|_| verify != Verify::Nothing);
    let client = match existing("sslcert", text(details, "sslcert")?)? {
        None => None,
        Some(cert) => {
            let key =
                text(details, "sslkey")?.ok_or("its client certificate has no key (sslkey)")?;
            let key = PathBuf::from(key);
            if !key.exists() {
                return Err("its client certificate's key isn't there".into());
            }
            Some((cert, key))
        }
    };
    let stamps = [root_cert.as_ref(), crl.as_ref()]
        .into_iter()
        .chain(
            client
                .iter()
                .flat_map(|(cert, key)| [Some(cert), Some(key)]),
        )
        .flatten()
        .map(|path| match std::fs::metadata(path) {
            Ok(found) => (found.modified().ok(), found.len()),
            Err(_) => (None, 0),
        })
        .collect();
    Ok(PgTls {
        mode,
        verify,
        root_cert,
        crl,
        client,
        stamps,
    })
}

// --------------------------------------------------------------------------------------
// MySQL, as mysql-connector reads its settings
// --------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MyMode {
    Disabled,
    Preferred,
    Required,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MyTls {
    pub mode: MyMode,
    pub client: Option<(PathBuf, PathBuf)>,
}

/// A value as Python's `if value:` reads it - the connector tests its flags so.
fn truthy(details: &Map<String, Json>, key: &str) -> Result<bool, String> {
    Ok(match details.get(key) {
        None | Some(Json::Null) => false,
        Some(Json::Bool(flag)) => *flag,
        Some(Json::String(text)) => !text.is_empty(),
        Some(Json::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(_) => return Err(format!("its {key} isn't a flag")),
    })
}

/// A connection's TLS settings as mysql-connector reads them - or why the data plane leaves it to Python.
pub fn mysql(details: &Map<String, Json>) -> Result<MyTls, String> {
    match text(details, "auth_plugin")? {
        None | Some("mysql_native_password" | "caching_sha2_password") => {}
        Some(other) => {
            return Err(format!(
                "its auth_plugin is {other}, which the data plane doesn't serve"
            ));
        }
    }
    if truthy(details, "ssl_disabled")? {
        return Ok(MyTls {
            mode: MyMode::Disabled,
            client: None,
        });
    }
    if truthy(details, "ssl_verify_cert")? || truthy(details, "ssl_verify_identity")? {
        return Err(
            "it verifies the server's certificate (ssl_verify_cert, ssl_verify_identity), which the data plane can't \
             do as Python does yet"
                .into(),
        );
    }
    let client = match (text(details, "ssl_cert")?, text(details, "ssl_key")?) {
        (Some(cert), Some(key)) => Some((PathBuf::from(cert), PathBuf::from(key))),
        (None, None) => None,
        _ => return Err("it has one of ssl_cert and ssl_key without the other".into()),
    };
    let mode = if client.is_some() || text(details, "ssl_ca")?.is_some() {
        MyMode::Required
    } else {
        MyMode::Preferred
    };
    Ok(MyTls { mode, client })
}

// --------------------------------------------------------------------------------------
// Verifying as libpq verifies
// --------------------------------------------------------------------------------------

/// *ring*, as sqlx, redis and clickhouse use here too. rustls 0.23.48 deprecates it for having no post-quantum key
/// exchange; moving to aws-lc-rs changes the crypto library under every TLS connection, so it is a change of its own.
#[allow(deprecated)]
fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// What the client sends and checks: the root certificate alone as its trust (never a public CA's), the CRL, the
/// client certificate.
pub fn client_config(tls: &PgTls) -> Result<ClientConfig, String> {
    let provider = provider();
    let builder = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?;
    let verifier: Arc<dyn ServerCertVerifier> = match tls.verify {
        Verify::Nothing => Arc::new(Unverified(provider.clone())),
        Verify::Ca | Verify::Full => {
            let path = tls.root_cert.as_ref().ok_or("no root certificate")?;
            let mut roots = RootCertStore::empty();
            for cert in CertificateDer::pem_file_iter(path)
                .map_err(|e| format!("its root certificate {}: {e}", path.display()))?
            {
                let cert =
                    cert.map_err(|e| format!("its root certificate {}: {e}", path.display()))?;
                roots
                    .add(cert)
                    .map_err(|e| format!("its root certificate {}: {e}", path.display()))?;
            }
            if roots.is_empty() {
                return Err(format!(
                    "its root certificate {} holds none",
                    path.display()
                ));
            }
            let mut crls = Vec::new();
            if let Some(path) = &tls.crl {
                for crl in CertificateRevocationListDer::pem_file_iter(path)
                    .map_err(|e| format!("its CRL {}: {e}", path.display()))?
                {
                    crls.push(crl.map_err(|e| format!("its CRL {}: {e}", path.display()))?);
                }
            }
            // A CRL past its nextUpdate is refused, as OpenSSL (libpq) refuses it, rather than trusted forever
            let full = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider)
                .with_crls(crls)
                .enforce_revocation_expiration()
                .build()
                .map_err(|e| e.to_string())?;
            if tls.verify == Verify::Full {
                full
            } else {
                Arc::new(AnyName(full))
            }
        }
    };
    let builder = builder
        .dangerous()
        .with_custom_certificate_verifier(verifier);
    match &tls.client {
        None => Ok(builder.with_no_client_auth()),
        Some((cert, key)) => {
            let chain = CertificateDer::pem_file_iter(cert)
                .and_then(|certs| certs.collect::<Result<Vec<_>, _>>())
                .map_err(|e| format!("its client certificate {}: {e}", cert.display()))?;
            let key = PrivateKeyDer::from_pem_file(key)
                .map_err(|e| format!("its client key {}: {e}", key.display()))?;
            builder
                .with_client_auth_cert(chain, key)
                .map_err(|e| format!("its client certificate: {e}"))
        }
    }
}

/// libpq without a root certificate: the handshake is checked, the certificate isn't.
#[derive(Debug)]
struct Unverified(Arc<CryptoProvider>);

impl ServerCertVerifier for Unverified {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// verify-ca: the chain to the root certificate, and the CRL, but not the name.
#[derive(Debug)]
struct AnyName(Arc<WebPkiServerVerifier>);

impl ServerCertVerifier for AnyName {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        match self
            .0
            .verify_server_cert(end_entity, intermediates, server_name, ocsp, now)
        {
            Err(TlsError::InvalidCertificate(
                CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
            )) => Ok(ServerCertVerified::assertion()),
            other => other,
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        self.0.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        self.0.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.supported_verify_schemes()
    }
}

// --------------------------------------------------------------------------------------
// The bridge
// --------------------------------------------------------------------------------------

/// A private Unix socket (`<dir>/.s.PGSQL.<port>`, in a directory only this process's user can open) where each
/// connection made is carried to the database over a TLS connection libpq would have made: SSLRequest, then the
/// handshake with [`client_config`]'s checks - or, for `prefer`, a plain connection if the server declines TLS or the
/// handshake fails. Ended, and its directory removed, when dropped.
pub struct Bridge {
    pub dir: PathBuf,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.task.abort();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Bridge {
    pub fn open(host: &str, port: u16, tls: &PgTls, timeout: Duration) -> Result<Bridge, String> {
        use std::os::unix::fs::DirBuilderExt;
        let config = Arc::new(client_config(tls)?);
        let name = ServerName::try_from(host.to_string())
            .map_err(|_| format!("its host {host} isn't a name TLS can check"))?;
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).map_err(|e| e.to_string())?;
        let dir = std::env::temp_dir().join(format!(
            "qag-dataplane-{}-{}",
            std::process::id(),
            hex::encode(random)
        ));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|e| format!("a socket directory for its TLS: {e}"))?;
        let listener = match UnixListener::bind(dir.join(format!(".s.PGSQL.{port}"))) {
            Ok(listener) => listener,
            Err(error) => {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!("a socket for its TLS: {error}"));
            }
        };
        let (host, prefer) = (host.to_string(), tls.mode == PgMode::Prefer);
        let task = tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                let (host, config, name) = (host.clone(), config.clone(), name.clone());
                tokio::spawn(carry(client, host, port, config, name, prefer, timeout));
            }
        });
        Ok(Bridge { dir, task })
    }
}

async fn connect(host: &str, port: u16, timeout: Duration) -> Option<TcpStream> {
    let server = tokio::time::timeout(timeout, TcpStream::connect((host, port)))
        .await
        .ok()?
        .ok()?;
    let _ = server.set_nodelay(true);
    Some(server)
}

/// One connection, carried: dropping either end closes the other, and the database sees what a client sees.
async fn carry(
    mut client: UnixStream,
    host: String,
    port: u16,
    config: Arc<ClientConfig>,
    name: ServerName<'static>,
    prefer: bool,
    timeout: Duration,
) {
    let Some(mut server) = connect(&host, port, timeout).await else {
        return;
    };
    let mut answer = [0u8; 1];
    let asked = async {
        server.write_all(&SSL_REQUEST).await?;
        server.read_exact(&mut answer).await
    };
    if tokio::time::timeout(timeout, asked).await.is_err() {
        return;
    }
    match answer[0] {
        b'S' => {
            let handshake = tokio_rustls::TlsConnector::from(config).connect(name, server);
            match tokio::time::timeout(timeout, handshake).await {
                Ok(Ok(mut secured)) => {
                    let _ = tokio::io::copy_bidirectional(&mut client, &mut secured).await;
                }
                // libpq's prefer: a handshake that fails is tried again without TLS
                _ if prefer => {
                    if let Some(mut plain) = connect(&host, port, timeout).await {
                        let _ = tokio::io::copy_bidirectional(&mut client, &mut plain).await;
                    }
                }
                _ => {}
            }
        }
        // The server doesn't do TLS: carried on in the clear for prefer, as libpq goes on, and ended otherwise
        b'N' if prefer => {
            let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn details(json: serde_json::Value) -> Map<String, Json> {
        json.as_object().unwrap().clone()
    }

    #[test]
    fn postgres_settings_as_libpq_reads_them() {
        let dir = std::env::temp_dir().join(format!("qag-tls-test-{}", std::process::id()));
        let pg = dir.join(".postgresql");
        std::fs::create_dir_all(&pg).unwrap();
        let ca = dir.join("ca.pem");
        std::fs::write(&ca, "x").unwrap();
        let read = |json| postgres(&details(json), Some(&dir));
        // Unset: prefer, unverified - while no ~/.postgresql/root.crt is there
        assert_eq!(
            read(serde_json::json!({})).unwrap(),
            PgTls {
                mode: PgMode::Prefer,
                ..PgTls::PLAIN
            }
        );
        assert_eq!(
            read(serde_json::json!({"sslmode": "disable", "sslrootcert": ca})).unwrap(),
            PgTls::PLAIN
        );
        // Nothing verifies the server: Python's login is bound to the channel, the data plane's couldn't be
        assert!(
            read(serde_json::json!({"sslmode": "require"}))
                .unwrap_err()
                .contains("binds the login to the TLS channel")
        );
        // A root certificate makes require (and prefer) verify the chain, as verify-ca
        let required = read(serde_json::json!({"sslmode": "require", "sslrootcert": ca})).unwrap();
        assert_eq!(
            (
                required.mode,
                required.verify,
                required.root_cert.as_deref()
            ),
            (PgMode::Require, Verify::Ca, Some(ca.as_path()))
        );
        assert!(required.bridged());
        assert_eq!(
            read(serde_json::json!({"sslmode": "verify-full", "sslrootcert": ca}))
                .unwrap()
                .verify,
            Verify::Full
        );
        // A file named but not there for the data plane may be there for Python's libpq: the connection is Python's
        for key in ["sslrootcert", "sslcrl", "sslcert"] {
            let why = read(serde_json::json!({"sslmode": "require", "sslrootcert": ca,
                                              key: dir.join("missing.pem")}))
            .unwrap_err();
            assert!(why.contains(key) && why.contains("isn't there"), "{why}");
        }
        for (json, why) in [
            (
                serde_json::json!({"sslmode": "verify-ca"}),
                "no root certificate",
            ),
            (serde_json::json!({"sslmode": "allow"}), "allow"),
            (
                serde_json::json!({"sslmode": "strict"}),
                "isn't one libpq reads",
            ),
            (
                serde_json::json!({"sslmode": "verify-full", "sslrootcert": "system"}),
                "system",
            ),
            (serde_json::json!({"sslmode": 1}), "isn't text"),
            (serde_json::json!({"sslcert": ca}), "key"),
        ] {
            let why_not = read(json.clone()).unwrap_err();
            assert!(why_not.contains(why), "{json}: {why_not}");
        }
        // A file in ~/.postgresql/ libpq would read in place of a setting left out: left to Python
        std::fs::write(pg.join("root.crt"), "x").unwrap();
        assert!(
            read(serde_json::json!({}))
                .unwrap_err()
                .contains("root.crt")
        );
        assert_eq!(
            read(serde_json::json!({"sslrootcert": ca})).unwrap().verify,
            Verify::Ca
        );
        assert_eq!(
            read(serde_json::json!({"sslmode": "disable"})).unwrap(),
            PgTls::PLAIN
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_changed_root_certificate_is_another_target() {
        // its pool opens again and reads the new file, as libpq reads it on every connection
        let dir = std::env::temp_dir().join(format!("qag-tls-stamp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ca = dir.join("ca.pem");
        std::fs::write(&ca, "first").unwrap();
        let read = || {
            postgres(
                &details(serde_json::json!({"sslmode": "verify-ca", "sslrootcert": ca})),
                None,
            )
        };
        let before = read().unwrap();
        assert_eq!(read().unwrap(), before);
        std::fs::write(&ca, "replaced, longer").unwrap();
        assert_ne!(read().unwrap(), before);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn mysql_settings_as_the_connector_reads_them() {
        let read = |json| mysql(&details(json));
        let mode = |json| read(json).unwrap().mode;
        assert_eq!(mode(serde_json::json!({})), MyMode::Preferred);
        assert_eq!(
            mode(serde_json::json!({"ssl_disabled": true})),
            MyMode::Disabled
        );
        // Python's truth: a non-empty string is true
        assert_eq!(
            mode(serde_json::json!({"ssl_disabled": "false"})),
            MyMode::Disabled
        );
        assert_eq!(
            mode(serde_json::json!({"ssl_disabled": false})),
            MyMode::Preferred
        );
        assert_eq!(
            mode(serde_json::json!({"ssl_ca": "/ca.pem"})),
            MyMode::Required
        );
        assert_eq!(
            read(serde_json::json!({"ssl_cert": "/c.pem", "ssl_key": "/k.pem"})).unwrap(),
            MyTls {
                mode: MyMode::Required,
                client: Some(("/c.pem".into(), "/k.pem".into()))
            }
        );
        assert_eq!(
            mode(serde_json::json!({"auth_plugin": "caching_sha2_password"})),
            MyMode::Preferred
        );
        for (json, why) in [
            (
                serde_json::json!({"ssl_ca": "/ca.pem", "ssl_verify_cert": true}),
                "verifies",
            ),
            (serde_json::json!({"ssl_verify_identity": 1}), "verifies"),
            (
                serde_json::json!({"ssl_cert": "/c.pem"}),
                "without the other",
            ),
            (
                serde_json::json!({"auth_plugin": "mysql_clear_password"}),
                "auth_plugin",
            ),
        ] {
            let why_not = read(json.clone()).unwrap_err();
            assert!(why_not.contains(why), "{json}: {why_not}");
        }
        // disabled before anything a verification would need
        assert_eq!(
            mode(serde_json::json!({"ssl_disabled": true, "ssl_verify_cert": true})),
            MyMode::Disabled
        );
    }
}
