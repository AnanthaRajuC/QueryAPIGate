"""Superset's settings for reading QueryAPIGate (how-to/72). The first part is what your own Superset needs; the second
is the rest of this example's: its database, its cache, and scheduled reports by email."""
import os

from celery.schedules import crontab
from superset.config import DISALLOWED_SQL_FUNCTIONS as _DISALLOWED

# ---------------------------------------------------------------------------------------------------------------------
# QueryAPIGate, through DuckDB: a database in Superset whose SQLAlchemy URI is duckdb:///:memory:

_URL = os.environ['QUERYAPIGATE_URL'].rstrip('/')
_KEY = os.environ['QUERYAPIGATE_KEY']


def _text(value):
    return "'" + value.replace("'", "''") + "'"


_ON_CONNECT = (
    "SET extension_directory = '/opt/duckdb'",
    'LOAD httpfs',
    # the API key, sent to this server alone, and kept in memory: no file holds it
    'SET allow_persistent_secrets = false',
    f"CREATE SECRET queryapigate (TYPE http, SCOPE {_text(_URL + '/q/')}, "
    f"EXTRA_HTTP_HEADERS MAP {{'X-API-Key': {_text(_KEY)}}})",
    # DuckDB reads QueryAPIGate's saved queries and nothing else: not this machine's files, not another address. Without
    # these three, anyone who can write SQL in Superset can read the files of the server it runs on.
    f"SET allowed_directories = [{_text(_URL + '/q/')}]",
    'SET enable_external_access = false',
    'SET lock_configuration = true',
)


def _open_duckdb(connection, _record):
    for statement in _ON_CONNECT:
        connection.execute(statement)


def DB_CONNECTION_MUTATOR(uri, params, username, security_manager, source):
    if uri.drivername.startswith('duckdb'):
        params['pool_events'] = [(_open_duckdb, 'connect')]
    return uri, params


# DuckDB shows a secret's headers, the key included, to SQL that asks for them. This stops the plain ways to ask, not
# every way: what makes a copied key useless is the key's own allowed_ips in QueryAPIGate (how-to/72).
DISALLOWED_SQL_FUNCTIONS = {**_DISALLOWED, 'duckdb': {'duckdb_secrets', 'which_secret', 'query', 'query_table',
                                                      'json_execute_serialized_sql'}}

# ENABLE_TEMPLATE_PROCESSING: a dashboard's filters as an API's parameters. ALERT_REPORTS: scheduled reports.
FEATURE_FLAGS = {'ENABLE_TEMPLATE_PROCESSING': True, 'ALERT_REPORTS': True}

# ---------------------------------------------------------------------------------------------------------------------
# The rest of this example's Superset

SECRET_KEY = os.environ['SUPERSET_SECRET_KEY']
SQLALCHEMY_DATABASE_URI = os.environ['SUPERSET_DATABASE_URI']

_REDIS = os.environ['REDIS_URL']
# A chart's data, kept five minutes: a dashboard opened again doesn't call the API again
DATA_CACHE_CONFIG = {'CACHE_TYPE': 'RedisCache', 'CACHE_DEFAULT_TIMEOUT': 300, 'CACHE_KEY_PREFIX': 'superset_data_',
                     'CACHE_REDIS_URL': f'{_REDIS}/1'}


class CeleryConfig:
    broker_url = f'{_REDIS}/0'
    result_backend = f'{_REDIS}/0'
    imports = ('superset.sql_lab', 'superset.tasks.scheduler')
    beat_schedule = {
        'reports.scheduler': {'task': 'reports.scheduler', 'schedule': crontab(minute='*', hour='*')},
        'reports.prune_log': {'task': 'reports.prune_log', 'schedule': crontab(minute=0, hour=0)},
    }


CELERY_CONFIG = CeleryConfig
WEBDRIVER_BASEURL = 'http://superset:8088/'                  # where the worker reads a chart's data
WEBDRIVER_BASEURL_USER_FRIENDLY = 'http://127.0.0.1:8088/'   # the links in an email

SMTP_HOST = 'mailbox'
SMTP_PORT = 1025
SMTP_STARTTLS = False
SMTP_SSL = False
SMTP_USER = ''
SMTP_PASSWORD = ''
SMTP_MAIL_FROM = 'superset@example.com'
