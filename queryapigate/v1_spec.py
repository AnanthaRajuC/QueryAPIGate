"""The OpenAPI description of the Management API (/api/v1, v1.py) - merged into /openapi.json by openapi.build_spec().

Unlike the legacy routes' entries, every v1 operation describes its responses in full: the Console's TypeScript
types are generated from this (ADR 0001), and tests/test_api_v1.py validates real responses against it.
"""
from .alerts import KINDS as _ALERT_KINDS

TAG = 'Management API v1'


def _ref(name):
    return {'$ref': f'#/components/schemas/{name}'}


def _json(schema):
    return {'content': {'application/json': {'schema': schema}}}


def _ok(schema, description='OK', etag=False):
    response = {'description': description, **_json(schema)}
    if etag:
        response['headers'] = {'ETag': {'description': 'Send back as If-Match to make a change conditional.',
                                        'schema': {'type': 'string'}}}
    return response


_ERRORS = {code: {'description': text, **_json(_ref('V1Error'))} for code, text in (
    ('400', 'Invalid request'), ('401', 'Missing or invalid credentials'),
    ('403', 'Not an administrator (admin_only), or not one whose role may (role_forbidden)'), ('404', 'Not found'))}
_CONFLICT = {'409': {'description': 'Already exists', **_json(_ref('V1Error'))}}
# examples.scenario_names(), kept here so the spec needs no store import; a test holds the two equal
EXAMPLE_SCENARIOS = ('examples-reporting', 'examples-dashboard', 'examples-export', 'examples-partner',
                     'example-executive', 'example-stores')
_PRECONDITION = {'412': {'description': 'Changed since read (If-Match)', **_json(_ref('V1Error'))}}
_IF_MATCH = {'name': 'If-Match', 'in': 'header', 'required': False, 'schema': {'type': 'string'},
             'description': "The query's ETag from a previous read; the change is refused with 412 if it changed."}
_NAME = {'name': 'name', 'in': 'path', 'required': True, 'schema': {'type': 'string'}}
_VERSION = {'name': 'version', 'in': 'path', 'required': True, 'schema': {'type': 'integer'}}

_NULLABLE_STRING = {'type': 'string', 'nullable': True}
# A version's result columns (ADR 0034): what it was described as, kept beside it
_KINDS = ['integer', 'decimal', 'float', 'boolean', 'string', 'uuid', 'date', 'timestamp', 'timestamptz', 'time',
          'interval', 'binary', 'json', 'array', 'unknown']
_RESULT_COLUMNS = {
    'type': 'object', 'nullable': True, 'required': ['columns', 'source', 'described_at', 'error'],
    'description': "Its result columns and their types (ADR 0034, experimental): described when it was saved, by its "
                   "first run, or by POST .../describe. Null until one of those has.",
    'properties': {
        'columns': {'type': 'array', 'items': {
            'type': 'object', 'required': ['name', 'kind', 'db_type', 'nullable'],
            'properties': {
                'name': {'type': 'string', 'description': 'As the response writes it.'},
                'kind': {'type': 'string', 'enum': _KINDS,
                         'description': 'The shape of its value on the wire - what the JSON schema says.'},
                'db_type': {'type': 'string', 'nullable': True, 'description': "The database's own name for it."},
                'nullable': {'type': 'boolean', 'description': 'False only where the database says so.'},
                'items': {'type': 'string', 'enum': _KINDS, 'description': "An array's elements' kind."},
                'declared': {'type': 'boolean', 'description': 'Its kind is column_types\', not the database\'s.'}}}},
        'source': {'type': 'string', 'enum': ['describe', 'run']},
        'described_at': {'type': 'string'},
        'error': {'type': 'string', 'nullable': True, 'description': 'Why it could not be described, if it could not.'},
    },
}
_COLUMN_TYPES = {'type': 'object', 'additionalProperties': {'type': 'string', 'enum': _KINDS[:-1]},
                 'description': "Kinds for result columns a describe can't type (ADR 0034) - a MongoDB query's, an "
                                "SQLite expression's: {\"total\": \"decimal\"}. Fills only what is unknown: one the "
                                'database contradicts refuses the save.'}
_CHANGES = {
    'type': 'object', 'nullable': True, 'required': ['against', 'changes', 'callers'],
    'description': "What it changes against the query's published version, for callers - null for a new query.",
    'properties': {
        'against': {'type': 'integer', 'description': 'The published version compared with.'},
        'changes': {'type': 'array', 'items': {
            'type': 'object', 'required': ['column', 'change', 'from', 'to', 'breaking'],
            'properties': {
                'column': {'type': 'string', 'nullable': True},
                'change': {'type': 'string', 'enum': ['removed', 'kind', 'nullable', 'added', 'order']},
                'from': {}, 'to': {}, 'breaking': {'type': 'boolean'}}}},
        'callers': {'type': 'array', 'items': {'type': 'string'},
                    'description': 'With a breaking change: who ran the published version in the last 7 days.'},
    },
}
# A saved query's own limits, for every caller (limits.QueryLimits): on a version, and in a version's request
_QUERY_LIMITS = {
    'max_concurrent': {'type': 'integer', 'nullable': True, 'minimum': 1, 'maximum': 1000,
                       'description': 'Runs of this query at once, across every caller and instance; more get 429 '
                                      'query_busy. Null for none.'},
    'rate_limit': {'type': 'string', 'nullable': True,
                   'description': 'Runs of this query across every caller, e.g. 100/minute; more get 429 '
                                  'query_rate_limited. A cached answer is not a run. Null for none.'},
    'rate_limit_burst': {'type': 'integer', 'nullable': True, 'minimum': 1,
                         'description': "How many of rate_limit's runs may come at once. Null for the whole count."},
}
# Cursor pagination's columns (keyset.py): on a version, and in a version's request
_KEYSET = {'type': 'array', 'nullable': True, 'minItems': 1, 'maxItems': 4, 'items': {'type': 'string'},
           'description': 'Pages this query with a cursor: the result columns its rows are ordered by - unique '
                          'together, never null - each as in an ORDER BY, e.g. ["created_at desc", "id"]. Each page '
                          'answers with X-Next-Cursor; send it back as ?cursor= for the next. Null for none.'}
# A saved query on its way out (lifecycle.py): on a version, and in a version's request
_LIFECYCLE = {
    'deprecated': {'type': 'string', 'format': 'date', 'nullable': True,
                   'description': 'When it was deprecated (true in a request: today). Every answer says so in a '
                                  'Deprecation header; its operations are deprecated in /openapi.json. Null for '
                                  'not deprecated.'},
    'sunset': {'type': 'string', 'format': 'date', 'nullable': True,
               'description': 'When it stops answering: a Sunset header until then, 410 query_sunset from 00:00 UTC '
                              'that day. Implies deprecated. Null for none.'},
    'successor': {'type': 'string', 'nullable': True,
                  'description': 'What to use instead: a saved query\'s name, a path or a URL - sent as Link: <...>; '
                                 'rel="successor-version". Needs deprecated.'},
}
ROLE_SCHEMA = {'type': 'string', 'enum': ['owner', 'admin', 'developer', 'auditor']}
_INCREMENTAL = {
    'type': 'object', 'required': ['column', 'parameter'],
    'properties': {'column': {'type': 'string', 'description': 'Its largest value is the watermark.'},
                   'parameter': {'type': 'string', 'description': 'The query parameter it is bound to.'},
                   'start': {'description': 'Bound on the first run, before any watermark.'}}}

SCHEMAS = {
    'V1Error': {
        'type': 'object', 'required': ['error', 'code', 'request_id'],
        'properties': {
            'error': {'type': 'string', 'description': 'Human-readable; wording may change between releases.'},
            'code': {'type': 'string', 'description': 'Stable and machine-readable, e.g. query_not_found, '
                                                      'param_invalid, table_not_allowed, rate_limited - every code '
                                                      'is listed in API.md under Errors.'},
            'request_id': {'type': 'string', 'description': 'Matches the X-Request-Id header and the server log.'},
            'trace_id': {'type': 'string', 'description': "With tracing on: the request's trace, to find it in the "
                                                          'tracing backend (ADR 0010).'},
            'errors': {'type': 'object', 'additionalProperties': {'type': 'string'},
                       'description': 'Per-parameter problems, when the parameter rules were invalid.'},
            'detail': {'type': 'string', 'description': "The database driver's own message, where there is one."},
            'retry_after': {'type': 'integer', 'description': 'Seconds to wait, when rate_limited.'},
            'timeout': {'type': 'number', 'description': 'The time limit that was exceeded, when query_timeout.'},
        },
    },
    'ProblemDetails': {
        'type': 'object', 'required': ['type', 'title', 'status', 'detail', 'code', 'request_id'],
        'description': "An error as RFC 9457 problem details - sent instead of V1Error to a client that asks for "
                       "application/problem+json in Accept. V1Error's other fields are kept beside these, its detail "
                       'as cause.',
        'properties': {
            'type': {'type': 'string', 'description': 'urn:queryapigate:error:<code> - one per code.'},
            'title': {'type': 'string', 'description': "The HTTP status's phrase."},
            'status': {'type': 'integer'},
            'detail': {'type': 'string', 'description': 'Human-readable; wording may change between releases.'},
            'instance': {'type': 'string', 'description': "The request's path."},
            'code': {'type': 'string', 'description': "V1Error's code."},
            'request_id': {'type': 'string'},
            'cause': {'type': 'string', 'description': "The database driver's own message, where there is one."},
        },
    },
    'ParameterRule': {
        'type': 'object', 'required': ['type', 'required'],
        'properties': {
            'type': {'type': 'string', 'nullable': True,
                     'enum': ['integer', 'number', 'string', 'boolean', 'array', None],
                     'description': 'array: a list (experimental), for IN (:name) - its value rules apply to each '
                                    'item.'},
            'items': {'oneOf': [{'type': 'string', 'enum': ['integer', 'number', 'string']},
                                {'type': 'object', 'additionalProperties': _ref('ParameterRule')}],
                      'description': "A list's item type - or, for a list of objects (a step's for_each, ADR 0040), "
                                     "each field's rules by name. Present only for a list."},
            'min_items': {'type': 'integer', 'description': 'Present only for a list.'},
            'max_items': {'type': 'integer', 'description': 'Present only for a list.'},
            'required': {'type': 'boolean'},
            'default': {'description': 'Present only when the parameter has a default.'},
            'enum': {'type': 'array', 'items': {}},
            'min': {'type': 'number'}, 'max': {'type': 'number'},
            'min_length': {'type': 'integer'}, 'max_length': {'type': 'integer'},
            'pattern': {'type': 'string'},
            'description': {'type': 'string'},
            'example': {'description': 'A sample value, shown to callers and in the MCP tool input schema.'},
            'from_claim': {'type': 'string', 'description': "Bound from the signed-in caller's token claim."},
            'embed': {'type': 'boolean', 'description': 'Present, true, when the text is embedded before it is '
                                                        'bound (semantic search, experimental).'},
        },
    },
    'QueryStep': {
        'type': 'object', 'required': ['name', 'sql'],
        'description': 'One statement of a query with steps (ADR 0040, experimental): all run in order in one '
                       'transaction, committed only if every step succeeds.',
        'properties': {
            'name': {'type': 'string', 'description': 'Unique in the version; later steps use its row as :name.col.'},
            'sql': {'type': 'string', 'description': 'One statement. :param, :step.column, :item.field.'},
            'returns': {'type': 'string', 'enum': ['one', 'many', 'none'], 'default': 'many',
                        'description': 'How many rows it must give back - another number rolls the call back with '
                                       'step_rows. A step whose row a later step uses is one.'},
            'for_each': {'type': 'string', 'description': 'A list-of-objects parameter: the step runs once per item.'},
            'as': {'type': 'string', 'description': "The item's name in the SQL (:contact.kind); for_each's own name "
                                                    'by default.'},
            'max_affected_rows': {'type': 'integer', 'minimum': 1,
                                  'description': 'The most rows the step may change - all its items together - '
                                                 'else too_many_rows_affected.'},
        },
    },
    'QueryVersion': {
        'type': 'object',
        'required': ['version', 'status', 'uuid', 'author', 'description', 'tags', 'query_type', 'sql', 'mongo',
                     'connection_name', 'parameters', 'placeholders', 'cache_ttl', 'mask', 'mcp',
                     'record_parameters', 'created_at', 'last_modified_at'],
        'properties': {
            'version': {'type': 'integer'},
            'status': {'type': 'string', 'enum': ['published', 'draft', 'previous'],
                       'description': 'published: served now; draft: run only by an administrator (never '
                                      'published, newer than the published version, or nothing is published); '
                                      'previous: served once, still runnable with ?version='},
            'uuid': _NULLABLE_STRING,
            'author': _NULLABLE_STRING,
            'description': {'type': 'string'},
            'tags': {'type': 'array', 'items': {'type': 'string'}},
            'query_type': {'type': 'string', 'enum': ['sql', 'mongo']},
            'sql': _NULLABLE_STRING,
            'steps': {'type': 'array', 'items': _ref('QueryStep'), 'nullable': True,
                      'description': 'A query with steps (ADR 0040, experimental): its statements, in place of sql.'},
            'result': {'type': 'string', 'nullable': True,
                       'description': 'With steps: the step whose rows a call answers with.'},
            'mongo': {'type': 'object', 'nullable': True, 'additionalProperties': True},
            'connection_name': _NULLABLE_STRING,
            'parameters': {'type': 'object', 'additionalProperties': _ref('ParameterRule')},
            'placeholders': {'type': 'array', 'items': {'type': 'string'},
                             'description': 'Every parameter the query uses, in order of first use.'},
            'cache_ttl': {'type': 'integer', 'nullable': True},
            'columns': {'type': 'object', 'additionalProperties': {'type': 'string'},
                        'description': 'What its result columns mean, by name - in its MCP tool\'s output schema.'},
            'column_types': _COLUMN_TYPES,
            'result_columns': _RESULT_COLUMNS,
            'agent_writes': {'type': 'string', 'enum': ['approval', 'insert'], 'nullable': True,
                             'description': 'An AI agent may write through it over MCP: approval - each call '
                                            'approved by a person; insert - an INSERT, without one (ADR 0008).'},
            'max_affected_rows': {'type': 'integer', 'nullable': True,
                                  'description': 'The most rows one agent write may change; more, and it is rolled '
                                                 'back.'},
            'mask': {'type': 'array', 'items': _ref('MaskRule'),
                     'description': 'Column-masking rules applied to this query\'s result for every caller (ADR 0005), '
                                    'unioned with any the caller\'s key has.'},
            'mcp': {'type': 'boolean', 'description': 'Whether this version is exposed as an MCP tool (default true).'},
            'record_parameters': {'type': 'boolean',
                                  'description': "Whether run history keeps each run's parameter values (default "
                                                 'false: a value may be personal data).'},
            'keyset': _KEYSET,
            **_QUERY_LIMITS,
            **_LIFECYCLE,
            'created_at': _NULLABLE_STRING,
            'last_modified_at': _NULLABLE_STRING,
            'run_count': {'type': 'integer', 'description': "Runs of this version stored in history - in a "
                                                            "query's detail only."},
        },
    },
    'QuerySummary': {
        'type': 'object',
        'required': ['name', 'description', 'query_type', 'connection_name', 'collection', 'tags',
                     'published_version', 'latest_version', 'has_draft', 'version_count', 'example', 'endpoint',
                     'updated_at', 'created_at', 'last_used_at', 'cache_ttl'],
        'properties': {
            'name': {'type': 'string'},
            'description': {'type': 'string', 'description': "The published version's, or the newest draft's."},
            'query_type': {'type': 'string', 'enum': ['sql', 'mongo']},
            'connection_name': _NULLABLE_STRING,
            'collection': _NULLABLE_STRING,
            'tags': {'type': 'array', 'items': {'type': 'string'}},
            'published_version': {'type': 'integer', 'nullable': True},
            'latest_version': {'type': 'integer'},
            'has_draft': {'type': 'boolean'},
            'version_count': {'type': 'integer'},
            'example': {'type': 'boolean'},
            'endpoint': {'type': 'string', 'description': 'Where the published version is served, e.g. /q/name.'},
            'updated_at': _NULLABLE_STRING,
            'created_at': {'type': 'string', 'nullable': True, 'description': 'When its first version was saved.'},
            'last_used_at': {'type': 'string', 'nullable': True,
                             'description': 'Its newest stored run, of any version; null if it never ran.'},
            'cache_ttl': {'type': 'integer', 'nullable': True,
                          'description': "The published version's (or newest draft's) response cache TTL, "
                                         'in seconds.'},
        },
    },
    'Query': {
        'allOf': [_ref('QuerySummary'), {
            'type': 'object', 'required': ['versions', 'lifecycle'],
            'properties': {
                'versions': {'type': 'array', 'items': _ref('QueryVersion')},
                'lifecycle': {
                    'type': 'object', 'nullable': True,
                    'description': 'Null unless the published version is deprecated: its lifecycle, and who still '
                                   'calls it - who to tell before the sunset.',
                    'properties': {**_LIFECYCLE, 'callers': {
                        'type': 'array', 'items': {'type': 'string'},
                        'description': 'The callers that ran it in the last 7 days.'}}},
                'plan_check': {'allOf': [_ref('QueryPlanCheck')],
                               'description': 'Only in the answer that published a version (experimental): its plan, '
                                              'checked as POST .../plan does. Absent when it was not checked - '
                                              'QUERYAPIGATE_PLAN_CHECK_ON_PUBLISH is off, or it is not SQL that '
                                              'reads on PostgreSQL or MySQL. A warning: the version is published.'},
            },
        }],
    },
    'QueryList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('QuerySummary')}},
    },
    'QueryVersionInput': {
        'type': 'object', 'required': ['description'],
        'properties': {
            'description': {'type': 'string'},
            'author': {'type': 'string', 'description': "Defaults to the calling key's name."},
            'tags': {'type': 'array', 'items': {'type': 'string'}},
            'query_type': {'type': 'string', 'enum': ['sql', 'mongo'], 'default': 'sql'},
            'sql': {'type': 'string', 'description': "Required for query_type 'sql', unless it has steps."},
            'steps': {'type': 'array', 'items': _ref('QueryStep'), 'minItems': 1, 'maxItems': 16,
                      'description': 'In place of sql (ADR 0040, experimental): up to 16 statements on '
                                     'connection_name, run in order in one transaction. Not with cache_ttl or '
                                     'keyset.'},
            'result': {'type': 'string', 'description': 'With steps: the step whose rows a call answers with (the '
                                                       'last by default).'},
            'connection_name': {'type': 'string'},
            'parameters': {'type': 'object', 'additionalProperties': _ref('ParameterRule')},
            'cache_ttl': {'type': 'integer', 'nullable': True},
            'columns': {'type': 'object', 'additionalProperties': {'type': 'string'},
                        'description': 'What each result column means, by name: {"amt": "Net revenue in EUR"}.'},
            'column_types': _COLUMN_TYPES,
            'agent_writes': {'type': 'string', 'enum': ['approval', 'insert'], 'nullable': True,
                             'description': 'Let AI agents write through it over MCP (ADR 0008): approval, or insert '
                                            '(a single INSERT, no approval). Only an INSERT, UPDATE or DELETE.'},
            'max_affected_rows': {'type': 'integer', 'minimum': 1,
                                  'description': 'With agent_writes: the most rows one agent write may change '
                                                 '(default 1).'},
            'mask': {'type': 'array', 'items': _ref('MaskRule'), 'nullable': True,
                     'description': 'Column-masking rules for this query\'s result, applied to every caller '
                                    '(ADR 0005).'},
            'mcp': {'type': 'boolean', 'default': True,
                    'description': 'Expose this query as an MCP tool (default true). Toggle later with PATCH on the '
                                   'version.'},
            'record_parameters': {'type': 'boolean', 'default': False,
                                  'description': "Keep each run's parameter values in run history (default false: a "
                                                 'value may be personal data). Toggle later with PATCH on the '
                                                 'version.'},
            'keyset': _KEYSET,
            **_QUERY_LIMITS,
            **_LIFECYCLE,
            'mongo_collection': {'type': 'string'}, 'mongo_filter': {'type': 'object'},
            'mongo_projection': {'type': 'object'}, 'mongo_sort': {'type': 'object'},
            'publish': {'type': 'boolean', 'default': False,
                        'description': 'Publish the new version at once instead of keeping it as a draft.'},
        },
    },
    'QueryCreateInput': {
        'allOf': [_ref('QueryVersionInput'), {
            'type': 'object', 'required': ['name'],
            'properties': {'name': {'type': 'string'}, 'collection': _NULLABLE_STRING},
        }],
    },
    'ValidationResult': {
        'type': 'object', 'required': ['valid', 'errors', 'placeholders', 'tables'],
        'properties': {
            'valid': {'type': 'boolean'},
            'errors': {'type': 'array', 'items': {
                'type': 'object', 'required': ['message'],
                'properties': {'message': {'type': 'string'}, 'field': {'type': 'string'},
                               'parameters': {'type': 'object', 'additionalProperties': {'type': 'string'}}}}},
            'placeholders': {'type': 'array', 'items': {'type': 'string'}},
            'tables': {'type': 'array', 'items': {'type': 'string'}},
            'result_columns': _RESULT_COLUMNS,
            'changes': _CHANGES,
        },
    },
    'HistoryEntry': {
        'type': 'object', 'required': ['query', 'version', 'kind', 'executed_at'],
        'additionalProperties': True,
        'properties': {
            'query': {'type': 'string', 'nullable': True, 'description': 'The saved query; null for ad-hoc SQL.'},
            'version': {'type': 'integer', 'nullable': True},
            'kind': {'type': 'string', 'enum': ['saved', 'adhoc'],
                     'description': 'A saved query run, or ad-hoc SQL (/execute_sql, /execute_mongo, MCP '
                                    'execute_sql).'},
            'transport': {'type': 'string', 'enum': ['rest', 'mcp', 'export'],
                          'description': 'The front door it came through; export: written to a destination.'},
            'destination': {'type': 'string', 'description': 'Export runs: the destination written to.'},
            'object': {'type': 'string', 'nullable': True,
                       'description': 'Export runs: the object or file written (null when an empty run wrote none).'},
            'bytes': {'type': 'integer', 'nullable': True, 'description': 'Export runs to a local folder: its size.'},
            'run_id': {'type': 'string', 'description': 'Export runs: the {run} in the object path.'},
            'sql': {'type': 'string', 'description': "Ad-hoc only, unless QUERYAPIGATE_HISTORY_ADHOC_SQL says 'hash' "
                                                     "or 'none'; at most 4000 characters (sql_truncated)."},
            'sql_sha256': {'type': 'string', 'description': "Ad-hoc only, with QUERYAPIGATE_HISTORY_ADHOC_SQL=hash."},
            'params': {'type': 'array', 'items': {'type': 'string'},
                       'description': "Ad-hoc only: the parameters' names - never their values."},
            'parameters': {'type': 'object', 'additionalProperties': True,
                           'description': "A saved query's run, when its version keeps them (record_parameters): "
                                          'each parameter as it was bound, text cut at 200 characters and a list at '
                                          '20 items. Absent otherwise.'},
            'executed_at': {'type': 'string'},
            'status': {'type': 'string', 'enum': ['success', 'error']},
            'connection_name': {'type': 'string'}, 'key_name': {'type': 'string', 'nullable': True},
            'request_id': {'type': 'string', 'nullable': True}, 'rows': {'type': 'integer', 'nullable': True},
            'trace_id': {'type': 'string', 'description': 'With tracing on: the trace this run was part of.'},
            'duration_ms': {'type': 'number', 'nullable': True}, 'error': {'type': 'string', 'nullable': True},
            'code': {'type': 'string', 'description': "A failed run's error code (API.md, Errors), from 0.13 on."},
            'steps': {'type': 'array', 'description': 'A query with steps (ADR 0040): each step, the rows it gave or '
                                                      'changed, and its milliseconds.',
                      'items': {'type': 'object', 'required': ['name', 'rows', 'ms'],
                                'properties': {'name': {'type': 'string'}, 'rows': {'type': 'integer'},
                                               'ms': {'type': 'number'}}}},
            'step': {'type': 'string', 'description': 'A failed run of a query with steps: the step that failed.'},
            'item': {'type': 'integer', 'description': "...and the for_each item, when its items ran one by one."},
        },
    },
    'Alert': {
        'type': 'object', 'required': ['id', 'severity', 'kind', 'title', 'detail', 'since', 'target'],
        'properties': {
            'id': {'type': 'string', 'description': 'Stable while the condition holds: kind and subject.'},
            'severity': {'type': 'string', 'enum': ['critical', 'warning', 'info']},
            'kind': {'type': 'string', 'enum': list(_ALERT_KINDS)},
            'title': {'type': 'string'}, 'detail': {'type': 'string'},
            'since': {'type': 'string', 'nullable': True,
                      'description': 'When the condition began or will begin, where known (server time).'},
            'target': {'type': 'object', 'nullable': True, 'required': ['type', 'name'], 'properties': {
                'type': {'type': 'string', 'enum': ['key', 'query', 'connection', 'settings', 'export', 'agent',
                                                    'approvals', 'audit', 'webhook']},
                'name': {'type': 'string'}}},
        },
    },
    'PostureCheck': {
        'type': 'object', 'required': ['id', 'title', 'severity', 'status', 'summary', 'fix', 'items', 'scope'],
        'properties': {
            'id': {'type': 'string', 'description': 'Stable: what is checked (e.g. pii_masked, keys_expire).'},
            'title': {'type': 'string', 'description': 'What a pass means, e.g. "API keys expire".'},
            'severity': {'type': 'string', 'enum': ['critical', 'high', 'medium', 'low']},
            'status': {'type': 'string', 'enum': ['pass', 'fail', 'manual'],
                       'description': 'manual: only its operator can check it, e.g. what a database account may do.'},
            'summary': {'type': 'string'},
            'fix': {'type': 'string', 'nullable': True,
                    'description': 'What to change - for a fail or a manual check.'},
            'items': {'type': 'array', 'items': {
                'type': 'object', 'required': ['name', 'type', 'note'], 'properties': {
                    'name': {'type': 'string'},
                    'type': {'type': 'string', 'enum': ['key', 'role', 'query', 'connection', 'admin', 'setting']},
                    'note': {'type': 'string', 'nullable': True}}},
                'description': 'What the check found.'},
            'scope': {'type': 'string', 'enum': ['workspace', 'server'],
                      'description': "server: the server's own settings and administrators - shown to a server-wide "
                                     'role only.'},
        },
    },
    'SecurityPosture': {
        'type': 'object', 'required': ['score', 'grade', 'counts', 'checks', 'checked_at'],
        'properties': {
            'score': {'type': 'integer', 'minimum': 0, 'maximum': 100,
                      'description': '100, less each failed check by its severity: critical 40, high 15, medium 7, '
                                     'low 3.'},
            'grade': {'type': 'string', 'enum': ['A', 'B', 'C', 'D', 'F']},
            'counts': {'type': 'object', 'required': ['fail', 'manual', 'pass'], 'properties': {
                'fail': {'type': 'integer'}, 'manual': {'type': 'integer'}, 'pass': {'type': 'integer'}}},
            'checks': {'type': 'array', 'items': _ref('PostureCheck'),
                       'description': 'Failed first, then manual, then passed; most severe first within each.'},
            'checked_at': {'type': 'string'},
        },
    },
    'WriteRequest': {
        'type': 'object',
        'required': ['id', 'query', 'version', 'caller', 'status', 'created_at', 'expires_at', 'mode', 'connection',
                     'sql', 'steps', 'arguments', 'max_affected_rows', 'decided_by', 'decided_via', 'decided_at',
                     'reason', 'result'],
        'properties': {
            'id': {'type': 'string'}, 'query': {'type': 'string'}, 'version': {'type': 'integer'},
            'caller': {'type': 'string', 'description': 'The agent: an API key, or jwt:<user>.'},
            'status': {'type': 'string', 'enum': ['pending', 'approved', 'running', 'done', 'failed', 'rejected',
                                                  'expired']},
            'created_at': {'type': 'string'},
            'expires_at': {'type': 'string', 'description': 'Approve by then - and, once approved, run by then.'},
            'mode': {'type': 'string', 'enum': ['approval', 'insert']},
            'connection': {'type': 'string'},
            'sql': {'type': 'string', 'nullable': True, 'description': 'The statement - null for a query with steps.'},
            'steps': {'type': 'array', 'items': _ref('QueryStep'), 'nullable': True,
                      'description': 'A query with steps (ADR 0040): every step, in one transaction, each writing '
                                     'one with the max_affected_rows it is held to. Null for one statement.'},
            'arguments': {'type': 'object', 'additionalProperties': True,
                          'description': 'Exactly what it runs with - an approval is for these alone.'},
            'max_affected_rows': {'type': 'integer', 'nullable': True,
                                  'description': "The statement's ceiling - null with steps, which have their own."},
            'decided_by': _NULLABLE_STRING, 'decided_via': _NULLABLE_STRING, 'decided_at': _NULLABLE_STRING,
            'reason': _NULLABLE_STRING,
            'result': {'type': 'object', 'nullable': True, 'additionalProperties': True,
                       'description': 'done: rows_affected and any RETURNING rows; failed: error and code.'},
        },
    },
    'WriteRequestList': {
        'type': 'object', 'required': ['items', 'next_cursor', 'counts'],
        'properties': {'items': {'type': 'array', 'items': _ref('WriteRequest')},
                       'next_cursor': {'type': 'string', 'nullable': True,
                                       'description': 'Send as cursor for the next page; null on the last.'},
                       'counts': {'type': 'object', 'additionalProperties': {'type': 'integer'},
                                  'description': "How many of the workspace's requests (kept 30 days) are in each "
                                                 'status, whatever the status filter: pending, approved, running, '
                                                 'done, failed, rejected, expired.'}},
    },
    'EncryptionKeys': {
        'type': 'object', 'required': ['keys', 'values', 'by_key', 'under_old_keys', 'undecryptable'],
        'description': 'The passwords stored encrypted, by the key in QUERYAPIGATE_ENCRYPTION_KEY each is under '
                       '(ADR 0009).',
        'properties': {
            'keys': {'type': 'integer', 'description': 'How many keys QUERYAPIGATE_ENCRYPTION_KEY lists.'},
            'values': {'type': 'integer',
                       'description': "Encrypted secrets stored - connections' and destinations' passwords, CDC "
                                      "sources' signing secrets."},
            'by_key': {'type': 'array', 'items': {'type': 'integer'},
                       'description': 'How many are under each listed key, in order: the first encrypts.'},
            'under_old_keys': {'type': 'integer', 'description': 'How many are under a key other than the first.'},
            'undecryptable': {'type': 'array', 'description': 'What no listed key decrypts.', 'items': {
                'type': 'object', 'required': ['type', 'name'],
                'properties': {'type': {'type': 'string', 'enum': ['connection', 'destination', 'CDC source']},
                               'name': {'type': 'string'},
                               'workspace': {'type': 'string',
                                             'description': 'Its workspace - left out in `default`.'}}}},
            'rekeyed': {'type': 'integer', 'description': 'How many were re-encrypted under the first key (not with '
                                                          '`check`).'},
        },
    },
    'Forgotten': {
        'type': 'object', 'required': ['runs', 'events', 'usage_periods'],
        'properties': {'runs': {'type': 'integer', 'description': 'Runs deleted (or that would be, with dry_run).'},
                       'events': {'type': 'integer', 'description': 'Events deleted from the event log.'},
                       'usage_periods': {'type': 'integer', 'description': 'Days and months of usage counts deleted.'},
                       'jobs': {'type': 'integer', 'description': 'Async jobs deleted, with their parameters and '
                                                                  'results (ADR 0035).'},
                       'caller_hours': {'type': 'integer', 'description': "Hours of the caller's runs counted by "
                                                                          'caller for the Metrics tab. The queries\' '
                                                                          'own totals name no one and stay.'}},
    },
    'ConfigFile': {
        'type': 'object', 'required': ['format', 'format_version'],
        'description': "A server's configuration (ADR 0014): `format: queryapigate-config`, `format_version: 1`, and "
                       'any of connections, destinations, queries, roles, api_keys (each a list of objects with '
                       "this API's fields), descriptions (by connection) and exports.",
        'properties': {'format': {'type': 'string', 'enum': ['queryapigate-config']},
                       'format_version': {'type': 'integer', 'enum': [1]}},
    },
    'ConfigChange': {
        'type': 'object', 'required': ['kind', 'name', 'action', 'fields', 'notes'],
        'properties': {
            'kind': {'type': 'string', 'enum': ['connections', 'destinations', 'queries', 'roles', 'api_keys',
                                                'descriptions', 'exports']},
            'name': {'type': 'string'},
            'action': {'type': 'string', 'enum': ['create', 'update', 'delete']},
            'fields': {'type': 'object', 'description': 'Each field that changes: {"from": ..., "to": ...}. A stored '
                                                        'password shows as <stored secret>, a key\'s secret as '
                                                        '<changed>.',
                       'additionalProperties': {'type': 'object', 'properties': {'from': {}, 'to': {}}}},
            'notes': {'type': 'array', 'items': {'type': 'string'}},
        },
    },
    'ConfigDiff': {
        'type': 'object', 'required': ['changes', 'not_in_file'],
        'properties': {
            'changes': {'type': 'array', 'items': _ref('ConfigChange')},
            'not_in_file': {'type': 'array', 'description': 'What the server has, of the kinds the file has, and the '
                                                            'file does not: left alone.',
                            'items': {'type': 'object', 'required': ['kind', 'name'],
                                      'properties': {'kind': {'type': 'string'}, 'name': {'type': 'string'}}}},
        },
    },
    'ConfigManaged': {
        'type': 'object', 'required': ['locked', 'items'],
        'properties': {
            'locked': {'type': 'boolean', 'description': 'QUERYAPIGATE_CONFIG_LOCKED is on.'},
            'items': {'type': 'array', 'items': {
                'type': 'object', 'required': ['kind', 'name', 'applied_at', 'file_sha256'],
                'properties': {'kind': {'type': 'string'}, 'name': {'type': 'string'},
                               'applied_at': {'type': 'string'},
                               'file_sha256': {'type': 'string', 'description': 'The file that last applied it.'}}}},
        },
    },
    'ConfigApplied': {
        'type': 'object', 'required': ['changes', 'not_in_file', 'applied'],
        'properties': {
            'changes': {'type': 'array', 'items': _ref('ConfigChange')},
            'not_in_file': {'type': 'array', 'items': {'type': 'object'}},
            'applied': {'type': 'boolean', 'description': 'False when nothing needed changing, or for a dry run.'},
            'file_sha256': {'type': 'string', 'description': "The file's hash, as the audit log names it."},
            'already_applied': {'type': 'boolean'},
        },
    },
    'AgentUsage': {
        'type': 'object',
        'required': ['agent', 'calls', 'rows', 'errors', 'masked_calls', 'first_seen', 'last_seen', 'connections',
                     'queries', 'adhoc_calls', 'refusals', 'top_statements', 'writes'],
        'properties': {
            'agent': {'type': 'string', 'description': 'The caller on the MCP server: a key name, or jwt:<user>.'},
            'calls': {'type': 'integer'}, 'rows': {'type': 'integer', 'description': 'Rows returned, all calls.'},
            'errors': {'type': 'integer', 'description': 'Calls that failed or were refused.'},
            'masked_calls': {'type': 'integer', 'description': 'Calls whose result masking changed.'},
            'first_seen': _NULLABLE_STRING, 'last_seen': _NULLABLE_STRING,
            'connections': {'type': 'array', 'items': {'type': 'string'}},
            'queries': {'type': 'object', 'additionalProperties': {'type': 'integer'},
                        'description': 'Saved queries run, with how many times, most first.'},
            'adhoc_calls': {'type': 'integer', 'description': 'execute_sql calls.'},
            'refusals': {'type': 'object', 'additionalProperties': {'type': 'integer'},
                         'description': 'Failures by error code, most first - table_not_allowed, '
                                        'mask_unresolvable, read_only, ...'},
            'top_statements': {'type': 'array', 'items': {
                'type': 'object', 'required': ['sql', 'sql_sha256', 'count', 'rows', 'errors'],
                'properties': {'sql': _NULLABLE_STRING, 'sql_sha256': _NULLABLE_STRING,
                               'count': {'type': 'integer'}, 'rows': {'type': 'integer'},
                               'errors': {'type': 'integer'}}},
                'description': 'Its most frequent ad-hoc statements - by text, or by hash when history keeps only '
                               'a hash.'},
            'writes': {'type': 'object', 'additionalProperties': {'type': 'integer'},
                       'description': 'Its write requests (ADR 0008) by how they ended: pending, approved, done, '
                                      'failed, rejected, expired.'},
        },
    },
    'AgentUsageList': {
        'type': 'object', 'required': ['since', 'until', 'sample_rate', 'truncated', 'items'],
        'properties': {
            'since': {'type': 'string'}, 'until': {'type': 'string'},
            'sample_rate': {'type': 'number', 'description': 'Below 1, successful runs are a sample of them.'},
            'truncated': {'type': 'boolean', 'description': 'More runs than one summary reads (100,000).'},
            'items': {'type': 'array', 'items': _ref('AgentUsage')},
        },
    },
    'AlertList': {
        'type': 'object', 'required': ['items', 'checked_at'],
        'properties': {'items': {'type': 'array', 'items': _ref('Alert')},
                       'checked_at': {'type': 'string', 'description': 'Server time the checks ran.'}},
    },
    'Instance': {
        'type': 'object',
        'required': ['id', 'host', 'pid', 'role', 'version', 'shared_limits', 'started_at', 'last_seen', 'this',
                     'cache'],
        'properties': {
            'id': {'type': 'string'}, 'host': {'type': 'string'}, 'pid': {'type': 'integer'},
            'role': {'type': 'string', 'enum': ['serve', 'mcp', 'events']},
            'version': {'type': 'string'},
            'shared_limits': {'type': 'boolean',
                              'description': 'Whether it counts rate limits in Redis (QUERYAPIGATE_REDIS_URL).'},
            'started_at': {'type': 'string'},
            'last_seen': {'type': 'string', 'description': 'Refreshed at most every 30 seconds while it serves.'},
            'this': {'type': 'boolean', 'description': 'The process answering this request.'},
            'cache': {
                'type': 'object', 'nullable': True, 'required': ['url', 'server'],
                'description': 'The Redis-compatible server it keeps its response cache and rate limits in '
                               '(QUERYAPIGATE_REDIS_URL), as it started; null: in its own memory - or an instance '
                               'started before schema 25, until it restarts.',
                'properties': {
                    'url': {'type': 'string', 'description': 'The URL, its password redacted.'},
                    'server': {'type': 'string', 'nullable': True,
                               'description': 'What the server said it is ("Valkey 8.1.12"); null: it didn\'t answer.'},
                },
            },
        },
    },
    'InstanceList': {
        'type': 'object', 'required': ['items', 'problems'],
        'properties': {
            'items': {'type': 'array', 'items': _ref('Instance')},
            'problems': {'type': 'array', 'items': {
                'type': 'object', 'required': ['kind', 'message'],
                'properties': {'kind': {'type': 'string', 'enum': ['instances_not_shared',
                                                                   'instances_cache_differs',
                                                                   'instances_versions_differ']},
                               'message': {'type': 'string'}}}},
        },
    },
    'QueryStats': {
        'type': 'object',
        'required': ['query', 'version', 'runs', 'errors', 'avg_duration_ms', 'max_duration_ms', 'avg_rows', 'since',
                     'last_run_at', 'days', 'last_24_hours', 'keep_days'],
        'description': "A saved query's figures from every run counted, by the hour - not from history, which keeps "
                       "each version's newest runs (QUERYAPIGATE_HISTORY_LIMIT) or a sample of them.",
        'properties': {
            'query': {'type': 'string'},
            'version': {'type': 'integer', 'nullable': True, 'description': 'Null: every version together.'},
            'runs': {'type': 'integer', 'description': 'Runs counted since `since`.'},
            'errors': {'type': 'integer', 'description': 'Of those, the runs that failed.'},
            'avg_duration_ms': {'type': 'number', 'nullable': True},
            'max_duration_ms': {'type': 'number', 'nullable': True},
            'avg_rows': {'type': 'number', 'nullable': True, 'description': 'Rows per successful run.'},
            'since': {'type': 'string', 'nullable': True,
                      'description': 'The first hour counted: when the query first ran, the upgrade to 0.55, or '
                                     '`keep_days` ago.'},
            'last_run_at': {'type': 'string', 'nullable': True},
            'days': {'type': 'array', 'description': "Runs and errors per day, in the server's time zone - the days "
                                                     'with runs, oldest first.',
                     'items': {'type': 'object', 'required': ['date', 'runs', 'errors'],
                               'properties': {'date': {'type': 'string', 'format': 'date'},
                                              'runs': {'type': 'integer'}, 'errors': {'type': 'integer'}}}},
            'last_24_hours': {'type': 'object', 'required': ['runs', 'errors'],
                              'description': 'This hour and the 23 before it.',
                              'properties': {'runs': {'type': 'integer'}, 'errors': {'type': 'integer'}}},
            'keep_days': {'type': 'integer', 'description': 'How long counts are kept.'},
        },
    },
    'QueryMetrics': {
        'type': 'object',
        'required': ['query', 'version', 'window', 'step', 'from', 'to', 'detail_since', 'last_run_at', 'summary',
                     'series', 'versions', 'callers', 'other_callers', 'sources'],
        'description': "A saved query's figures over a window, from every run counted by the hour (runcounts.py): "
                       'availability, latency percentiles, activity by version, callers and the doors runs came '
                       "through. Times are in the server's time zone.",
        'properties': {
            'query': {'type': 'string'},
            'version': {'type': 'integer', 'nullable': True, 'description': 'Null: every version together.'},
            'window': {'type': 'string', 'enum': ['24h', '7d', '30d', '90d', 'custom'],
                       'description': '`custom`: the range `from` and `to` asked for.'},
            'step': {'type': 'string', 'enum': ['hour', 'day'],
                     'description': 'An hour a point for 24h, 7d and a custom range up to 7 days; a day for 30d, '
                                    '90d and a longer range.'},
            'from': {'type': 'string', 'description': 'Where the figures start, on the server\'s clock.'},
            'to': {'type': 'string', 'description': 'Where they end: now, or a custom range\'s end (not included).'},
            'detail_since': {'type': 'string', 'nullable': True,
                             'description': 'The first hour with latency and caller detail: hours before it (counted '
                                            'before the upgrade to schema 24) have totals only.'},
            'last_run_at': {'type': 'string', 'nullable': True},
            'summary': _ref('QueryMetricsPoint'),
            'series': {'type': 'array', 'items': _ref('QueryMetricsSlot'),
                       'description': 'Every hour or day of the window, oldest first - with no runs as well.'},
            'versions': {'type': 'array', 'description': "Runs per point of each version that ran - newest version "
                                                         'first; only with every version.',
                         'items': {'type': 'object', 'required': ['version', 'runs'],
                                   'properties': {'version': {'type': 'integer'},
                                                  'runs': {'type': 'array', 'items': {'type': 'integer'}}}}},
            'callers': {'type': 'array', 'description': 'The 20 callers with the most runs, most first.',
                        'items': {'type': 'object',
                                  'required': ['caller', 'runs', 'errors', 'avg_ms', 'avg_rows', 'last_run_at'],
                                  'properties': {'caller': {'type': 'string', 'nullable': True,
                                                            'description': 'A key, or jwt:<subject>; null: no caller '
                                                                           '(open access).'},
                                                 'runs': {'type': 'integer'}, 'errors': {'type': 'integer'},
                                                 'avg_ms': {'type': 'number', 'nullable': True},
                                                 'avg_rows': {'type': 'number', 'nullable': True},
                                                 'last_run_at': {'type': 'string', 'nullable': True}}}},
            'other_callers': {'type': 'object', 'required': ['callers', 'runs'],
                              'description': 'The callers past the first 20, together.',
                              'properties': {'callers': {'type': 'integer'}, 'runs': {'type': 'integer'}}},
            'sources': {'type': 'array', 'description': 'Runs by the door they came through, most first.',
                        'items': {'type': 'object', 'required': ['source', 'runs', 'errors', 'avg_ms'],
                                  'properties': {'source': {'type': 'string',
                                                            'enum': ['rest', 'mcp', 'export', 'dataplane']},
                                                 'runs': {'type': 'integer'}, 'errors': {'type': 'integer'},
                                                 'avg_ms': {'type': 'number', 'nullable': True}}}},
        },
    },
    'RunMetrics': {
        'type': 'object',
        'required': ['window', 'step', 'from', 'to', 'detail_since', 'last_run_at', 'summary', 'series', 'queries',
                     'other_queries', 'callers', 'other_callers', 'sources'],
        'description': "Every saved query of the workspace together over a window, from every run counted by the hour "
                       "(runcounts.py): as `QueryMetrics` has them for one query, with runs by query in place of runs "
                       "by version. Times are in the server's time zone.",
        'properties': {
            'window': {'type': 'string', 'enum': ['24h', '7d', '30d', '90d', 'custom'],
                       'description': '`custom`: the range `from` and `to` asked for.'},
            'step': {'type': 'string', 'enum': ['hour', 'day'],
                     'description': 'An hour a point for 24h, 7d and a custom range up to 7 days; a day for 30d, '
                                    '90d and a longer range.'},
            'from': {'type': 'string', 'description': 'Where the figures start, on the server\'s clock.'},
            'to': {'type': 'string', 'description': 'Where they end: now, or a custom range\'s end (not included).'},
            'detail_since': {'type': 'string', 'nullable': True,
                             'description': 'The first hour with latency and caller detail.'},
            'last_run_at': {'type': 'string', 'nullable': True},
            'summary': _ref('QueryMetricsPoint'),
            'series': {'type': 'array', 'items': _ref('QueryMetricsSlot'),
                       'description': 'Every hour or day of the window, oldest first - with no runs as well.'},
            'queries': {'type': 'array', 'description': 'The 100 queries with the most runs, most first, each with '
                                                        'its figures over the window.',
                        'items': {'allOf': [_ref('QueryMetricsPoint'), {
                            'type': 'object', 'required': ['query', 'last_run_at'],
                            'properties': {'query': {'type': 'string'},
                                           'last_run_at': {'type': 'string', 'nullable': True}}}]}},
            'other_queries': {'type': 'object', 'required': ['queries', 'runs'],
                              'description': 'The queries past the first 100, together.',
                              'properties': {'queries': {'type': 'integer'}, 'runs': {'type': 'integer'}}},
            'callers': {'type': 'array', 'description': 'The 20 callers with the most runs, most first.',
                        'items': {'type': 'object',
                                  'required': ['caller', 'runs', 'errors', 'avg_ms', 'avg_rows', 'last_run_at'],
                                  'properties': {'caller': {'type': 'string', 'nullable': True},
                                                 'runs': {'type': 'integer'}, 'errors': {'type': 'integer'},
                                                 'avg_ms': {'type': 'number', 'nullable': True},
                                                 'avg_rows': {'type': 'number', 'nullable': True},
                                                 'last_run_at': {'type': 'string', 'nullable': True}}}},
            'other_callers': {'type': 'object', 'required': ['callers', 'runs'],
                              'properties': {'callers': {'type': 'integer'}, 'runs': {'type': 'integer'}}},
            'sources': {'type': 'array', 'description': 'Runs by the door they came through, most first.',
                        'items': {'type': 'object', 'required': ['source', 'runs', 'errors', 'avg_ms'],
                                  'properties': {'source': {'type': 'string',
                                                            'enum': ['rest', 'mcp', 'export', 'dataplane']},
                                                 'runs': {'type': 'integer'}, 'errors': {'type': 'integer'},
                                                 'avg_ms': {'type': 'number', 'nullable': True}}}},
        },
    },
    'QueryMetricsPoint': {
        'type': 'object',
        'required': ['runs', 'errors', 'availability', 'avg_ms', 'max_ms', 'p50', 'p75', 'p90', 'p95', 'p99',
                     'avg_rows', 'rows'],
        'description': 'Figures for a window. Percentiles are read from latency buckets - within a '
                       'quarter of the true value - and never above `max_ms`.',
        'properties': {
            'runs': {'type': 'integer'}, 'errors': {'type': 'integer'},
            'availability': {'type': 'number', 'nullable': True,
                             'description': 'The share of runs that succeeded, in percent; null with no runs.'},
            'avg_ms': {'type': 'number', 'nullable': True}, 'max_ms': {'type': 'number', 'nullable': True},
            'p50': {'type': 'number', 'nullable': True}, 'p75': {'type': 'number', 'nullable': True},
            'p90': {'type': 'number', 'nullable': True}, 'p95': {'type': 'number', 'nullable': True},
            'p99': {'type': 'number', 'nullable': True},
            'avg_rows': {'type': 'number', 'nullable': True, 'description': 'Rows per successful run.'},
            'rows': {'type': 'integer', 'description': 'Rows returned in all.'},
        },
    },
    'QueryMetricsSlot': {
        'type': 'object',
        'required': ['at', 'runs', 'errors', 'availability', 'avg_ms', 'max_ms', 'p50', 'p75', 'p90', 'p95', 'p99',
                     'avg_rows', 'rows'],
        'description': "One hour or day of a window: its start, on the server's clock, and its figures as "
                       '`QueryMetricsPoint` has them.',
        'properties': {
            'at': {'type': 'string', 'description': "The hour's or day's start, `YYYY-MM-DD HH:MM:SS`."},
            'runs': {'type': 'integer'}, 'errors': {'type': 'integer'},
            'availability': {'type': 'number', 'nullable': True,
                             'description': 'The share of runs that succeeded, in percent; null with no runs.'},
            'avg_ms': {'type': 'number', 'nullable': True}, 'max_ms': {'type': 'number', 'nullable': True},
            'p50': {'type': 'number', 'nullable': True}, 'p75': {'type': 'number', 'nullable': True},
            'p90': {'type': 'number', 'nullable': True}, 'p95': {'type': 'number', 'nullable': True},
            'p99': {'type': 'number', 'nullable': True},
            'avg_rows': {'type': 'number', 'nullable': True, 'description': 'Rows per successful run.'},
            'rows': {'type': 'integer', 'description': 'Rows returned in all.'},
        },
    },
    'HistoryPage': {
        'type': 'object', 'required': ['items', 'next_cursor'],
        'properties': {'items': {'type': 'array', 'items': _ref('HistoryEntry')},
                       'next_cursor': {'type': 'string', 'nullable': True,
                                       'description': 'Pass as ?cursor= for the next page; null on the last.'}},
    },
    'AuditEntry': {
        'type': 'object', 'required': ['timestamp', 'actor', 'action', 'target', 'changes'],
        'properties': {
            'timestamp': {'type': 'string'}, 'actor': _NULLABLE_STRING, 'action': {'type': 'string'},
            'via': {'type': 'string', 'nullable': True,
                    'enum': ['token', 'sso', 'break-glass', 'open', 'cli', 'startup', None],
                    'description': "How the actor authenticated: a personal admin token, the shared "
                                   "QUERYAPIGATE_API_KEY, an open server, a CLI command or the server's own start-up. "
                                   'Absent on entries written before 0.16.'},
            'target': _NULLABLE_STRING,
            'workspace': {'type': 'string', 'nullable': True,
                          'description': "Where it happened (ADR 0023): a workspace's name, or null for the server's "
                                         'own - its administrators, sign-ins, keys to the store. Absent on entries '
                                         'written before 0.38; part of what the hash chain covers.'},
            'changes': {'nullable': True, 'description': 'For a change, each field as {from, to}; for a create or '
                                                         'delete, the whole record. Never a secret.'},
            'seq': {'type': 'integer', 'nullable': True,
                    'description': 'Its place in the hash chain (ADR 0012): 1, 2, 3 ... with no gaps.'},
            'hash': {'type': 'string', 'nullable': True,
                     'description': 'hmac-sha256:<hex> (QUERYAPIGATE_AUDIT_KEY) or sha256:<hex>, over the previous '
                                    "entry's hash, seq and this entry."},
        },
    },
    'AuditVerify': {
        'type': 'object', 'required': ['intact'],
        'properties': {
            'intact': {'type': 'boolean'},
            'entries': {'type': 'integer'}, 'entries_stored': {'type': 'integer'},
            'first_seq': {'type': 'integer'}, 'last_seq': {'type': 'integer'},
            'keyed': {'type': 'boolean', 'description': 'Whether the chain is signed with QUERYAPIGATE_AUDIT_KEY.'},
            'unchecked_without_key': {'type': 'integer',
                                      'description': 'Keyed entries not checked: no key is set to check them with.'},
            'checked': {'type': 'integer'},
            'break': {'type': 'object', 'description': 'The first entry that does not verify.', 'properties': {
                'seq': {'type': 'integer'}, 'timestamp': {'type': 'string'}, 'action': {'type': 'string'},
                'problem': {'type': 'string', 'enum': ['changed', 'changed_before', 'missing', 'out_of_order',
                                                       'unkeyed_after_keyed']},
                'expected_seq': {'type': 'integer'}}},
        },
    },
    'Me': {
        'type': 'object',
        'required': ['name', 'role', 'via', 'capabilities', 'data_access', 'workspace', 'server_wide', 'workspaces'],
        'properties': {
            'name': {'type': 'string', 'nullable': True,
                     'description': "The administrator's name; 'admin' for the shared key, null on an open server."},
            'role': {'type': 'string', 'enum': ['owner', 'admin', 'developer', 'auditor'], 'nullable': True,
                     'description': 'Their role in `workspace`: server-wide, or from a membership there; null for an '
                                    'administrator with roles only in other workspaces.'},
            'workspace': {'type': 'string', 'description': 'The workspace this call acts in (ADR 0023).'},
            'server_wide': {'type': 'boolean',
                            'description': 'Whether `role` is server-wide; false when it comes from a membership, '
                                           'which administers that one workspace.'},
            'workspaces': {'type': 'object', 'additionalProperties': ROLE_SCHEMA,
                           'description': 'Their roles in workspaces, by workspace.'},
            'via': {'type': 'string', 'enum': ['token', 'sso', 'break-glass', 'open']},
            'capabilities': {'type': 'array', 'items': {'type': 'string'},
                             'description': 'What the role may do in this API (adminroles.py).'},
            'data_access': {'type': 'boolean', 'description': 'Whether it may run SQL and saved queries.'},
        },
    },
    'Administrator': {
        'type': 'object',
        'required': ['name', 'role', 'email', 'active', 'created_at', 'created_by', 'last_seen_at', 'tokens',
                     'workspaces'],
        'properties': {
            'name': {'type': 'string'},
            'role': {'type': 'string', 'enum': ['owner', 'admin', 'developer', 'auditor'], 'nullable': True,
                     'description': 'Server-wide; null: only the roles their workspace memberships give them.'},
            'workspaces': {'type': 'object', 'additionalProperties': ROLE_SCHEMA,
                           'description': 'Their roles in workspaces, by workspace (ADR 0023).'},
            'email': _NULLABLE_STRING, 'active': {'type': 'boolean'}, 'created_at': {'type': 'string'},
            'created_by': _NULLABLE_STRING,
            'last_seen_at': {'type': 'string', 'nullable': True,
                             'description': 'Last signed in with one of their tokens (to the minute).'},
            'tokens': {'type': 'integer', 'description': 'Tokens they hold, expired ones included.'},
            'sso': {'type': 'object', 'nullable': True, 'required': ['status'], 'properties': {
                'status': {'type': 'string', 'enum': ['pending', 'linked'],
                           'description': 'pending: bound at their next SSO sign-in, by a verified email matching '
                                          'theirs; linked: signs in through SSO, their role from their groups'},
                'issuer': {'type': 'string', 'description': 'linked: the identity provider.'}}},
        },
    },
    'AdministratorList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('Administrator')}},
    },
    'AdministratorInput': {
        'type': 'object',
        'properties': {
            'name': {'type': 'string', 'description': "Create only. Not an API key's name; not 'admin' or 'cli'."},
            'role': {'type': 'string', 'enum': ['owner', 'admin', 'developer', 'auditor'], 'nullable': True,
                     'description': 'Server-wide - required on create; null: roles only in workspaces.'},
            'email': _NULLABLE_STRING,
            'active': {'type': 'boolean', 'description': 'Update only; false stops all their tokens and sessions '
                                                         'at once.'},
            'sso': {'type': 'string', 'enum': ['pending'], 'nullable': True,
                    'description': 'Update only: "pending" binds them at their next SSO sign-in; null unlinks them.'},
        },
    },
    'Workspace': {
        'type': 'object', 'required': ['name', 'description', 'created_at', 'created_by', 'members'],
        'properties': {
            'name': {'type': 'string'}, 'description': _NULLABLE_STRING, 'created_at': {'type': 'string'},
            'created_by': _NULLABLE_STRING,
            'members': {'type': 'integer', 'description': 'Administrators with a role in it.'},
        },
    },
    'WorkspaceList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('Workspace')}},
    },
    'WorkspaceInput': {
        'type': 'object',
        'properties': {
            'name': {'type': 'string', 'description': "Create only: 1-100 letters, digits, '.', '_' or '-'."},
            'description': _NULLABLE_STRING,
        },
    },
    'WorkspaceMember': {
        'type': 'object', 'required': ['admin', 'role', 'created_at', 'added_by'],
        'properties': {'admin': {'type': 'string'}, 'role': ROLE_SCHEMA, 'created_at': {'type': 'string'},
                       'added_by': _NULLABLE_STRING},
    },
    'WorkspaceMemberList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('WorkspaceMember')}},
    },
    'WorkspaceMemberInput': {
        'type': 'object', 'required': ['role'], 'properties': {'role': ROLE_SCHEMA},
    },
    'AdminToken': {
        'type': 'object',
        'required': ['id', 'admin', 'label', 'created_at', 'expires_at', 'expired', 'last_used_at'],
        'properties': {
            'id': {'type': 'string'}, 'admin': {'type': 'string'}, 'label': _NULLABLE_STRING,
            'created_at': {'type': 'string'},
            'expires_at': {'type': 'string', 'nullable': True, 'description': 'Valid through the end of this date.'},
            'expired': {'type': 'boolean'}, 'last_used_at': _NULLABLE_STRING,
        },
    },
    'AdminTokenList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('AdminToken')}},
    },
    'AdminTokenCreated': {
        'allOf': [_ref('AdminToken'), {
            'type': 'object', 'required': ['secret'],
            'properties': {'secret': {'type': 'string',
                                      'description': 'qagadm_... - shown this once; send it as X-API-Key.'}},
        }],
    },
    'AdminTokenInput': {
        'type': 'object',
        'properties': {'label': _NULLABLE_STRING,
                       'expires_at': {'type': 'string', 'nullable': True,
                                      'description': 'YYYY-MM-DD; null or absent for no expiry.'}},
    },
    'Destination': {
        'type': 'object', 'required': ['name', 'url', 'created_at', 'updated_at'],
        'properties': {
            'name': {'type': 'string'},
            'url': {'type': 'string',
                    'description': 'An s3://, gs:// or r2:// prefix, or a local folder (file:///path/), ending in /. '
                                   'Exports write under it and nowhere else.'},
            'storage': {'type': 'string', 'enum': ['s3', 'gcs', 'r2'], 'description': "From the url's scheme."},
            'region': {'type': 'string'}, 'endpoint': {'type': 'string'},
            'url_style': {'type': 'string', 'enum': ['vhost', 'path']}, 'use_ssl': {'type': 'boolean'},
            'account_id': {'type': 'string'},
            'user': {'type': 'string', 'description': 'The access key id.'},
            'password': {'type': 'string', 'description': 'The secret: masked, or a ${VAR} reference as written.'},
            'created_at': {'type': 'string'}, 'updated_at': {'type': 'string'},
        },
    },
    'DestinationList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('Destination')}},
    },
    'DestinationInput': {
        'type': 'object',
        'properties': {
            'name': {'type': 'string', 'description': 'Create only.'},
            'url': {'type': 'string'}, 'storage': {'type': 'string', 'nullable': True},
            'region': _NULLABLE_STRING, 'endpoint': _NULLABLE_STRING,
            'url_style': {'type': 'string', 'nullable': True, 'enum': ['vhost', 'path', None]},
            'use_ssl': {'type': 'boolean', 'nullable': True}, 'account_id': _NULLABLE_STRING,
            'user': _NULLABLE_STRING,
            'password': {'type': 'string', 'nullable': True,
                         'description': 'The secret, or a ${VAR} reference; the mask sent back keeps the stored one.'},
        },
    },
    'DestinationTest': {
        'type': 'object', 'required': ['object', 'elapsed_ms'],
        'properties': {'object': {'type': 'string', 'description': 'The probe object written.'},
                       'elapsed_ms': {'type': 'number'}},
    },
    'CdcSource': {
        'type': 'object',
        'required': ['name', 'connection', 'server_name', 'ingest_path', 'managed_by', 'created_at', 'updated_at',
                     'last_received_at', 'previous_expires_at'],
        'properties': {
            'name': {'type': 'string'},
            'connection': {'type': 'string', 'description': 'The connection whose changes it reports.'},
            'server_name': {'type': 'string', 'nullable': True,
                            'description': "Debezium's `topic.prefix`: a post from any other server is refused "
                                           '(`422 invalid_change`). Null: any.'},
            'ingest_path': {'type': 'string',
                            'description': "Where Debezium posts, after the server's address - "
                                           '`debezium.sink.http.url`.'},
            'managed_by': {'type': 'string', 'nullable': True, 'enum': ['QUERYAPIGATE_CDC_SOURCES', None],
                           'description': "Set for a source from the setting: read-only here."},
            'created_at': _NULLABLE_STRING, 'updated_at': _NULLABLE_STRING,
            'last_received_at': {'type': 'string', 'nullable': True,
                                 'description': 'When a verified post last arrived, heartbeats included - to the '
                                                'minute. Null: never.'},
            'previous_expires_at': {'type': 'string', 'nullable': True,
                                    'description': 'Until when the secret before the last rotation still works.'},
        },
    },
    'CdcSourceWithSecret': {
        'allOf': [_ref('CdcSource'), {
            'type': 'object', 'required': ['secret'],
            'properties': {'secret': {'type': 'string',
                                      'description': 'What Debezium signs its posts with '
                                                     '(`debezium.sink.http.authentication.webhook.secret`): shown '
                                                     'only here, never again.'}}}],
    },
    'CdcSourceList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('CdcSource')}},
    },
    'CdcSourceInput': {
        'type': 'object',
        'properties': {
            'name': {'type': 'string', 'description': 'Create only.'},
            'connection': {'type': 'string'},
            'server_name': _NULLABLE_STRING,
        },
    },
    'Job': {
        'type': 'object',
        'required': ['id', 'status', 'query', 'kind', 'version', 'connection', 'format', 'writes', 'created_at',
                     'started_at', 'finished_at', 'rows', 'cancel_requested'],
        'properties': {
            'id': {'type': 'string', 'description': '`job_` and 128 random bits.'},
            'status': {'type': 'string', 'enum': ['queued', 'running', 'succeeded', 'failed', 'cancelled']},
            'query': {'type': 'string', 'nullable': True, 'description': 'The saved query; null for ad-hoc SQL.'},
            'kind': {'type': 'string', 'enum': ['saved', 'adhoc']},
            'version': {'type': 'integer', 'nullable': True, 'description': 'The version that runs.'},
            'connection': {'type': 'string'},
            'format': {'type': 'string', 'enum': ['json', 'ndjson', 'csv', 'tsv', 'parquet']},
            'writes': {'type': 'boolean', 'description': 'Its statement writes: a write is never run again after a '
                                                         'stopped process (`job_interrupted`).'},
            'created_at': {'type': 'string'}, 'started_at': _NULLABLE_STRING, 'finished_at': _NULLABLE_STRING,
            'rows': {'type': 'integer', 'nullable': True},
            'cancel_requested': {'type': 'boolean'},
            'result_url': {'type': 'string', 'description': 'Once succeeded.'},
            'result_expires_at': {'type': 'string', 'nullable': True,
                                  'description': 'Once succeeded: when the result is forgotten (then 410).'},
            'result_bytes': {'type': 'integer', 'description': 'The result as stored, gzipped.'},
            'error': {'type': 'object', 'description': 'Once failed: `{error, code}` - `detail` too for ad-hoc SQL.',
                      'properties': {'error': {'type': 'string'}, 'code': {'type': 'string'},
                                     'detail': {'type': 'string'}}},
            'request': {'type': 'object', 'description': "Its caller's only: the query string and body it was sent "
                                                         'with.',
                        'properties': {'query_string': {'type': 'array', 'items': {'type': 'array',
                                                                                  'items': {'type': 'string'}}},
                                       'body': {'type': 'object', 'additionalProperties': True}}},
            'caller': {'type': 'string', 'description': "An administrator's view of another caller's job: whose."},
        },
    },
    'JobList': {
        'type': 'object', 'required': ['items', 'next_cursor'],
        'properties': {'items': {'type': 'array', 'items': _ref('Job')},
                       'next_cursor': {**_NULLABLE_STRING, 'description': 'null on the last page.'}},
    },
    'Webhook': {
        'type': 'object',
        'required': ['name', 'url', 'types', 'filters', 'active', 'as_key', 'created_at', 'updated_at',
                     'previous_expires_at', 'delivery'],
        'properties': {
            'name': {'type': 'string'},
            'url': {'type': 'string', 'description': 'https:// - http:// only to localhost with '
                                                     'QUERYAPIGATE_WEBHOOK_ALLOW_HTTP.'},
            'types': {'type': 'array', 'items': {'type': 'string', 'enum': ['query.run', 'job.finished',
                                                                             'write_request.created',
                                                                             'live.changed']}},
            'filters': {'type': 'object', 'description': 'The event stream\'s filters: query, connection, status '
                                                         '(success, error), kind (saved, adhoc).',
                        'additionalProperties': {'type': 'string'}},
            'active': {'type': 'boolean'},
            'as_key': {'type': 'string', 'nullable': True,
                       'description': "An API key whose view of the log it gets; null: every event of the "
                                      'workspace.'},
            'description': _NULLABLE_STRING,
            'created_at': {'type': 'string'}, 'updated_at': {'type': 'string'},
            'previous_expires_at': {'type': 'string', 'nullable': True,
                                    'description': 'Until when the secret before the last rotation also signs.'},
            'delivery': {
                'type': 'object',
                'properties': {
                    'last_event_id': {'type': 'integer', 'nullable': True,
                                      'description': 'The cursor: the newest event it is past.'},
                    'delivered': {'type': 'integer'}, 'dropped': {'type': 'integer',
                                                                  'description': 'Events that aged out of the log '
                                                                                 'undelivered.'},
                    'last_delivered_at': _NULLABLE_STRING, 'last_attempt_at': _NULLABLE_STRING,
                    'next_attempt_at': _NULLABLE_STRING, 'attempts': {'type': 'integer'},
                    'last_error': {'type': 'string', 'nullable': True,
                                   'description': 'A status, or the connection\'s reason - never the response body.'},
                    'last_error_at': _NULLABLE_STRING, 'failing_since': _NULLABLE_STRING,
                    'failing': {'type': 'boolean', 'description': 'Nothing acknowledged for 24 hours: the '
                                                                  '`webhook_failing` alert.'}}},
        },
    },
    'WebhookWithSecret': {
        'allOf': [_ref('Webhook'), {
            'type': 'object', 'required': ['secret'],
            'properties': {'secret': {'type': 'string',
                                      'description': '`whsec_` and 32 random bytes in base64: what each POST is signed '
                                                     'with. Shown only here, never again.'}}}],
    },
    'WebhookList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('Webhook')}},
    },
    'WebhookInput': {
        'type': 'object',
        'properties': {
            'name': {'type': 'string', 'description': 'Create only.'},
            'url': {'type': 'string'},
            'types': {'type': 'array', 'items': {'type': 'string'}},
            'filters': {'type': 'object', 'additionalProperties': {'type': 'string'}},
            'active': {'type': 'boolean', 'default': True},
            'as_key': _NULLABLE_STRING,
            'description': _NULLABLE_STRING,
        },
    },
    'WebhookTest': {
        'type': 'object', 'required': ['status', 'error', 'delivered'],
        'properties': {'status': {'type': 'integer', 'nullable': True, 'description': "The receiver's status."},
                       'error': {'type': 'string', 'nullable': True,
                                 'description': 'Why there was no 2xx: a status, a refused target, the reason.'},
                       'delivered': {'type': 'boolean'}},
    },
    'Export': {
        'type': 'object', 'required': ['name', 'query', 'params', 'format', 'destination', 'path', 'skip_empty',
                                       'watermark', 'running', 'created_at', 'updated_at'],
        'properties': {
            'name': {'type': 'string'}, 'description': {'type': 'string'},
            'query': {'type': 'string', 'description': 'The saved query; its published version runs.'},
            'params': {'type': 'object', 'additionalProperties': True, 'description': 'Values for its parameters.'},
            'format': {'type': 'string', 'enum': ['parquet', 'csv', 'ndjson']},
            'destination': {'type': 'string'},
            'path': {'type': 'string', 'description': 'Under the destination; {name} {date} {time} {run} and '
                                                    '{a parameter} are filled in.'},
            'incremental': _INCREMENTAL,
            'skip_empty': {'type': 'boolean', 'description': 'A run with no rows writes no file.'},
            'mask': {'type': 'array', 'items': _ref('MaskRule'),
                     'description': 'Column-masking rules applied to every row the export writes.'},
            'timeout': {'type': 'number', 'description': "Seconds, within the server's own limit."},
            'watermark': {'nullable': True, 'description': 'The largest incremental value delivered so far.'},
            'running': {'type': 'boolean', 'description': 'Whether a run holds its lease now.'},
            'created_at': {'type': 'string'}, 'updated_at': {'type': 'string'},
        },
    },
    'ExportList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('Export')}},
    },
    'ExportInput': {
        'type': 'object',
        'properties': {
            'name': {'type': 'string', 'description': 'Create only.'}, 'description': _NULLABLE_STRING,
            'query': {'type': 'string'}, 'params': {'type': 'object', 'nullable': True, 'additionalProperties': True},
            'format': {'type': 'string', 'enum': ['parquet', 'csv', 'ndjson']}, 'destination': {'type': 'string'},
            'path': {'type': 'string'}, 'incremental': {**_INCREMENTAL, 'nullable': True},
            'skip_empty': {'type': 'boolean'}, 'timeout': {'type': 'number', 'nullable': True},
            'mask': {'type': 'array', 'items': _ref('MaskRule'), 'nullable': True},
            'watermark': {'nullable': True, 'description': 'Update only: set, or (null) reset, the watermark.'},
        },
    },
    'ExportRun': {
        'type': 'object', 'required': ['id', 'export', 'object', 'rows', 'bytes', 'watermark', 'duration_ms'],
        'properties': {
            'id': {'type': 'string'}, 'export': {'type': 'string'},
            'object': {'type': 'string', 'nullable': True, 'description': 'Null when an empty run wrote nothing.'},
            'rows': {'type': 'integer'}, 'bytes': {'type': 'integer', 'nullable': True},
            'watermark': {'type': 'object', 'nullable': True, 'properties': {'from': {}, 'to': {}}},
            'duration_ms': {'type': 'number'},
        },
    },
    'ExportRunList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('HistoryEntry')}},
    },
    'AuditLog': {
        'type': 'object', 'required': ['items', 'next_cursor', 'total', 'actions', 'retention'],
        'properties': {
            'items': {'type': 'array', 'items': _ref('AuditEntry')},
            'next_cursor': {'type': 'string', 'nullable': True,
                            'description': 'Send as cursor for the next page; null on the last.'},
            'total': {'type': 'integer', 'description': 'Entries stored, before filtering.'},
            'actions': {'type': 'array', 'items': {'type': 'string'}, 'description': 'Every action in the log.'},
            'retention': {'type': 'integer', 'description': 'The log keeps this many entries '
                                                            '(QUERYAPIGATE_AUDIT_LOG_LIMIT).'},
        },
    },
    'SettingsSection': {
        'type': 'object', 'required': ['id', 'title', 'description', 'area', 'rows'],
        'properties': {
            'id': {'type': 'string'}, 'title': {'type': 'string'}, 'description': {'type': 'string'},
            'area': {'type': 'string', 'enum': ['general', 'security', 'sign-in', 'performance', 'observability',
                                                'mcp'],
                     'description': "The Settings tab the section is under; several small sections share one."},
            'rows': {'type': 'array', 'items': {
                'type': 'object',
                'required': ['label', 'description', 'env', 'value', 'source', 'env_value', 'experimental',
                             'secret', 'group'],
                'properties': {
                    'label': {'type': 'string'}, 'description': {'type': 'string'},
                    'env': {'type': 'string', 'description': 'The environment variable.'},
                    'value': {'type': 'string', 'description': 'The effective value; a secret only as '
                                                               '"configured" or "enabled".'},
                    'source': {'type': 'string', 'enum': ['env', 'file', 'default'],
                               'description': '`file`: a secret read from its NAME_FILE.'},
                    'env_value': {'type': 'string', 'nullable': True,
                                  'description': 'The raw value, for a .env export; null at the default and '
                                                 'always for a secret.'},
                    'experimental': {'type': 'boolean',
                                     'description': 'A setting of an experimental feature (outside the '
                                                    'compatibility promise).'},
                    'secret': {'type': 'boolean',
                               'description': 'A secret, or a value holding one (a URL with a password): nothing '
                                              'of it is offered for copying, and `env_value` is null.'},
                    'group': {'type': 'string', 'nullable': True,
                              'description': 'A heading within the section, or null.'},
                }}},
        },
    },
    'SettingsList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('SettingsSection')}},
    },
    'McpStatus': {
        'type': 'object', 'required': ['reachable', 'port', 'version'],
        'properties': {'reachable': {'type': 'boolean'}, 'port': {'type': 'integer'},
                       'version': {'type': 'string', 'nullable': True,
                                   'description': "The version `queryapigate mcp` names on its /health - null when "
                                                  "nothing answers, or what answers isn't it."}},
    },
    'McpServer': {
        'type': 'object',
        'required': ['port', 'resource_url', 'oauth', 'auth_server', 'scope', 'role', 'role_claim', 'workspace_claim',
                     'max_rows', 'writes'],
        'properties': {
            'port': {'type': 'integer', 'description': 'QUERYAPIGATE_MCP_PORT.'},
            'resource_url': {'type': 'string', 'nullable': True,
                             'description': "QUERYAPIGATE_MCP_RESOURCE_URL: the server's public URL, when set."},
            'oauth': {'type': 'boolean', 'description': 'Whether agents may sign in with an OAuth token as well as '
                                                        'an API key.'},
            'auth_server': {'type': 'string', 'nullable': True, 'description': "The tokens' issuer, with OAuth on."},
            'scope': {'type': 'string', 'nullable': True, 'description': 'The scope a token must carry.'},
            'role': {'type': 'string', 'nullable': True, 'description': "The role an OAuth caller's grants come "
                                                                       "from, unless the role claim names another."},
            'role_claim': {'type': 'string', 'nullable': True},
            'workspace_claim': {'type': 'string', 'nullable': True},
            'max_rows': {'type': 'integer', 'description': 'QUERYAPIGATE_MCP_MAX_ROWS: the most rows a result holds.'},
            'writes': {'type': 'boolean', 'description': 'QUERYAPIGATE_ALLOW_WRITES: whether a tool can write.'},
        },
    },
    'McpToolList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': {
            'type': 'object',
            'required': ['name', 'description', 'kind', 'query', 'params', 'parameters', 'columns', 'read_only',
                         'destructive', 'approval'],
            'properties': {
                'name': {'type': 'string'}, 'description': {'type': 'string'},
                'kind': {'type': 'string', 'enum': ['ad-hoc', 'saved query']},
                'query': {'type': 'string', 'nullable': True,
                          'description': 'The saved query it runs; null for a built-in tool.'},
                'params': {'type': 'array', 'items': {'type': 'string'}},
                'parameters': {'type': 'array', 'description': 'Its arguments, in order, as the agent is told.',
                               'items': {'type': 'object', 'required': ['name', 'type', 'required', 'description'],
                                         'properties': {'name': {'type': 'string'}, 'type': {'type': 'string'},
                                                        'required': {'type': 'boolean'},
                                                        'description': {'type': 'string', 'nullable': True}}}},
                'columns': {'type': 'array', 'description': "Its result's columns, when they are known.",
                            'items': {'type': 'object', 'required': ['name', 'type', 'description'],
                                      'properties': {'name': {'type': 'string'}, 'type': {'type': 'string'},
                                                     'description': {'type': 'string', 'nullable': True}}}},
                'read_only': {'type': 'boolean'},
                'destructive': {'type': 'boolean', 'description': 'A write that may change or delete rows.'},
                'approval': {'type': 'boolean', 'description': 'A write a person approves before it runs.'},
            }}}},
    },
    'GeneratedQueries': {
        'type': 'object', 'required': ['queries', 'notes'],
        'properties': {
            'queries': {'type': 'array', 'items': _ref('QueryCreateInput'),
                        'description': "A configuration file's queries: save each with POST /api/v1/queries, or "
                                       'apply them as a file.'},
            'notes': {'type': 'array', 'items': {'type': 'string'},
                      'description': "What wasn't made and why: an index on a column that can't be a parameter, a "
                                     'table with no key to page by.'},
        },
    },
    'ImportedSpringRepository': {
        'type': 'object', 'required': ['queries', 'methods', 'notes'],
        'properties': {
            'queries': {'type': 'array', 'items': _ref('QueryCreateInput'),
                        'description': "A configuration file's queries: save each with POST /api/v1/queries, or "
                                       'apply them as a file.'},
            'methods': {'type': 'array', 'description': "Every method of every repository: the query it became, or "
                                                        "why it didn't.", 'items': {
                'type': 'object',
                'required': ['repository', 'method', 'signature', 'kind', 'status', 'query', 'reason', 'notes',
                             'problems'],
                'properties': {
                    'repository': {'type': 'string'}, 'method': {'type': 'string'},
                    'signature': {'type': 'string', 'description': 'As the interface declares it.'},
                    'kind': {'type': 'string', 'enum': ['derived', 'native', 'jpql', 'other'],
                             'description': 'derived: from its name (findBy...); native or jpql: its @Query.'},
                    'status': {'type': 'string', 'enum': ['imported', 'skipped']},
                    'query': {'type': 'string', 'nullable': True, 'description': "The query's name, if imported."},
                    'reason': {'type': 'string', 'nullable': True, 'description': 'Why it was skipped.'},
                    'notes': {'type': 'array', 'items': {'type': 'string'},
                              'description': 'What differs from the method: a renamed parameter, paging, a type '
                                             'taken from the column.'},
                    'problems': {'type': 'array', 'items': {'type': 'string'},
                                 'description': "What the connection doesn't have: a table or a column."}}}},
            'notes': {'type': 'array', 'items': {'type': 'string'},
                      'description': 'A file that could not be read, a check that could not be made.'},
        },
    },
    'QueryPlanCheck': {
        'type': 'object',
        'required': ['query', 'version', 'dialect', 'checked_at', 'rows', 'values', 'findings', 'plan', 'error'],
        'properties': {
            'query': {'type': 'string'},
            'version': {'type': 'integer'},
            'dialect': {'type': 'string', 'description': "The connection's type: postgres or mysql are checked."},
            'checked_at': {'type': 'string', 'format': 'date-time'},
            'rows': {'type': 'integer', 'description': 'A table at least this big, read whole or sorted, is a '
                                                       'finding.'},
            'values': {'type': 'object', 'additionalProperties': True,
                       'description': "What each parameter was bound to: its default, else its example, else its "
                                      "first enum value, else a value of its type."},
            'findings': {'type': 'array', 'items': {
                'type': 'object', 'required': ['kind', 'table', 'rows', 'message'],
                'properties': {
                    'kind': {'type': 'string', 'enum': ['full_scan', 'full_index_scan', 'index_unused', 'big_sort',
                                                        'temporary_table']},
                    'table': _NULLABLE_STRING,
                    'rows': {'type': 'integer', 'nullable': True,
                             'description': "The planner's estimate; null when the table was never analyzed."},
                    'message': {'type': 'string'},
                    'step': {'type': 'string', 'description': 'A query with steps: the step it is in.'}}}},
            'plan': {'nullable': True, 'description': "The database's own EXPLAIN: PostgreSQL's JSON plan, or "
                                                      "MySQL's and MariaDB's rows, one per table."},
            'error': {'type': 'string', 'nullable': True,
                      'description': "Why the plan couldn't be read: the database's own error, or a connection type "
                                     "that isn't checked."},
            'steps': {'type': 'array', 'description': "A query with steps (ADR 0040): each step's check. A step that "
                                                      "reads is explained as the call runs it, a value from an earlier "
                                                      "step or the item bound to '1'; a step that writes is not "
                                                      'checked. The top level has no plan of its own.',
                      'items': {'type': 'object',
                                'required': ['name', 'checked', 'values', 'findings', 'plan', 'error'],
                                'properties': {
                                    'name': {'type': 'string'},
                                    'checked': {'type': 'boolean', 'description': 'False for a step that writes.'},
                                    'values': {'type': 'object', 'additionalProperties': True},
                                    'findings': {'type': 'array', 'items': {'type': 'object',
                                                                            'additionalProperties': True}},
                                    'plan': {'nullable': True},
                                    'error': _NULLABLE_STRING}}},
        },
    },
    'QueryFlowChange': {
        'type': 'object', 'required': ['operation', 'cte', 'schema', 'table', 'columns', 'where', 'conflict', 'rows',
                                       'gives'],
        'properties': {
            'operation': {'type': 'string', 'description': 'INSERT, UPDATE, DELETE or MERGE.'},
            'cte': {'type': 'string', 'nullable': True, 'description': "The CTE it is in; null for the statement's "
                                                                       'own.'},
            'schema': _NULLABLE_STRING,
            'table': {'type': 'string', 'description': 'The table it changes.'},
            'columns': {'type': 'array', 'description': 'Each column it sets, in order, and what it is set to.',
                        'items': {'type': 'object', 'required': ['name', 'value', 'parameters', 'sources'],
                                  'properties': {
                                      'name': {'type': 'string', 'nullable': True,
                                               'description': 'null for an INSERT that lists no columns.'},
                                      'value': {'type': 'string', 'nullable': True,
                                                'description': 'As written - :title, lower(:email), now() - or null '
                                                               "when the SQL doesn't spell it out."},
                                      'parameters': {'type': 'array', 'items': {'type': 'string'},
                                                     'description': 'The parameters in it.'},
                                      'sources': {'type': 'array', 'items': {'type': 'string'},
                                                  'description': "The columns it reads, as table.column, or a CTE's "
                                                                 '(p.id).'}}}},
            'where': {'type': 'array', 'description': 'Which rows an UPDATE or DELETE changes: each condition of its '
                                                      'filter. Empty when it has none - every row.',
                      'items': {'type': 'object', 'required': ['text', 'parameters', 'sources'],
                                'properties': {'text': {'type': 'string'},
                                               'parameters': {'type': 'array', 'items': {'type': 'string'}},
                                               'sources': {'type': 'array', 'items': {'type': 'string'}}}}},
            'conflict': {'type': 'object', 'nullable': True, 'required': ['text', 'parameters'],
                         'description': 'What an INSERT does when the row exists already, as written.',
                         'properties': {'text': {'type': 'string'},
                                        'parameters': {'type': 'array', 'items': {'type': 'string'}}}},
            'rows': {'type': 'integer', 'nullable': True,
                     'description': 'How many rows its VALUES lists - columns are those of the first; null without '
                                    'VALUES.'},
            'gives': {'type': 'array', 'items': {'type': 'string'},
                      'description': 'The columns it gives back.'},
        },
    },
    'QueryFlow': {
        'type': 'object', 'required': ['tables', 'sources', 'joins', 'formatted', 'error', 'columns', 'parameters',
                                       'outputs', 'ctes', 'reads', 'clauses', 'changes'],
        'properties': {
            'tables': {'type': 'array', 'items': {'type': 'string'},
                       'description': 'Every table name in the SQL, bare - CTE names included.'},
            'sources': {'type': 'array', 'description': 'The real tables it reads (no CTEs), in the order the SQL '
                                                        'names them, each with the parts it was named with.',
                        'items': {'type': 'object', 'required': ['catalog', 'schema', 'table'],
                                  'properties': {
                                      'catalog': _NULLABLE_STRING,
                                      'schema': {'type': 'string', 'nullable': True,
                                                 'description': "Its schema, or database (MySQL, ClickHouse, an "
                                                                "attached SQLite file); null when the SQL leaves it "
                                                                "to the connection."},
                                      'table': {'type': 'string'}}}},
            'joins': {'type': 'array', 'items': {
                'type': 'object', 'required': ['left', 'right', 'type', 'on'],
                'properties': {'left': {'type': 'string'}, 'right': {'type': 'string'},
                               'type': {'type': 'string', 'description': 'e.g. LEFT JOIN.'},
                               'on': {'type': 'string', 'description': 'The join condition; empty if none.'}}}},
            'formatted': _NULLABLE_STRING,
            'error': {'type': 'string', 'nullable': True, 'description': 'Why it could not be analyzed.'},
            'columns': {'type': 'array', 'description': 'The columns read from each real table, anywhere in the '
                                                        'statement; a bare column in a query of several tables is '
                                                        "left out, since it can't be placed without the schema.",
                        'items': {'type': 'object', 'required': ['table', 'columns'],
                                  'properties': {'table': {'type': 'string'},
                                                 'columns': {'type': 'array', 'items': {'type': 'string'}}}}},
            'parameters': {'type': 'array', 'description': 'Where each bound parameter is used.',
                           'items': {'type': 'object', 'required': ['name', 'clause', 'text'],
                                     'properties': {
                                         'name': {'type': 'string'},
                                         'clause': {'type': 'string',
                                                    'description': "The clause it is in, by its SQL keyword in "
                                                                   "capitals: the filter's, HAVING, JOIN, LIMIT, "
                                                                   "OFFSET, ORDER BY, GROUP BY or the result list's; "
                                                                   'in a write, VALUES, SET or ON CONFLICT '
                                                                   '(API.md lists them).'},
                                         'text': {'type': 'string',
                                                  'description': 'The condition it is in, as written: '
                                                                 'f.category = :category.'}}}},
            'outputs': {'type': 'array', 'description': 'Each result column (the first 64) traced to the table '
                                                        'columns it comes from.',
                        'items': {'type': 'object', 'required': ['name', 'sources', 'expression'],
                                  'properties': {
                                      'name': {'type': 'string'},
                                      'sources': {'type': 'array', 'items': {'type': 'string'},
                                                  'description': 'table.column, or table.* for a star the SQL '
                                                                 "doesn't spell out; empty for a constant, a count "
                                                                 'of rows, or one that could not be traced.'},
                                      'expression': {'type': 'string', 'nullable': True,
                                                     'description': "What computes it, when it isn't a column as it "
                                                                    'is: an aggregate, a window function, an '
                                                                    'expression.'}}}},
            'ctes': {'type': 'array', 'description': 'Its CTEs, each with the tables or earlier CTEs it reads.',
                     'items': {'type': 'object', 'required': ['name', 'reads'],
                               'properties': {'name': {'type': 'string'},
                                              'reads': {'type': 'array', 'items': {'type': 'string'}}}}},
            'reads': {'type': 'array', 'items': {'type': 'string'},
                      'description': 'The tables and CTEs the statement reads outside its CTEs.'},
            'clauses': {'type': 'array', 'items': {'type': 'string'},
                        'description': 'Which clauses it has, each by its SQL keyword in capitals - a CTE (WITH), '
                                       'a subquery (SUBQUERY), a join, a filter, grouping, HAVING, a window, UNION, '
                                       'DISTINCT, sorting, LIMIT; API.md lists them.'},
            'changes': {'type': 'array', 'description': "What a write does to data: one entry per INSERT, UPDATE, "
                                                        "DELETE or MERGE, in the order they run - a writable CTE's "
                                                        "before the statement's own. Empty for a read. Best effort, as "
                                                        'the rest; read for H2 and JDBC connections too.',
                        'items': _ref('QueryFlowChange')},
            'steps': {'type': 'array', 'description': 'A query with steps (ADR 0040): each step\'s own flow, in order. '
                                                      'The top level then lists every step\'s tables, and no joins '
                                                      'or detail of its own.',
                      'items': {'allOf': [_ref('QueryFlow'), {
                          'type': 'object', 'required': ['name', 'writes', 'for_each', 'as', 'gives'],
                          'properties': {
                              'name': {'type': 'string'},
                              'writes': {'type': 'string', 'nullable': True,
                                         'description': 'What it does to data - INSERT, UPDATE, DELETE...; null for '
                                                        'a read.'},
                              'for_each': {'type': 'string', 'nullable': True,
                                           'description': 'The list it runs once per item for.'},
                              'as': {'type': 'string', 'nullable': True, 'description': "The item's name in it."},
                              'gives': {'type': 'array', 'items': {'type': 'string'},
                                        'description': 'The columns it gives back: what its RETURNING clause or '
                                                       'result list names.'}}}]}},
            'links': {'type': 'array', 'description': "A query with steps: each value a step takes from an earlier "
                                                      "step's row (:person.id).",
                      'items': {'type': 'object', 'required': ['from', 'column', 'to'],
                                'properties': {'from': {'type': 'string'}, 'column': {'type': 'string'},
                                               'to': {'type': 'string'}}}},
        },
    },
    'CacheEntryList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': {
            'type': 'object', 'required': ['key', 'content_type', 'size_bytes', 'ttl_remaining_s', 'meta'],
            'properties': {
                'key': {'type': 'string'}, 'content_type': {'type': 'string'},
                'size_bytes': {'type': 'integer'}, 'ttl_remaining_s': {'type': 'number'},
                'meta': {'type': 'object', 'additionalProperties': True,
                         'description': 'name, version, connection, format and page, when known.',
                         'properties': {'name': {'type': 'string'}, 'version': {'type': 'integer'},
                                        'connection': {'type': 'string'}, 'format': {'type': 'string'}}},
            }}}},
    },
    'CollectionList': {
        'type': 'object', 'required': ['items', 'uncollected'],
        'properties': {
            'items': {'type': 'array', 'items': {
                'type': 'object', 'required': ['name', 'queries', 'keys', 'roles'],
                'properties': {
                    'name': {'type': 'string'},
                    'queries': {'type': 'array', 'items': {'type': 'string'}},
                    'keys': {'type': 'array', 'items': {'type': 'string'},
                             'description': 'API keys whose collections grant names it.'},
                    'roles': {'type': 'array', 'items': {'type': 'string'}},
                }}},
            'uncollected': {'type': 'array', 'items': {'type': 'string'}, 'description': 'Queries in no collection.'},
        },
    },
    'CollectionImport': {
        'type': 'object',
        'required': ['collection', 'on_conflict', 'dry_run', 'queries', 'missing_connections', 'gaining_access'],
        'description': 'What an import does - or, with dry_run, would do - to each query in the bundle.',
        'properties': {
            'collection': {'type': 'string', 'description': 'The collection the queries are filed in.'},
            'on_conflict': {'type': 'string', 'enum': ['fail', 'skip', 'new-version']},
            'dry_run': {'type': 'boolean'},
            'queries': {'type': 'array', 'items': {
                'type': 'object', 'required': ['name', 'outcome', 'current_collection', 'connection_name',
                                               'description', 'connection_missing'],
                'properties': {
                    'name': {'type': 'string'},
                    'outcome': {'type': 'string', 'enum': ['created', 'new_version', 'skipped', 'conflict'],
                                'description': 'conflict: it exists, and on_conflict leaves no way to import it - '
                                               'fail, or new-version over a query in another collection.'},
                    'current_collection': {'type': 'string', 'nullable': True,
                                           'description': "Where it's filed now, if it exists."},
                    'connection_name': {'type': 'string', 'nullable': True},
                    'description': {'type': 'string', 'nullable': True},
                    'connection_missing': {'type': 'boolean',
                                           'description': 'Its connection is not defined here: it fails until it '
                                                          'is.'}}}},
            'missing_connections': {'type': 'array', 'items': {'type': 'string'}},
            'plan_checks': {'type': 'array', 'items': _ref('QueryPlanCheck'),
                            'description': 'Not with dry_run (experimental): the plans of the versions it '
                                           'published, checked as POST .../plan does - those on PostgreSQL and MySQL '
                                           'that read, for 30 seconds at most.'},
            'plan_checks_complete': {'type': 'boolean',
                                     'description': 'False when the 30 seconds ran out before every plan was '
                                                    'checked: `queryapigate check-plans` checks the rest.'},
            'gaining_access': {'type': 'object', 'required': ['keys', 'roles'],
                               'description': 'Keys and roles granted the collection, which would reach queries '
                                              'they do not reach now. Any: the import takes access.write.',
                               'properties': {'keys': {'type': 'array', 'items': {'type': 'string'}},
                                              'roles': {'type': 'array', 'items': {'type': 'string'}}}},
        },
    },
    'CollectionRenamed': {
        'type': 'object', 'required': ['name', 'moved'],
        'properties': {
            'name': {'type': 'string'},
            'moved': {'type': 'object', 'required': ['queries', 'keys', 'roles'],
                      'properties': {'queries': {'type': 'array', 'items': {'type': 'string'}},
                                     'keys': {'type': 'array', 'items': {'type': 'string'}},
                                     'roles': {'type': 'array', 'items': {'type': 'string'}}}},
        },
    },
    'ExamplesWorkspace': {
        'type': 'object', 'required': ['name', 'workspace', 'connection', 'queries', 'roles', 'keys', 'members'],
        'description': "The example workspace, `example-stores`: in a status, what it holds; in a "
                       "load's `added` or an unload's `removed`, what was added to it or removed from it. `members` "
                       "are the examples' administrators, each with only a role in it.",
        'properties': {
            'name': {'type': 'string'},
            'workspace': {'type': 'boolean', 'description': 'The workspace itself: there, created or removed.'},
            'connection': {'type': 'boolean'},
            'queries': {'type': 'array', 'items': {'type': 'string'}},
            'roles': {'type': 'array', 'items': {'type': 'string'}},
            'keys': {'type': 'array', 'items': {'type': 'string'}},
            'members': {'type': 'array', 'items': {'type': 'string'}},
        },
    },
    'ExamplesStatus': {
        'type': 'object',
        'required': ['loaded', 'partial', 'scenarios', 'connection', 'queries', 'roles', 'keys', 'collections',
                     'workspace'],
        'properties': {
            'loaded': {'type': 'boolean', 'description': 'All of them are installed, the example workspace too.'},
            'partial': {'type': 'boolean', 'description': 'Some are: scenarios loaded on their own, or an interrupted '
                                                          'load (POST again completes it).'},
            'scenarios': {'type': 'array', 'items': {'type': 'string', 'enum': list(EXAMPLE_SCENARIOS)},
                          'description': 'The scenarios installed in full.'},
            'connection': _NULLABLE_STRING,
            'queries': {'type': 'array', 'items': {'type': 'string'}},
            'roles': {'type': 'array', 'items': {'type': 'string'}},
            'keys': {'type': 'array', 'items': {'type': 'string'}},
            'collections': {'type': 'array', 'items': {'type': 'string'}},
            'workspace': {'allOf': [_ref('ExamplesWorkspace')], 'nullable': True,
                          'description': 'The example workspace, or null when it is not there.'},
        },
    },
    'ExamplesLoaded': {
        'type': 'object', 'required': ['added', 'key_secrets', 'admin_tokens', 'status'],
        'properties': {
            'added': {'type': 'object', 'required': ['connection', 'queries', 'roles', 'keys', 'workspace'],
                      'properties': {'connection': {'type': 'boolean'},
                                     'queries': {'type': 'array', 'items': {'type': 'string'}},
                                     'roles': {'type': 'array', 'items': {'type': 'string'}},
                                     'keys': {'type': 'array', 'items': {'type': 'string'}},
                                     'workspace': _ref('ExamplesWorkspace')}},
            'key_secrets': {'type': 'object', 'additionalProperties': {'type': 'string'},
                            'description': "The new example keys' secrets, the example workspace's too - shown this "
                                           'once.'},
            'admin_tokens': {'type': 'object', 'additionalProperties': {'type': 'string'},
                             'description': "The new example members' admin tokens (`qagadm_...`), to sign in to the "
                                            'Console as one - shown this once.'},
            'status': _ref('ExamplesStatus'),
        },
    },
    'ExamplesRemoved': {
        'type': 'object', 'required': ['removed', 'workspace_kept', 'keys_still_granted', 'status'],
        'properties': {
            'removed': {'type': 'object', 'required': ['connection', 'queries', 'roles', 'keys', 'workspace'],
                        'properties': {'connection': {'type': 'boolean'},
                                       'queries': {'type': 'array', 'items': {'type': 'string'}},
                                       'roles': {'type': 'array', 'items': {'type': 'string'}},
                                       'keys': {'type': 'array', 'items': {'type': 'string'}},
                                       'workspace': _ref('ExamplesWorkspace')}},
            'workspace_kept': {'type': 'object', 'additionalProperties': {'type': 'integer'}, 'nullable': True,
                               'description': "When the example workspace holds things that aren't examples, it "
                                              'stays: what it still holds, {what: how many}. Otherwise null.'},
            'keys_still_granted': {'type': 'array', 'items': {'type': 'string'},
                                   'description': 'Other keys granted an example collection; that grant is now inert.'},
            'status': _ref('ExamplesStatus'),
        },
    },
    'Connection': {
        'type': 'object',
        'required': ['name', 'db', 'active', 'host', 'port', 'database', 'user', 'example', 'max_connections',
                     'created_at', 'updated_at', 'usage'],
        'properties': {
            'name': {'type': 'string'}, 'db': {'type': 'string'}, 'active': {'type': 'boolean'},
            'host': _NULLABLE_STRING,
            'port': {'oneOf': [{'type': 'integer'}, {'type': 'string'}], 'nullable': True},
            'database': {'type': 'string', 'nullable': True,
                         'description': 'The database name, or the file path for SQLite/DuckDB/H2.'},
            'user': _NULLABLE_STRING,
            'max_connections': {'type': 'integer', 'nullable': True, 'minimum': 1, 'maximum': 100000,
                                'description': 'How many queries may use this connection at once (F-03). Over the '
                                               'limit, a query gets 503 pool_exhausted rather than opening another '
                                               'socket. Null for no limit. Enforced while connection pooling is on '
                                               '(QUERYAPIGATE_POOL_SIZE > 0).'},
            'example': {'type': 'boolean', 'description': 'Installed by the example APIs.'},
            'created_at': _NULLABLE_STRING, 'updated_at': _NULLABLE_STRING,
            'usage': {'type': 'object', 'required': ['queries', 'errors', 'rows', 'avg_duration_ms'],
                      'description': 'Since this process started.',
                      'properties': {'queries': {'type': 'integer'}, 'errors': {'type': 'integer'},
                                     'rows': {'type': 'integer'},
                                     'avg_duration_ms': {'type': 'number', 'nullable': True}}},
        },
    },
    'ConnectionDetail': {
        'allOf': [_ref('Connection'), {
            'type': 'object', 'required': ['password', 'options'],
            'properties': {
                'password': {'type': 'string', 'nullable': True,
                             'description': "Masked as ******** unless it is a ${ENV_VAR} reference; send the mask "
                                            'back (or leave password out) to keep it.'},
                'options': {'type': 'object', 'additionalProperties': True,
                            'description': 'Driver options passed through to the connection (sslmode, jdbc_url, ...). '
                                           "A secret in one - a JDBC URL's password - is masked as ********, as it is "
                                           'in host, user and database; send the value back as it is to keep it.'},
            }}],
    },
    'ConnectionInput': {
        'type': 'object',
        'properties': {
            'name': {'type': 'string', 'description': 'Create only.'},
            'db': {'type': 'string', 'description': 'Required on create.'},
            'active': {'type': 'boolean', 'default': True},
            'host': _NULLABLE_STRING,
            'port': {'oneOf': [{'type': 'integer'}, {'type': 'string'}], 'nullable': True},
            'user': _NULLABLE_STRING,
            'password': {'type': 'string', 'nullable': True},
            'database': _NULLABLE_STRING,
            'credentials': {'type': 'object', 'nullable': True, 'additionalProperties': True,
                            'description': 'Short-lived credentials instead of a password: {"source": "aws-rds-iam"}.'},
            'max_connections': {'type': 'integer', 'nullable': True, 'minimum': 1, 'maximum': 100000,
                                'description': 'See Connection.max_connections. Null (or omitted) for no limit.'},
            'options': {'type': 'object', 'additionalProperties': True,
                        'description': 'Driver options (sslmode, jdbc_url, allowed_paths, ...) - any other field is '
                                       'refused (unknown_field). On PATCH, merged in; null removes one.'},
        },
        'additionalProperties': False,
    },
    'ConnectionList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('Connection')}},
    },
    'DeletedConnection': {
        'type': 'object', 'required': ['name', 'db', 'host', 'port', 'database', 'deleted_at', 'deleted_by', 'reason'],
        'properties': {
            'name': {'type': 'string'}, 'db': _NULLABLE_STRING, 'host': _NULLABLE_STRING,
            'port': {'oneOf': [{'type': 'integer'}, {'type': 'string'}], 'nullable': True},
            'database': _NULLABLE_STRING, 'deleted_at': _NULLABLE_STRING, 'deleted_by': _NULLABLE_STRING,
            'reason': _NULLABLE_STRING,
        },
    },
    'DeletedConnectionList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('DeletedConnection')}},
    },
    'ConnectionTest': {
        'type': 'object', 'required': ['elapsed_ms'], 'properties': {'elapsed_ms': {'type': 'number'}},
    },
    'DatabaseList': {
        'type': 'object', 'required': ['databases'],
        'properties': {'databases': {'type': 'array', 'items': {'type': 'string'}}},
    },
    'MaskRule': {
        'type': 'object', 'required': ['column', 'action'],
        'properties': {
            'column': {'type': 'string', 'description': 'A source column: table.column or schema.table.column, '
                                                        'with * as a wildcard - customers.email, *.phone.'},
            'action': {'type': 'string', 'enum': ['drop', 'null', 'mask', 'hash', 'keep']},
        },
    },
    'Grants': {
        'type': 'object',
        'required': ['connections', 'queries', 'collections', 'allow_writes', 'allowed_write_ops', 'allowed_tables',
                     'rate_limit', 'rate_limit_burst', 'allowed_ips', 'mask', 'max_concurrent', 'query_timeout',
                     'max_rows', 'quota', 'refuse_unknown_functions'],
        'properties': {
            'mask': {'type': 'array', 'nullable': True, 'items': _ref('MaskRule'),
                     'description': 'Column-masking rules applied to everything this caller receives.'},
            'connections': {'oneOf': [{'type': 'string', 'enum': ['*']},
                                      {'type': 'array', 'items': {'type': 'string'}}],
                            'description': '"*" for every connection, or a list of names (ad-hoc SQL and every '
                                           'saved query on them).'},
            'queries': {'oneOf': [{'type': 'string', 'enum': ['*']}, {'type': 'array', 'items': {'oneOf': [
                {'type': 'string'},
                {'type': 'object', 'required': ['name'],
                 'properties': {'name': {'type': 'string'}, 'allow_writes': {'type': 'boolean'}}}]}}],
                        'description': 'Saved queries runnable by name, independent of connections; an object entry '
                                       'can allow writes through that one query.'},
            'collections': {'type': 'array', 'items': {'type': 'string'},
                            'description': 'Every query in these collections, including ones filed there later.'},
            'allow_writes': {'type': 'boolean', 'description': 'Still capped by QUERYAPIGATE_ALLOW_WRITES.'},
            'allowed_write_ops': {'type': 'array', 'items': {'type': 'string'}, 'nullable': True},
            'allowed_tables': {'type': 'array', 'items': {'type': 'string'}, 'nullable': True},
            'refuse_unknown_functions': {
                'type': 'boolean',
                'description': 'With allowed_tables set, refuse any SQL that calls a function QueryAPIGate does not '
                               'recognise as a built-in (e.g. a database-defined UDF): what such a function reads '
                               "cannot be checked against the allowed tables, so it is blocked with 403 "
                               'table_not_allowed. No effect without allowed_tables.'},
            'rate_limit': {'type': 'string', 'nullable': True, 'description': 'e.g. 100/minute.'},
            'rate_limit_burst': {'type': 'integer', 'nullable': True, 'minimum': 1,
                                 'description': "How many of rate_limit's calls may come at once: the bucket's size, "
                                                "refilled at rate_limit's pace. Null for the whole count; at most "
                                                "rate_limit's count."},
            'allowed_ips': {'type': 'array', 'items': {'type': 'string'}, 'nullable': True,
                            'description': 'Addresses or CIDR ranges.'},
            'max_concurrent': {'type': 'integer', 'nullable': True, 'minimum': 1, 'maximum': 1000,
                               'description': "Queries this caller may have running at once, across instances; more "
                                              'get 429 too_many_concurrent (ADR 0011).'},
            'query_timeout': {'type': 'number', 'nullable': True, 'minimum': 0.1, 'maximum': 86400,
                              'description': "Seconds one query may run - narrows the server's, never widens it."},
            'max_rows': {'type': 'integer', 'nullable': True, 'minimum': 1, 'maximum': 10000000,
                         'description': "Rows one call may return (a page, a stream, an MCP result) - narrows the "
                                        "server's limit for that kind of call."},
            'quota': _ref('Quota'),
        },
    },
    'Quota': {
        'type': 'object', 'nullable': True, 'required': ['per'],
        'description': 'Calls and/or rows per calendar day or month, per caller (ADR 0011).',
        'properties': {'calls': {'type': 'integer', 'minimum': 1}, 'rows': {'type': 'integer', 'minimum': 1},
                       'per': {'type': 'string', 'enum': ['day', 'month']}},
    },
    'QuotaUsage': {
        'type': 'object', 'nullable': True,
        'required': ['per', 'period_start', 'resets_at', 'calls', 'rows', 'calls_limit', 'rows_limit'],
        'properties': {'per': {'type': 'string', 'enum': ['day', 'month']}, 'period_start': {'type': 'string'},
                       'resets_at': {'type': 'string'}, 'calls': {'type': 'integer'}, 'rows': {'type': 'integer'},
                       'calls_limit': {'type': 'integer', 'nullable': True},
                       'rows_limit': {'type': 'integer', 'nullable': True}},
    },
    'QuotaCounterList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': {
            'type': 'object', 'required': ['caller', 'per', 'period', 'calls', 'rows', 'updated_at'],
            'properties': {'caller': {'type': 'string'}, 'per': {'type': 'string', 'enum': ['day', 'month']},
                           'period': {'type': 'string', 'description': 'YYYY-MM-DD or YYYY-MM'},
                           'calls': {'type': 'integer'}, 'rows': {'type': 'integer'},
                           'updated_at': {'type': 'string', 'nullable': True}}}}},
    },
    'ApiKey': {
        'allOf': [_ref('Grants'), {
            'type': 'object',
            'required': ['name', 'active', 'expires_at', 'expired', 'created_at', 'created_from_role',
                         'last_used_at', 'previous_expires_at', 'previous_last_used_at', 'example', 'usage',
                         'effective_limits', 'usage_this_period'],
            'properties': {
                'name': {'type': 'string'}, 'active': {'type': 'boolean'},
                'expires_at': {'type': 'string', 'nullable': True,
                               'description': 'Valid through the end of this date.'},
                'expired': {'type': 'boolean'},
                'created_at': _NULLABLE_STRING, 'created_from_role': _NULLABLE_STRING,
                'last_used_at': _NULLABLE_STRING, 'example': {'type': 'boolean'},
                'previous_expires_at': {'type': 'string', 'nullable': True,
                                        'description': 'After a rotation: the old secret works until then. Null when '
                                                       'none works - never rotated, ended, or its grace is over.'},
                'previous_last_used_at': {'type': 'string', 'nullable': True,
                                          'description': 'When the old secret was last used, while it still '
                                                         'works - has the caller switched? (at most once a minute)'},
                'effective_limits': {
                    'type': 'object', 'required': ['max_concurrent', 'query_timeout', 'max_rows'],
                    'description': "What the key's limits come to against the server's own now: the smaller of each.",
                    'properties': {
                        'max_concurrent': {'type': 'integer', 'nullable': True},
                        'query_timeout': {'type': 'number', 'nullable': True},
                        'max_rows': {'type': 'object', 'required': ['page', 'stream', 'mcp'], 'properties': {
                            'page': {'type': 'integer'}, 'stream': {'type': 'integer', 'nullable': True},
                            'mcp': {'type': 'integer'}}}}},
                'usage_this_period': _ref('QuotaUsage'),
                'usage': {'type': 'object', 'required': ['queries', 'errors', 'rows'],
                          'properties': {'queries': {'type': 'integer'}, 'errors': {'type': 'integer'},
                                         'rows': {'type': 'integer'}}},
            }}],
    },
    'ApiKeyCreated': {
        'allOf': [_ref('ApiKey'), {
            'type': 'object', 'required': ['secret'],
            'properties': {'secret': {'type': 'string', 'description': 'Shown this once - it cannot be read again.'}},
        }],
    },
    'ApiKeyInput': {
        'type': 'object',
        'properties': {
            'name': {'type': 'string', 'description': 'Create only.'},
            'role': {'type': 'string', 'description': "Create only: copy this role's grants (no grant fields then)."},
            'active': {'type': 'boolean', 'description': 'Update only; false revokes the key at once.'},
            'expires_at': {'type': 'string', 'nullable': True},
            'connections': {}, 'queries': {}, 'collections': {'type': 'array', 'items': {'type': 'string'}},
            'allow_writes': {'type': 'boolean'},
            'allowed_write_ops': {'type': 'array', 'items': {'type': 'string'}, 'nullable': True},
            'allowed_tables': {'type': 'array', 'items': {'type': 'string'}, 'nullable': True},
            'refuse_unknown_functions': {'type': 'boolean',
                                         'description': 'See Grants.refuse_unknown_functions. Default false.'},
            'mask': {'type': 'array', 'items': _ref('MaskRule'), 'nullable': True},
            'rate_limit': {'type': 'string', 'nullable': True},
            'rate_limit_burst': {'type': 'integer', 'nullable': True, 'minimum': 1},
            'allowed_ips': {'type': 'array', 'items': {'type': 'string'}, 'nullable': True},
            'max_concurrent': {'type': 'integer', 'nullable': True, 'minimum': 1, 'maximum': 1000},
            'query_timeout': {'type': 'number', 'nullable': True, 'minimum': 0.1, 'maximum': 86400},
            'max_rows': {'type': 'integer', 'nullable': True, 'minimum': 1, 'maximum': 10000000},
            'quota': _ref('Quota'),
        },
    },
    'ApiKeyList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('ApiKey')}},
    },
    'Role': {
        'allOf': [_ref('Grants'), {
            'type': 'object', 'required': ['name', 'created_at', 'example', 'keys_created', 'require_claim_binding'],
            'properties': {'name': {'type': 'string'}, 'created_at': _NULLABLE_STRING, 'example': {'type': 'boolean'},
                           'keys_created': {'type': 'integer', 'description': 'Keys created from this role.'},
                           'require_claim_binding': {
                               'type': 'boolean',
                               'description': 'Signed-in users with this role run only saved queries that take a '
                                              'parameter from their sign-in token (from_claim), reached by name or '
                                              'collection - no connection, no ad-hoc SQL. Roles only: not copied '
                                              'onto a key created from the role.'}},
        }],
    },
    'RoleInput': {
        'type': 'object',
        'properties': {
            'name': {'type': 'string', 'description': 'Create only.'},
            'connections': {}, 'queries': {}, 'collections': {'type': 'array', 'items': {'type': 'string'}},
            'allow_writes': {'type': 'boolean'},
            'allowed_write_ops': {'type': 'array', 'items': {'type': 'string'}, 'nullable': True},
            'allowed_tables': {'type': 'array', 'items': {'type': 'string'}, 'nullable': True},
            'refuse_unknown_functions': {'type': 'boolean',
                                         'description': 'See Grants.refuse_unknown_functions. Default false.'},
            'mask': {'type': 'array', 'items': _ref('MaskRule'), 'nullable': True},
            'rate_limit': {'type': 'string', 'nullable': True},
            'rate_limit_burst': {'type': 'integer', 'nullable': True, 'minimum': 1},
            'allowed_ips': {'type': 'array', 'items': {'type': 'string'}, 'nullable': True},
            'max_concurrent': {'type': 'integer', 'nullable': True, 'minimum': 1, 'maximum': 1000},
            'query_timeout': {'type': 'number', 'nullable': True, 'minimum': 0.1, 'maximum': 86400},
            'max_rows': {'type': 'integer', 'nullable': True, 'minimum': 1, 'maximum': 10000000},
            'quota': _ref('Quota'),
            'require_claim_binding': {'type': 'boolean',
                                      'description': 'See Role.require_claim_binding. Default false.'},
        },
    },
    'RoleList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('Role')}},
    },
    'Schema': {
        'type': 'object', 'required': ['tables', 'truncated'],
        'properties': {
            'truncated': {'type': 'boolean'},
            'tables': {'type': 'array', 'items': {
                'type': 'object', 'required': ['name', 'type', 'columns'],
                'properties': {
                    'name': {'type': 'string'}, 'schema': {'type': 'string', 'nullable': True},
                    'type': {'type': 'string'},
                    'description': {'type': 'string', 'description': 'What the table holds, when described.'},
                    'columns': {'type': 'array', 'items': {
                        'type': 'object', 'required': ['name', 'type'],
                        'properties': {'name': {'type': 'string'}, 'type': {'type': 'string', 'nullable': True},
                                       'nullable': {'type': 'boolean'}, 'position': {'type': 'integer'},
                                       'primary_key': {'type': 'boolean'},
                                       'foreign_key': {'type': 'object', 'nullable': True,
                                                       'additionalProperties': True},
                                       'description': {'type': 'string',
                                                       'description': 'What the column means, when described.'},
                                       'masked': {'type': 'string', 'description': "Over REST and MCP: what the "
                                                  "caller's masking rules do to it (hash, mask, null, drop, or "
                                                  "refused)."}}}},
                }}},
            'notes': {'type': 'string', 'description': "The connection's own notes - joins, metric definitions."},
        },
    },
    'Description': {
        'type': 'object', 'required': ['table', 'column', 'description', 'source', 'updated_at', 'updated_by'],
        'properties': {
            'table': {'type': 'string', 'nullable': True, 'description': "null: the connection's own notes."},
            'column': {'type': 'string', 'nullable': True, 'description': "null: the table's own description."},
            'description': {'type': 'string'},
            'source': {'type': 'string', 'enum': ['written', 'database'],
                       'description': "written by a person, or imported from the database's comments"},
            'updated_at': {'type': 'string'}, 'updated_by': _NULLABLE_STRING,
        },
    },
    'DescriptionList': {
        'type': 'object', 'required': ['items'],
        'properties': {'items': {'type': 'array', 'items': _ref('Description')}},
    },
    'DescriptionImport': {
        'allOf': [_ref('DescriptionList'), {
            'type': 'object', 'required': ['found', 'imported', 'kept'],
            'properties': {'found': {'type': 'integer', 'description': 'Comments found in the database.'},
                           'imported': {'type': 'integer', 'description': 'Descriptions added or changed.'},
                           'kept': {'type': 'integer',
                                    'description': 'Left as they were - unchanged, or written by a person.'}},
        }],
    },
}


# A metrics read's custom range, in place of its window (runcounts.span()).
_RANGE = (
    {'name': 'from', 'in': 'query', 'schema': {'type': 'string'},
     'description': "A custom range's start, such as 2026-12-04T10:00 - on the server's clock unless it has an "
                    'offset; down to its hour. With `to`, in place of `window`; counts go back 400 days.'},
    {'name': 'to', 'in': 'query', 'schema': {'type': 'string'},
     'description': "A custom range's end, not included - up to the next whole hour, and no later than now."},
)


def _op(summary, responses, parameters=(), body=None, description=None):
    op = {'summary': summary, 'tags': [TAG], 'responses': {**responses, **_ERRORS}}
    if parameters:
        op['parameters'] = list(parameters)
    if body is not None:
        op['requestBody'] = {'required': True, **_json(body)}
    if description:
        op['description'] = description
    return op


_ID = {'name': 'id', 'in': 'path', 'required': True, 'schema': {'type': 'string'}}
_ADMIN = {'name': 'admin', 'in': 'path', 'required': True, 'schema': {'type': 'string'},
          'description': "An administrator's name."}
_PRUNE = {'name': 'prune', 'in': 'query', 'schema': {'type': 'boolean'},
          'description': 'Also delete what a file manages and this one no longer has - never what was made in the '
                         'Console or this API.'}
_QUERY = _ok(_ref('Query'), etag=True)
_CONNECTION = _ok(_ref('ConnectionDetail'), etag=True)
_UNREACHABLE = {'502': {'description': "Couldn't reach the database (code connection_failed)",
                        **_json(_ref('V1Error'))}}

PATHS = {
    '/api/v1/queries': {
        'get': _op('List saved queries', {'200': _ok(_ref('QueryList'))}, parameters=[
            {'name': 'search', 'in': 'query', 'schema': {'type': 'string'},
             'description': 'Matches name, description or a tag.'},
            {'name': 'collection', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'connection', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'status', 'in': 'query', 'schema': {'type': 'string', 'enum': ['published', 'unpublished',
                                                                                     'draft']}}]),
        'post': _op('Create a saved query (its first version is a draft unless publish is true)',
                    {'201': _QUERY, **_CONFLICT}, body=_ref('QueryCreateInput')),
    },
    '/api/v1/queries/validate': {
        'post': _op('Check a definition without saving it', {'200': _ok(_ref('ValidationResult'))},
                    body=_ref('QueryVersionInput')),
    },
    '/api/v1/queries/{name}': {
        'get': _op('Get a saved query with all its versions', {'200': _QUERY}, parameters=[_NAME]),
        'patch': _op("Change a query's collection", {'200': _QUERY, **_PRECONDITION}, parameters=[_NAME, _IF_MATCH],
                     body={'type': 'object', 'properties': {'collection': _NULLABLE_STRING}}),
        'delete': _op('Delete a saved query and every version', {'204': {'description': 'Deleted'}, **_PRECONDITION},
                      parameters=[_NAME, _IF_MATCH]),
    },
    '/api/v1/queries/{name}/versions': {
        'post': _op('Add a version (a draft unless publish is true)', {'201': _QUERY, **_PRECONDITION},
                    parameters=[_NAME, _IF_MATCH], body=_ref('QueryVersionInput')),
    },
    '/api/v1/queries/{name}/versions/{version}/flow': {
        'get': _op('The tables and joins its SQL touches, the columns it reads, where its parameters are used, '
                   'where each result column comes from, and the SQL formatted (best effort)',
                   {'200': _ok(_ref('QueryFlow'))}, parameters=[_NAME, _VERSION]),
    },
    '/api/v1/queries/{name}/versions/{version}/describe': {
        'post': _op("Describe a version's result columns again (ADR 0034, experimental) - after a schema change behind "
                    'it, or a describe that failed', {'200': _QUERY}, parameters=[_NAME, _VERSION]),
    },
    '/api/v1/queries/{name}/versions/{version}/plan': {
        'post': _op("Check a version's query plan (experimental): EXPLAIN, never run, for reading a big table whole, "
                    'sorting one, or an index left unused - warnings only, nothing is blocked',
                    {'200': _ok(_ref('QueryPlanCheck'))},
                    parameters=[_NAME, _VERSION,
                                {'name': 'rows', 'in': 'query', 'schema': {'type': 'integer', 'minimum': 1,
                                                                           'default': 10000},
                                 'description': 'A table at least this big is a finding.'}]),
    },
    '/api/v1/queries/{name}/versions/{version}': {
        'get': _op('Get one version', {'200': _ok(_ref('QueryVersion'))}, parameters=[_NAME, _VERSION]),
        'patch': _op("Change a version's cache_ttl, its MCP exposure (mcp), whether history keeps parameter values "
                     "(record_parameters), the query's own limits or its lifecycle",
                     {'200': _QUERY, **_PRECONDITION},
                     parameters=[_NAME, _VERSION, _IF_MATCH],
                     body={'type': 'object', 'properties': {'cache_ttl': {'type': 'integer', 'nullable': True},
                                                            'mcp': {'type': 'boolean'},
                                                            'record_parameters': {'type': 'boolean'},
                                                            **_QUERY_LIMITS,
                                                            **_LIFECYCLE}}),
        'delete': _op('Delete one version (publishing an older one if it was the published version)',
                      {'200': _QUERY, '204': {'description': 'Deleted the last version, and so the query'},
                       **_PRECONDITION}, parameters=[_NAME, _VERSION, _IF_MATCH]),
    },
    '/api/v1/queries/{name}/publish': {
        'post': _op('Publish a version - a draft, or an older version to roll back', {'200': _QUERY, **_PRECONDITION},
                    parameters=[_NAME, _IF_MATCH],
                    body={'type': 'object', 'required': ['version'], 'properties': {'version': {'type': 'integer'}}}),
    },
    '/api/v1/queries/{name}/unpublish': {
        'post': _op('Stop serving the query (every version is kept)', {'200': _QUERY, **_PRECONDITION},
                    parameters=[_NAME, _IF_MATCH]),
    },
    '/api/v1/queries/{name}/history': {
        'get': _op("This query's runs, newest first", {'200': _ok(_ref('HistoryPage'))}, parameters=[
            _NAME,
            {'name': 'version', 'in': 'query', 'schema': {'type': 'integer'}},
            {'name': 'status', 'in': 'query', 'schema': {'type': 'string', 'enum': ['success', 'error']}},
            {'name': 'key', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'since', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'until', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'limit', 'in': 'query', 'schema': {'type': 'integer', 'default': 50}},
            {'name': 'cursor', 'in': 'query', 'schema': {'type': 'string'}}]),
    },
    '/api/v1/queries/{name}/stats': {
        'get': _op("This query's figures - runs, errors, durations, runs per day - from every run counted",
                   {'200': _ok(_ref('QueryStats'))}, parameters=[
            _NAME,
            {'name': 'version', 'in': 'query', 'schema': {'type': 'integer'},
             'description': 'One version; every version without it.'}]),
    },
    '/api/v1/queries/{name}/metrics': {
        'get': _op("This query's availability, latency percentiles, activity, callers and doors over a window",
                   {'200': _ok(_ref('QueryMetrics'))}, parameters=[
            _NAME,
            {'name': 'version', 'in': 'query', 'schema': {'type': 'integer'},
             'description': 'One version; every version without it.'},
            {'name': 'window', 'in': 'query', 'schema': {'type': 'string', 'enum': ['24h', '7d', '30d', '90d'],
                                                         'default': '24h'}},
            *_RANGE]),
    },
    '/api/v1/metrics': {
        'get': _op("Every saved query together: availability, latency percentiles, activity, runs by query, callers "
                   'and doors over a window', {'200': _ok(_ref('RunMetrics'))}, parameters=[
            {'name': 'window', 'in': 'query', 'schema': {'type': 'string', 'enum': ['24h', '7d', '30d', '90d'],
                                                         'default': '24h'}},
            *_RANGE],
                   description="The workspace's runs, read from every run counted (as a query's /metrics is) - on "
                               "PostgreSQL every instance's. Needs a role that may observe."),
    },
    '/api/v1/history': {
        'get': _op('Every run - of a saved query, or ad-hoc SQL - newest first', {'200': _ok(_ref('HistoryPage'))},
                   parameters=[
            {'name': 'query', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'kind', 'in': 'query', 'schema': {'type': 'string', 'enum': ['saved', 'adhoc']}},
            {'name': 'version', 'in': 'query', 'schema': {'type': 'integer'}},
            {'name': 'status', 'in': 'query', 'schema': {'type': 'string', 'enum': ['success', 'error']}},
            {'name': 'key', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'since', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'until', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'limit', 'in': 'query', 'schema': {'type': 'integer', 'default': 100}},
            {'name': 'cursor', 'in': 'query', 'schema': {'type': 'string'}}]),
        'delete': _op("Forget a person: every run by a caller, and its usage counts", {'200': _ok(_ref('Forgotten'))},
                      parameters=[{'name': 'caller', 'in': 'query', 'required': True, 'schema': {'type': 'string'},
                                   'description': 'A key name, or jwt:<subject> for a signed-in person.'},
                                  {'name': 'dry_run', 'in': 'query', 'schema': {'type': 'boolean'},
                                   'description': 'Count what would go; delete nothing.'}],
                      description='For a request to erase a person\'s data (ADR 0016). Recorded in the audit log as '
                                  '`forget_caller`, by the caller\'s SHA-256, not its name. Their quota\'s count for '
                                  'the period starts again. Owners only (`history.forget`).'),
    },
    '/api/v1/me': {
        'get': _op('Who you are: your name, role and what it may do', {'200': _ok(_ref('Me'))}),
    },
    '/api/v1/alerts': {
        'get': _op('What needs attention now - expiring keys, failing connections, slow or failing queries, '
                   'rate limits being hit - most severe first', {'200': _ok(_ref('AlertList'))}),
    },
    '/api/v1/security/posture': {
        'get': _op('Security posture: what could be safer, check by check, with what to change - and a score',
                   {'200': _ok(_ref('SecurityPosture'))}),
    },
    '/api/v1/write-requests': {
        'get': _op('Writes AI agents asked to make over MCP, newest first (ADR 0008)',
                   {'200': _ok(_ref('WriteRequestList'))}, parameters=[
                       {'name': 'status', 'in': 'query', 'required': False, 'schema': {'type': 'string'},
                        'description': 'pending, approved, running, done, failed, rejected or expired.'},
                       {'name': 'limit', 'in': 'query', 'schema': {'type': 'integer', 'minimum': 1, 'maximum': 1000,
                                                                    'default': 200}},
                       {'name': 'cursor', 'in': 'query', 'schema': {'type': 'string'},
                        'description': "The last page's next_cursor."}]),
    },
    '/api/v1/write-requests/{id}': {
        'get': _op('One write request: who asked, the SQL, the exact arguments, what happened',
                   {'200': _ok(_ref('WriteRequest'))}, parameters=[_ID]),
    },
    '/api/v1/write-requests/{id}/approve': {
        'post': _op('Approve a pending write: the agent may run it once, with these arguments, before it expires',
                    {'200': _ok(_ref('WriteRequest'))}, parameters=[_ID]),
    },
    '/api/v1/write-requests/{id}/reject': {
        'post': _op('Reject a pending write, with an optional reason the agent is told',
                    {'200': _ok(_ref('WriteRequest'))}, parameters=[_ID],
                    body={'type': 'object', 'properties': {'reason': {'type': 'string', 'maxLength': 500}}}),
    },
    '/api/v1/usage/agents': {
        'get': _op('What each AI agent did over MCP - calls, rows, refusals, masking, its frequent statements',
                   {'200': _ok(_ref('AgentUsageList'))}, parameters=[
                       {'name': 'since', 'in': 'query', 'required': False, 'schema': {'type': 'string'},
                        'description': 'A date or a time, inclusive; default 24 hours ago.'},
                       {'name': 'until', 'in': 'query', 'required': False, 'schema': {'type': 'string'},
                        'description': 'A date or a time, exclusive; default now.'},
                       {'name': 'hours', 'in': 'query', 'required': False, 'schema': {'type': 'integer'},
                        'description': "Instead of since: the last this many hours, by the server's clock."}]),
    },
    '/api/v1/instances': {
        'get': _op('The processes using this store now - serve, mcp and events, seen in the last 90 seconds - and '
                   'what looks wrong about them', {'200': _ok(_ref('InstanceList'))}),
    },
    '/api/v1/audit': {
        'get': _op('Administrative changes, newest first', {'200': _ok(_ref('AuditLog'))}, parameters=[
            {'name': 'action', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'actor', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'target', 'in': 'query', 'schema': {'type': 'string'}},
            {'name': 'q', 'in': 'query', 'schema': {'type': 'string'},
             'description': 'Matches the time, actor or target.'},
            {'name': 'workspace', 'in': 'query', 'schema': {'type': 'string'},
             'description': "A server-wide role's filter: one workspace's entries. A role in a workspace always "
                            "reads that workspace's only."},
            {'name': 'limit', 'in': 'query', 'schema': {'type': 'integer', 'minimum': 1, 'maximum': 1000,
                                                         'default': 1000}},
            {'name': 'cursor', 'in': 'query', 'schema': {'type': 'string'},
             'description': "The last page's next_cursor."}]),
    },
    '/api/v1/audit/delivery': {
        'get': _op("Each SIEM output's progress: delivered up to which audit entry, how far behind, its last error",
                   {'200': _ok({'type': 'object', 'required': ['items'], 'properties': {'items': {
                       'type': 'array', 'items': {'type': 'object', 'properties': {
                           'output': {'type': 'string', 'enum': ['syslog', 'otlp']},
                           'target': {'type': 'string'}, 'delivered_seq': {'type': 'integer', 'nullable': True},
                           'head_seq': {'type': 'integer'}, 'behind': {'type': 'integer'},
                           'oldest_undelivered_at': {'type': 'string', 'nullable': True},
                           'last_delivered_at': {'type': 'string', 'nullable': True},
                           'last_error': {'type': 'string', 'nullable': True},
                           'last_error_at': {'type': 'string', 'nullable': True},
                           'instance': {'type': 'string', 'nullable': True,
                                        'description': 'The instance delivering it now.'}}}}}})}),
    },
    '/api/v1/audit/verify': {
        'get': _op("Walk the audit log's hash chain: intact, or the first entry that isn't",
                   {'200': _ok(_ref('AuditVerify'))}),
    },
    '/api/v1/cache/entries': {
        'get': _op('What is in the response cache now, soonest to expire first', {'200': _ok(_ref('CacheEntryList'))}),
        'delete': _op('Evict every entry', {'204': {'description': 'Cleared'}}),
    },
    '/api/v1/cache/entries/{key}': {
        'get': _op('The cached body, with its real content type', {'200': {
            'description': 'The body, exactly as a caller receives it on a hit',
            'content': {'*/*': {'schema': {'type': 'string', 'format': 'binary'}}}}},
            parameters=[{'name': 'key', 'in': 'path', 'required': True, 'schema': {'type': 'string'}}]),
        'delete': _op('Evict one entry', {'204': {'description': 'Evicted'}},
                      parameters=[{'name': 'key', 'in': 'path', 'required': True, 'schema': {'type': 'string'}}]),
    },
    '/api/v1/collections': {
        'get': _op('Every collection with its queries and who reaches it, and the queries in none',
                   {'200': _ok(_ref('CollectionList'))}),
    },
    '/api/v1/collections/import': {
        'post': _op('Import a collection bundle - checked whole, then all or nothing; dry_run to preview',
                    {'200': _ok(_ref('CollectionImport')), **_CONFLICT},
                    body={'type': 'object', 'required': ['bundle'],
                          'properties': {
                              'bundle': {'type': 'object', 'additionalProperties': True,
                                         'description': 'What `queryapigate collection export` writes '
                                                        '(format queryapigate-collection, version 1 or 2).'},
                              'on_conflict': {'type': 'string', 'enum': ['fail', 'skip', 'new-version'],
                                              'default': 'fail',
                                              'description': 'A query that already exists: stop the import, '
                                                             'leave it as it is, or add a version to it.'},
                              'collection': {'type': 'string', 'nullable': True,
                                             'description': "File them here instead of the bundle's collection."},
                              'dry_run': {'type': 'boolean', 'default': False}}}),
    },
    '/api/v1/collections/{name}': {
        'patch': _op('Rename it (into an existing one only with merge: true); grants follow',
                     {'200': _ok(_ref('CollectionRenamed')), **_CONFLICT}, parameters=[_NAME],
                     body={'type': 'object', 'required': ['name'],
                           'properties': {'name': {'type': 'string'}, 'merge': {'type': 'boolean'}}}),
    },
    '/api/v1/collections/{name}/postman': {
        'get': _op('The collection as a Postman Collection v2.1 file',
                   {'200': _ok({'type': 'object', 'additionalProperties': True})}, parameters=[_NAME]),
    },
    '/api/v1/examples': {
        'get': _op('Whether the example APIs are installed', {'200': _ok(_ref('ExamplesStatus'))}),
        'post': _op("Install the example APIs; the response carries the example keys' secrets, shown this once",
                    {'200': _ok(_ref('ExamplesLoaded')), **_CONFLICT},
                    body={'type': 'object', 'properties': {'scenarios': {
                        'type': 'array', 'items': {'type': 'string', 'enum': list(EXAMPLE_SCENARIOS)},
                        'description': 'Only these scenarios, each with what it needs (the executive role brings '
                                       'the two collections it spans). Left out: all of them. Loading the rest '
                                       'later completes them.'}}},
                    description='With no body, or no `scenarios`, every scenario. An unknown scenario is `400 '
                                'invalid_body`, changing nothing.'),
        'delete': _op('Remove exactly what is marked as an example', {'200': _ok(_ref('ExamplesRemoved'))}),
    },
    '/api/v1/settings': {
        'get': _op("The server's effective configuration, by section (read-only)",
                   {'200': _ok(_ref('SettingsList'))}),
    },
    '/api/v1/usage/quotas': {
        'get': _op("Every caller's calls and rows this day and this month - what usage quotas count",
                   {'200': _ok(_ref('QuotaCounterList'))}),
    },
    '/api/v1/settings/rekey': {
        'post': _op('Re-encrypt every stored password under the first key in QUERYAPIGATE_ENCRYPTION_KEY, so the '
                    'others can be removed - or, with `check`, only say how many are under each key',
                    {'200': _ok(_ref('EncryptionKeys')),
                     '409': {'description': 'No key is set (`secret_key_required`), or a password no listed key '
                                            'decrypts (`password_undecryptable`, nothing changed)',
                             **_json(_ref('V1Error'))}},
                    body={'type': 'object', 'properties': {'check': {'type': 'boolean', 'default': False}}},
                    description='All or nothing, in one transaction; running it again is harmless. Owners only '
                                '(`secrets.rotate`). Recorded in the audit log as `rekey`, with counts only.'),
    },
    '/api/v1/config/diff': {
        'post': _op('What applying a configuration file would change, field by field - nothing is written',
                    {'200': _ok(_ref('ConfigDiff'))}, parameters=[_PRUNE], body=_ref('ConfigFile'),
                    description='The file as JSON, or as YAML with `Content-Type: application/yaml`. A file with '
                                'problems answers 400 `invalid_config`, listing every one in `problems`. Owners '
                                'only (`config.apply`).'),
    },
    '/api/v1/config/export': {
        'get': _op('The server - this workspace - as a configuration file',
                   {'200': _ok({'type': 'object', 'required': ['document', 'variables', 'skipped'], 'properties': {
                       'document': _ref('ConfigFile'),
                       'variables': {'type': 'array', 'items': {'type': 'object'},
                                     'description': 'Each ${VAR} the file names for a password the store held as a '
                                                    'value: set it where the file is applied.'},
                       'skipped': {'type': 'array', 'items': {'type': 'string'},
                                   'description': 'Saved queries with no published version, which a file leaves '
                                                  'out.'}}})},
                   parameters=[{'name': 'kinds', 'in': 'query', 'schema': {'type': 'string'},
                                'description': 'Only these, comma-separated: connections, destinations, queries, '
                                               'roles, api_keys, descriptions, exports. Default: all.'},
                               {'name': 'examples', 'in': 'query', 'schema': {'type': 'boolean'},
                                'description': 'Include the bundled examples too.'}],
                   description='As `queryapigate config export` writes it: passwords as ${VAR} references, keys as '
                               'their hashes, never a secret. What `queryapigate config promote` reads. Owners only '
                               '(`config.apply`).'),
    },
    '/api/v1/config/managed': {
        'get': _op('What a configuration file manages, and whether the server takes changes to it only from a file',
                   {'200': _ok(_ref('ConfigManaged'))},
                   description='With `locked` (QUERYAPIGATE_CONFIG_LOCKED), changing any of these through this '
                               'API answers 409 `config_managed`.'),
    },
    '/api/v1/config/apply': {
        'post': _op('Make the server match a configuration file, all or nothing',
                    {'200': _ok(_ref('ConfigApplied'))}, body=_ref('ConfigFile'),
                    parameters=[_PRUNE, {'name': 'dry_run', 'in': 'query', 'schema': {'type': 'boolean'},
                                         'description': 'Say what would change; change nothing.'}],
                    description='In one transaction: every change is made through the same rules as the rest of '
                                'this API and audited (`via: config`), under one `config_applied` entry with the '
                                "file's hash. A problem at any step changes nothing. Owners only (`config.apply`)."),
    },
    '/api/v1/mcp/status': {
        'get': _op("Whether the MCP server's port answers (a TCP connect, run only when asked)",
                   {'200': _ok(_ref('McpStatus'))}),
    },
    '/api/v1/mcp/tools': {
        'get': _op('What tools/list returns for an unrestricted caller', {'200': _ok(_ref('McpToolList'))}),
    },
    '/api/v1/mcp/server': {
        'get': _op("How the MCP server is set up: port, public URL, how agents sign in, its row cap",
                   {'200': _ok(_ref('McpServer'))}),
    },
    '/api/v1/api-keys/{name}/mcp-tools': {
        'get': _op('What tools/list returns to an agent using this key', {'200': _ok(_ref('McpToolList'))},
                   parameters=[_NAME]),
    },
    '/api/v1/roles/{name}/mcp-tools': {
        'get': _op('What tools/list returns to an agent signed in with this role', {'200': _ok(_ref('McpToolList'))},
                   parameters=[_NAME]),
    },
    '/api/v1/api-keys': {
        'get': _op('List API keys (grants, status, expiry, last use, usage - never secrets)',
                   {'200': _ok(_ref('ApiKeyList'))}),
        'post': _op('Create an API key; the response carries its secret, shown this once',
                    {'201': _ok(_ref('ApiKeyCreated'), etag=True), **_CONFLICT}, body=_ref('ApiKeyInput')),
    },
    '/api/v1/api-keys/{name}': {
        'get': _op('Get an API key', {'200': _ok(_ref('ApiKey'), etag=True)}, parameters=[_NAME]),
        'patch': _op('Change some of its grants, its expiry, or active (false revokes it)',
                     {'200': _ok(_ref('ApiKey'), etag=True), **_PRECONDITION}, parameters=[_NAME, _IF_MATCH],
                     body=_ref('ApiKeyInput')),
        'delete': _op('Revoke and remove it', {'204': {'description': 'Revoked'}, **_PRECONDITION},
                      parameters=[_NAME, _IF_MATCH]),
    },
    '/api/v1/api-keys/{name}/rotate': {
        'post': _op("Reissue the key's secret: a new one, shown this once, and the old one still working for "
                    '`grace_minutes`', {'200': _ok(_ref('ApiKeyCreated'), etag=True),
                                        '409': {'description': 'An old secret from the last rotation still works '
                                                               '(`key_rotation_pending`) - end it first',
                                                **_json(_ref('V1Error'))}},
                    parameters=[_NAME],
                    body={'type': 'object', 'properties': {'grace_minutes': {
                        'type': 'integer', 'minimum': 0, 'maximum': 10080, 'default': 60,
                        'description': 'How long the old secret keeps working; 0 stops it at once.'}}},
                    description='Name, grants, expiry and history stay the same; `allowed_ips`, expiry and the rate '
                                'limit apply to both secrets alike (ADR 0009). Audited as `rotate_api_key`.'),
    },
    '/api/v1/api-keys/{name}/previous': {
        'delete': _op('Stop the old secret now, before its grace period ends', {'200': _ok(_ref('ApiKey'), etag=True)},
                      parameters=[_NAME], description='404 `previous_secret_not_found` when no old secret works.'),
    },
    '/api/v1/destinations': {
        'get': _op('List destinations - where exports may write (secrets masked)',
                   {'200': _ok(_ref('DestinationList'))}),
        'post': _op('Create a destination: a bucket prefix or folder, and the credentials to write there',
                    {'201': _ok(_ref('Destination'), etag=True), **_CONFLICT}, body=_ref('DestinationInput')),
    },
    '/api/v1/destinations/test': {
        'post': _op('Write a probe object with fields not saved yet', {'200': _ok(_ref('DestinationTest'))},
                    body=_ref('DestinationInput')),
    },
    '/api/v1/destinations/{name}': {
        'get': _op('Get a destination', {'200': _ok(_ref('Destination'), etag=True)}, parameters=[_NAME]),
        'patch': _op('Change some of its fields', {'200': _ok(_ref('Destination'), etag=True), **_PRECONDITION},
                     parameters=[_NAME, _IF_MATCH], body=_ref('DestinationInput')),
        'delete': _op('Remove it - refused while an export writes there',
                      {'204': {'description': 'Removed'}, **_PRECONDITION, **_CONFLICT},
                      parameters=[_NAME, _IF_MATCH]),
    },
    '/api/v1/destinations/{name}/test': {
        'post': _op('Write a probe object under its prefix: url, credentials and permission at once',
                    {'200': _ok(_ref('DestinationTest'))}, parameters=[_NAME]),
    },
    '/api/v1/cdc-sources': {
        'get': _op('List CDC sources - the Debezium Servers that tell live queries what changed (never a secret)',
                   {'200': _ok(_ref('CdcSourceList'))}),
        'post': _op('Create a CDC source, with a new secret shown this once',
                    {'201': _ok(_ref('CdcSourceWithSecret'), etag=True), **_CONFLICT}, body=_ref('CdcSourceInput'),
                    description='The secret is generated, never given. 409 `cdc_source_exists` for a name taken - '
                                'here, or by QUERYAPIGATE_CDC_SOURCES. Audited as `create_cdc_source`, without '
                                'the secret.'),
    },
    '/api/v1/cdc-sources/{name}': {
        'get': _op('Get a CDC source', {'200': _ok(_ref('CdcSource'), etag=True)}, parameters=[_NAME]),
        'patch': _op('Change its connection or server_name', {'200': _ok(_ref('CdcSource'), etag=True),
                                                             **_PRECONDITION, **_CONFLICT},
                     parameters=[_NAME, _IF_MATCH], body=_ref('CdcSourceInput'),
                     description='409 `cdc_source_managed` for a source from QUERYAPIGATE_CDC_SOURCES.'),
        'delete': _op("Remove it - Debezium's next post answers 404",
                      {'204': {'description': 'Removed'}, **_PRECONDITION, **_CONFLICT},
                      parameters=[_NAME, _IF_MATCH]),
    },
    '/api/v1/cdc-sources/{name}/rotate': {
        'post': _op("Reissue the source's secret: a new one, shown this once, and the old one still working for "
                    '`grace_minutes`', {'200': _ok(_ref('CdcSourceWithSecret'), etag=True),
                                        '409': {'description': 'The secret before the last rotation still works '
                                                               '(`cdc_source_rotation_pending`) - end it first',
                                                **_json(_ref('V1Error'))}},
                    parameters=[_NAME],
                    body={'type': 'object', 'properties': {'grace_minutes': {
                        'type': 'integer', 'minimum': 0, 'maximum': 10080, 'default': 60,
                        'description': 'How long the old secret keeps working; 0 stops it at once.'}}},
                    description='A post signed with either secret is accepted until then, so Debezium can be '
                                'restarted with the new one at any point. Audited as `rotate_cdc_source_secret`.'),
    },
    '/api/v1/cdc-sources/{name}/previous': {
        'delete': _op('Stop the old secret now, before its grace period ends',
                      {'200': _ok(_ref('CdcSource'), etag=True)}, parameters=[_NAME]),
    },
    '/api/v1/jobs': {
        'get': _op("List the caller's async jobs, newest first - every job of the workspace for an administrator "
                   'with `jobs.read`', {'200': _ok(_ref('JobList'))},
                   parameters=[{'name': n, 'in': 'query', 'required': False, 'schema': schema}
                               for n, schema in (('status', {'type': 'string', 'enum': ['queued', 'running',
                                                                                        'succeeded', 'failed',
                                                                                        'cancelled']}),
                                                 ('query', {'type': 'string'}),
                                                 ('limit', {'type': 'integer', 'minimum': 1, 'maximum': 200,
                                                            'default': 50}),
                                                 ('cursor', {'type': 'string'}),
                                                 ('mine', {'type': 'boolean',
                                                           'description': "An administrator's own jobs only."}))],
                   description='Any caller - a key, a signed-in user, an administrator - for their own jobs. Started '
                               'by a call to /q/ or /execute_sql sent with `Prefer: respond-async`. 404 '
                               '`jobs_disabled` with QUERYAPIGATE_JOBS off.'),
    },
    '/api/v1/jobs/{id}': {
        'get': _op('Get an async job: its status, and where its result is once it has one',
                   {'200': _ok(_ref('Job'))}, parameters=[_ID],
                   description='404 `job_not_found` for another caller\'s job, as for one that never existed - but '
                               'an administrator with `jobs.read` sees its status (never its `request` or rows). '
                               '`Retry-After` while it is queued or running.'),
        'delete': _op('Cancel an async job: a queued one never runs, a running one stops at its next row',
                      {'200': _ok(_ref('Job')), '202': _ok(_ref('Job'), 'Cancel asked of the running job'),
                       '409': {'description': 'Already ended (`job_finished`)', **_json(_ref('V1Error'))}},
                      parameters=[_ID],
                      description="The caller's own, or any of the workspace's with `jobs.cancel` (audited as "
                                  '`cancel_job`). A write already committed stays committed.'),
    },
    '/api/v1/jobs/{id}/result': {
        'get': _op("An async job's result, as the call would have sent it - its caller's alone",
                   {'200': {'description': 'The result, in the format the job asked for (gzipped as stored to a '
                                           'client that accepts gzip)',
                            'content': {'application/json': {}, 'application/x-ndjson': {}, 'text/csv': {},
                                        'text/tab-separated-values': {}, 'application/vnd.apache.parquet': {}}},
                    '409': {'description': 'No result: not succeeded (`job_not_succeeded`)', **_json(_ref('V1Error'))},
                    '410': {'description': 'Forgotten after QUERYAPIGATE_JOB_RETENTION_HOURS (`job_result_expired`)',
                            **_json(_ref('V1Error'))}},
                   parameters=[_ID]),
    },
    '/api/v1/webhooks': {
        'get': _op("List the workspace's webhooks and how their delivery stands (never a secret)",
                   {'200': _ok(_ref('WebhookList'))}),
        'post': _op('Create a webhook, with a new signing secret shown this once',
                    {'201': _ok(_ref('WebhookWithSecret'), etag=True), **_CONFLICT}, body=_ref('WebhookInput'),
                    description='409 `webhook_exists` for a name taken. 400 `invalid_url`, or '
                                '`webhook_target_refused` for an address that is not public. Audited as '
                                '`create_webhook`, without the secret. Works with QUERYAPIGATE_WEBHOOKS off: '
                                'the webhook waits until it is on.'),
    },
    '/api/v1/webhooks/{name}': {
        'get': _op('Get a webhook', {'200': _ok(_ref('Webhook'), etag=True)}, parameters=[_NAME]),
        'patch': _op('Change its url, types, filters, active, as_key or description',
                     {'200': _ok(_ref('Webhook'), etag=True), **_PRECONDITION},
                     parameters=[_NAME, _IF_MATCH], body=_ref('WebhookInput')),
        'delete': _op('Remove it', {'204': {'description': 'Removed'}, **_PRECONDITION},
                      parameters=[_NAME, _IF_MATCH]),
    },
    '/api/v1/webhooks/{name}/rotate': {
        'post': _op("Reissue the webhook's secret: a new one, shown this once, and the old one also signing for "
                    '`grace_minutes`', {'200': _ok(_ref('WebhookWithSecret'), etag=True),
                                        '409': {'description': 'The secret before the last rotation still signs '
                                                               '(`webhook_rotation_pending`) - end it first',
                                                **_json(_ref('V1Error'))}},
                    parameters=[_NAME],
                    body={'type': 'object', 'properties': {'grace_minutes': {
                        'type': 'integer', 'minimum': 0, 'maximum': 10080, 'default': 1440,
                        'description': 'How long the old secret also signs; 0 stops it at once.'}}},
                    description='Both signatures are sent, space-separated, until then. Audited as '
                                '`rotate_webhook_secret`.'),
    },
    '/api/v1/webhooks/{name}/previous': {
        'delete': _op('Stop signing with the old secret now, before its grace period ends',
                      {'200': _ok(_ref('Webhook'), etag=True)}, parameters=[_NAME]),
    },
    '/api/v1/webhooks/{name}/test': {
        'post': _op('Send it a `webhook.test` event now, under the same rules as any delivery',
                    {'200': _ok(_ref('WebhookTest'))}, parameters=[_NAME],
                    description='404 `webhooks_disabled` with QUERYAPIGATE_WEBHOOKS off: nothing is sent. Audited '
                                'as `test_webhook`.'),
    },
    '/api/v1/exports': {
        'get': _op('List exports - saved queries delivered to destinations', {'200': _ok(_ref('ExportList'))}),
        'post': _op('Create an export', {'201': _ok(_ref('Export'), etag=True), **_CONFLICT}, body=_ref('ExportInput')),
    },
    '/api/v1/exports/{name}': {
        'get': _op('Get an export, with its watermark', {'200': _ok(_ref('Export'), etag=True)}, parameters=[_NAME]),
        'patch': _op('Change some of its fields, or set or reset its watermark',
                     {'200': _ok(_ref('Export'), etag=True), **_PRECONDITION}, parameters=[_NAME, _IF_MATCH],
                     body=_ref('ExportInput')),
        'delete': _op('Remove it', {'204': {'description': 'Removed'}, **_PRECONDITION}, parameters=[_NAME, _IF_MATCH]),
    },
    '/api/v1/exports/{name}/runs': {
        'get': _op('Its newest runs, from run history', {'200': _ok(_ref('ExportRunList'))}, parameters=[
            _NAME, {'name': 'limit', 'in': 'query', 'schema': {'type': 'integer', 'default': 50}}]),
        'post': _op('Run it now; answers once the object is written',
                    {'201': _ok(_ref('ExportRun')),
                     '409': {'description': 'Another run of it holds the lease (export_running)',
                             **_json(_ref('V1Error'))},
                     '502': {'description': "The destination couldn't be written (destination_unreachable)",
                             **_json(_ref('V1Error'))}}, parameters=[_NAME]),
    },
    '/api/v1/administrators': {
        'get': _op('List administrators (owners only)', {'200': _ok(_ref('AdministratorList'))}),
        'post': _op('Create an administrator (owners only); issue them a token next',
                    {'201': _ok(_ref('Administrator'), etag=True), **_CONFLICT}, body=_ref('AdministratorInput')),
    },
    '/api/v1/administrators/{name}': {
        'get': _op('Get an administrator', {'200': _ok(_ref('Administrator'), etag=True)}, parameters=[_NAME]),
        'patch': _op('Change their role, email or active (false stops every token of theirs)',
                     {'200': _ok(_ref('Administrator'), etag=True), **_PRECONDITION, **_CONFLICT},
                     parameters=[_NAME, _IF_MATCH], body=_ref('AdministratorInput')),
        'delete': _op('Remove them and their tokens', {'204': {'description': 'Removed'}, **_PRECONDITION,
                                                       **_CONFLICT}, parameters=[_NAME, _IF_MATCH]),
    },
    '/api/v1/administrators/{name}/tokens': {
        'get': _op("List an administrator's tokens - your own, or anyone's as an owner",
                   {'200': _ok(_ref('AdminTokenList'))}, parameters=[_NAME]),
        'post': _op('Issue a token - your own, or anyone\'s as an owner; the response carries its secret, shown once',
                    {'201': _ok(_ref('AdminTokenCreated'))}, parameters=[_NAME], body=_ref('AdminTokenInput')),
    },
    '/api/v1/administrators/{name}/tokens/{token_id}': {
        'delete': _op('Revoke a token - your own, or anyone\'s as an owner', {'204': {'description': 'Revoked'}},
                      parameters=[_NAME, {'name': 'token_id', 'in': 'path', 'required': True,
                                          'schema': {'type': 'string'}}]),
    },
    '/api/v1/workspaces': {
        'get': _op('List workspaces - every one for a server-wide owner, admin or auditor; your own otherwise',
                   {'200': _ok(_ref('WorkspaceList'))}),
        'post': _op('Create a workspace (owners)', {'201': _ok(_ref('Workspace'), etag=True), **_CONFLICT},
                    body=_ref('WorkspaceInput')),
    },
    '/api/v1/workspaces/{name}': {
        'get': _op('Get a workspace (404 for one you may not see, as for one that does not exist)',
                   {'200': _ok(_ref('Workspace'), etag=True)}, parameters=[_NAME]),
        'patch': _op('Change its description (owners)', {'200': _ok(_ref('Workspace'), etag=True)},
                     parameters=[_NAME], body=_ref('WorkspaceInput')),
        'delete': _op("Remove an empty workspace and its memberships (owners); never 'default'",
                      {'204': {'description': 'Removed'}, **_CONFLICT}, parameters=[_NAME]),
    },
    '/api/v1/workspaces/{name}/members': {
        'get': _op('List who has a role in it', {'200': _ok(_ref('WorkspaceMemberList'))}, parameters=[_NAME]),
    },
    '/api/v1/workspaces/{name}/members/{admin}': {
        'put': _op("Give an administrator a role in it, or change it - a server owner's, or the workspace's owner's",
                   {'200': _ok(_ref('WorkspaceMember'))}, parameters=[_NAME, _ADMIN],
                   body=_ref('WorkspaceMemberInput')),
        'delete': _op('Take an administrator out of it', {'204': {'description': 'Removed'}},
                      parameters=[_NAME, _ADMIN]),
    },
    '/api/v1/roles': {
        'get': _op('List roles (grant templates)', {'200': _ok(_ref('RoleList'))}),
        'post': _op('Create a role', {'201': _ok(_ref('Role'), etag=True), **_CONFLICT}, body=_ref('RoleInput')),
    },
    '/api/v1/roles/{name}': {
        'get': _op('Get a role', {'200': _ok(_ref('Role'), etag=True)}, parameters=[_NAME]),
        'patch': _op('Change some of its grants (keys created from it are not touched)',
                     {'200': _ok(_ref('Role'), etag=True), **_PRECONDITION}, parameters=[_NAME, _IF_MATCH],
                     body=_ref('RoleInput')),
        'delete': _op('Delete the template (keys created from it keep their grants)',
                      {'204': {'description': 'Deleted'}, **_PRECONDITION}, parameters=[_NAME, _IF_MATCH]),
    },
    '/api/v1/connections': {
        'get': _op('List connections (identity, status and live usage - never credentials)',
                   {'200': _ok(_ref('ConnectionList'))}),
        'post': _op('Create a connection', {'201': _CONNECTION, **_CONFLICT}, body=_ref('ConnectionInput')),
    },
    '/api/v1/connections/deleted': {
        'get': _op('Deleted connections, newest first, with who deleted them and why',
                   {'200': _ok(_ref('DeletedConnectionList'))}),
    },
    '/api/v1/connections/test': {
        'post': _op('Try to connect with the given fields, or a saved connection by name (nothing is saved)',
                    {'200': _ok(_ref('ConnectionTest')), **_UNREACHABLE}, body=_ref('ConnectionInput')),
    },
    '/api/v1/connections/databases': {
        'post': _op("The databases on the server the given fields (or a saved connection, by name) point at",
                    {'200': _ok(_ref('DatabaseList')), **_UNREACHABLE}, body=_ref('ConnectionInput')),
    },
    '/api/v1/connections/{name}': {
        'get': _op('Get a connection (password masked)', {'200': _CONNECTION}, parameters=[_NAME]),
        'patch': _op('Change some of its fields; the rest are kept', {'200': _CONNECTION, **_PRECONDITION},
                     parameters=[_NAME, _IF_MATCH], body=_ref('ConnectionInput')),
        'delete': _op('Delete it (a reason is required, kept in the audit log)',
                      {'204': {'description': 'Deleted'}, **_PRECONDITION}, parameters=[_NAME, _IF_MATCH],
                      body={'type': 'object', 'required': ['reason'], 'properties': {'reason': {'type': 'string'}}}),
    },
    '/api/v1/connections/{name}/schema': {
        'get': _op("A connection's tables and columns", {'200': _ok(_ref('Schema'))}, parameters=[
            _NAME, {'name': 'database', 'in': 'query', 'required': False, 'schema': {'type': 'string'},
                    'description': "Another database on the same server than the connection's own."}]),
    },
    '/api/v1/connections/{name}/generate-queries': {
        'post': _op("Generate tables' read queries (experimental): each table's list and its lookups by each index, "
                    'with named columns and typed parameters - nothing is saved',
                    {'200': _ok(_ref('GeneratedQueries'))}, parameters=[_NAME],
                    body={'type': 'object', 'required': ['tables'], 'properties': {
                        'tables': {'type': 'array', 'items': {'type': 'string'}, 'minItems': 1, 'maxItems': 100},
                        'names': {'type': 'string', 'enum': ['column', 'camel'], 'default': 'column',
                                  'description': "camel: each column under its camelCase name (created_at AS "
                                                 '"createdAt"), and each parameter, as a JPA entity had them.'},
                        'prefix': {'type': 'string', 'nullable': True,
                                   'description': "Before each query's name: asset_ gives asset_orders_list."},
                        'collection': _NULLABLE_STRING,
                        'schema': {'type': 'string', 'nullable': True,
                                   'description': "The tables' schema (PostgreSQL) or database (MySQL); else the "
                                                  "connection's search path or database."}}}),
    },
    '/api/v1/connections/{name}/import-spring-repository': {
        'post': _op("Import Spring Data repositories' query methods (experimental): native and JPQL @Query, findBy... "
                    'names, as queries on the connection - nothing is saved',
                    {'200': _ok(_ref('ImportedSpringRepository'))}, parameters=[_NAME],
                    body={'type': 'object', 'required': ['sources'], 'properties': {
                        'sources': {'type': 'array', 'minItems': 1, 'maxItems': 1000,
                                    'description': 'Java source files: the repository interfaces and their entity '
                                                   'classes (and embeddables, enums, projections).',
                                    'items': {'type': 'object', 'required': ['name', 'text'], 'properties': {
                                        'name': {'type': 'string', 'description': 'The file, for messages.'},
                                        'text': {'type': 'string', 'maxLength': 2000000}}}},
                        'names': {'type': 'string', 'enum': ['column', 'camel'], 'default': 'column',
                                  'description': "camel: each column under its field's name (created_at AS "
                                                 '"createdAt"), as the entity\'s JSON had it.'},
                        'naming': {'type': 'string', 'enum': ['spring', 'standard'], 'default': 'spring',
                                   'description': "Where @Column and @Table don't say: spring is Spring Boot's "
                                                  'default (assetCode is asset_code), standard is as written.'},
                        'prefix': {'type': 'string', 'nullable': True,
                                   'description': "Before each query's name: app_ gives app_asset_findByAssetCode."},
                        'collection': _NULLABLE_STRING,
                        'schema': {'type': 'string', 'nullable': True,
                                   'description': "The tables' schema (PostgreSQL) or database (MySQL), where @Table "
                                                  "doesn't name one."},
                        'check': {'type': 'boolean', 'default': True,
                                  'description': "Look each query's tables and columns up on the connection, and "
                                                 'type its parameters from them; false: the Java alone.'}}}),
    },
    '/api/v1/connections/{name}/descriptions': {
        'get': _op("What a connection's tables and columns mean", {'200': _ok(_ref('DescriptionList'))},
                   parameters=[_NAME]),
        'patch': _op('Set or remove descriptions', {'200': _ok(_ref('DescriptionList'))}, parameters=[_NAME],
                     body={'type': 'object', 'required': ['items'], 'properties': {'items': {
                         'type': 'array', 'items': {
                             'type': 'object', 'required': ['table', 'description'],
                             'properties': {'table': _NULLABLE_STRING, 'column': _NULLABLE_STRING,
                                            'description': {'type': 'string', 'nullable': True,
                                                            'description': 'null or empty removes it.'}}}}}},
                     description="`table` null is the connection's own notes (up to 20,000 characters); `column` "
                                 "null the table's description; a column's or table's is up to 2,000."),
    },
    '/api/v1/connections/{name}/descriptions/import': {
        'post': _op("Import the database's own table and column comments", {'200': _ok(_ref('DescriptionImport'))},
                    parameters=[_NAME],
                    body={'type': 'object', 'properties': {'overwrite': {
                        'type': 'boolean', 'default': False,
                        'description': 'Replace descriptions written by a person too.'}}},
                    description='PostgreSQL, MySQL, ClickHouse and DuckDB. A description written by a person is kept '
                                'unless overwrite is true.'),
    },
}
PATHS['/api/v1/connections/{name}/descriptions/import']['post']['requestBody']['required'] = False
PATHS['/api/v1/examples']['post']['requestBody']['required'] = False
PATHS['/api/v1/write-requests/{id}/reject']['post']['requestBody']['required'] = False
PATHS['/api/v1/webhooks/{name}/rotate']['post']['requestBody']['required'] = False
