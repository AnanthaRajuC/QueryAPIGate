"""Errors as RFC 9457 Problem Details (`application/problem+json`), for a client that asks for them (2026-12-01).

Every error is already one JSON shape (errors.py): `{"error", "code", "request_id", ...}`. A client that sends
`Accept: application/problem+json` - listed, with a quality at least that of `application/json` - gets the same error
as a problem document instead:

    {"type": "urn:queryapigate:error:query_not_found", "title": "Not Found", "status": 404,
     "detail": "Saved query 'films' not found", "instance": "/q/films",
     "code": "query_not_found", "request_id": "3f2a9c1d8b7e"}

- `type` names the error's stable `code` - one type per code, so a client can branch on either.
- `title` is the HTTP status's phrase; `detail` the message (for people - it may be reworded in any release).
- `instance` is the request's path.
- Everything else the error carries stays beside them, as RFC 9457's extension members: `code`, `request_id`,
  `trace_id`, `retry_after`, `errors`, `quota`... A database's own text - the default shape's `detail` - is `cause`,
  since `detail` is the RFC's own member.

Without the header, or with `Accept: */*`, nothing changes. The Rust data plane forwards a call that asks for it, so
every error is answered here alike.
"""
import json
from http import HTTPStatus

MEDIA_TYPE = 'application/problem+json'
TYPE_PREFIX = 'urn:queryapigate:error:'


def wanted(accept):
    """Whether an Accept header (werkzeug's MIMEAccept) asks for problem details: listed by name with a quality above
    0, and not below `application/json`'s - a wildcard alone never does."""
    problem = json_q = 0.0
    for value, quality in accept:
        value = value.lower()
        if value == MEDIA_TYPE:
            problem = max(problem, quality)
        elif value == 'application/json':
            json_q = max(json_q, quality)
    return problem > 0 and problem >= json_q


def document(body, status, instance):
    """The problem document for an error body in the default shape."""
    extensions = {k: v for k, v in body.items() if k not in ('error', 'detail')}
    if 'detail' in body:
        extensions['cause'] = body['detail']
    try:
        title = HTTPStatus(status).phrase
    except ValueError:
        title = 'Error'
    return {'type': TYPE_PREFIX + str(body.get('code') or 'error'), 'title': title, 'status': status,
            'detail': body.get('error'), 'instance': instance, **extensions}


def apply(response, request):
    """Rewrite an error ``response`` as a problem document, in place, when ``request`` asked for one."""
    if response.status_code < 400 or response.mimetype != 'application/json' or response.is_streamed:
        return response
    if not wanted(request.accept_mimetypes):
        return response
    try:
        body = json.loads(response.get_data())
    except ValueError:
        return response
    if not isinstance(body, dict) or 'error' not in body:
        return response
    response.set_data(json.dumps(document(body, response.status_code, request.script_root + request.path),
                                 separators=(',', ':')))
    response.mimetype = MEDIA_TYPE
    return response
