#!/usr/bin/env bash
# A PostgreSQL with TLS on, for test_tls.py: a CA made here, a server certificate it signed for pg-tls.test and
# 127.0.0.1 only, and a client certificate for the role certuser, which signs in with it (pg_hba.conf: cert). Every
# other role signs in with a password, with or without TLS.
#
#   dataplane/tests/start_tls_postgres.sh DIR PORT [CONTAINER]
#
# then QUERYAPIGATE_DATAPLANE_TEST_POSTGRES_TLS=127.0.0.1:PORT:postgres:pw:postgres and
# QUERYAPIGATE_DATAPLANE_TEST_TLS_DIR=DIR. Remove it with docker rm -fv CONTAINER.
set -euo pipefail
dir=$1
port=$2
name=${3:-qag-dp-pgtls}
mkdir -p "$dir"
cd "$dir"
quiet() { "$@" 2> /dev/null; }
quiet openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 2 -subj /CN=qag-test-ca
quiet openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj /CN=pg-tls.test
printf 'subjectAltName=DNS:pg-tls.test,IP:127.0.0.1\n' > server.ext
quiet openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out server.crt -days 2 \
  -extfile server.ext
# X.509 v3 (extensions): rustls refuses a v1 certificate
quiet openssl req -newkey rsa:2048 -nodes -keyout client.key -out client.csr -subj /CN=certuser
printf 'basicConstraints=CA:FALSE\nextendedKeyUsage=clientAuth\n' > client.ext
quiet openssl x509 -req -in client.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out client.crt -days 2 \
  -extfile client.ext
chmod 600 client.key
printf 'local all all trust\nhostssl all certuser all cert\nhost all all all scram-sha-256\n' > hba.conf
cat > init.sh << 'EOF'
cd /var/lib/postgresql
cp /certs/server.crt /certs/server.key /certs/ca.pem /certs/hba.conf .
chown postgres server.crt server.key ca.pem hba.conf
chmod 600 server.key
exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/var/lib/postgresql/server.crt \
  -c ssl_key_file=/var/lib/postgresql/server.key -c ssl_ca_file=/var/lib/postgresql/ca.pem \
  -c hba_file=/var/lib/postgresql/hba.conf
EOF
docker run -d --name "$name" -e POSTGRES_PASSWORD=pw -p "$port:5432" -v "$dir:/certs:ro" --entrypoint bash \
  postgres:16 /certs/init.sh > /dev/null
# Over TCP: the entrypoint's first, initdb-time server listens on its socket only
for _ in $(seq 60); do
  docker exec "$name" pg_isready -h 127.0.0.1 -q && break
  sleep 1
done
docker exec "$name" psql -q -U postgres -c 'CREATE ROLE certuser LOGIN' -c 'GRANT pg_read_all_data TO certuser'
