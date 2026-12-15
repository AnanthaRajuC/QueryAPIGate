# Superset with what it needs to read QueryAPIGate: DuckDB, and DuckDB's httpfs extension, downloaded now so nothing is
# fetched while it runs. psycopg2 is for Superset's own database.
FROM apache/superset:6.1.0
USER root
RUN uv pip install --python /app/.venv/bin/python duckdb==1.5.6 duckdb-engine==0.17.0 psycopg2-binary \
 && /app/.venv/bin/python -c "import duckdb; \
      duckdb.connect(config={'extension_directory': '/opt/duckdb'}).execute('INSTALL httpfs')" \
 && chmod -R a+rX /opt/duckdb
USER superset
