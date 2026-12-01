"""A saved query on its way out (2026-12-01): `deprecated`, `sunset` and `successor` on its version, so an API is
retired the way HTTP clients and code generators understand - not by deleting it one day.

- **deprecated** - the date it was deprecated (`true` is today's). Every response says so: RFC 9745's
  `Deprecation: @<unix seconds>`; /openapi.json marks its operations `deprecated: true` (generated clients warn where
  they're called); its MCP tool's description begins with it; /catalog lists it.
- **sunset** - the date it stops answering. Until then, RFC 8594's `Sunset: <HTTP-date>`; from then on, `410 Gone`
  (`query_sunset`), and it leaves /openapi.json and the MCP tools. A sunset implies deprecated (today, unless given).
- **successor** - what to use instead: another saved query's name, a path, or an https:// URL. Sent as
  `Link: <...>; rel="successor-version"`, and named in the 410.

They change in place (PATCH /api/v1/queries/{name}/versions/{n}, audited as `set_query_lifecycle`) and are kept by a
new version unless it gives its own, as a query's limits are. Who still calls a deprecated query is in its detail
(`lifecycle.callers`, the last 7 days) - who to tell before the sunset.

Deprecated queries are served by Python only, never planned for the data plane: their headers, and the 410, are
Python's to send.
"""
import re
from datetime import date, datetime, timezone
from email.utils import format_datetime
from urllib.parse import quote

from .errors import ApiError

FIELDS = ('deprecated', 'sunset', 'successor')
_DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
_NAME_RE = re.compile(r'^[\w .\-]{1,100}$')  # store._FILENAME_RE: a saved query's name


def _date(value, field):
    if not isinstance(value, str) or not _DATE_RE.match(value):
        raise ApiError(f'{field} must be a date, YYYY-MM-DD', code='invalid_body')
    try:
        return date.fromisoformat(value).isoformat()
    except ValueError:
        raise ApiError(f'{field} must be a date, YYYY-MM-DD', code='invalid_body') from None


def validate(data, today=None):
    """``data``'s lifecycle fields, normalised - only those set; {} for a query that isn't on its way out."""
    today = today or datetime.now(timezone.utc).date()
    deprecated, sunset, successor = (data.get(field) for field in FIELDS)
    out = {}
    if deprecated is True:
        out['deprecated'] = today.isoformat()
    elif deprecated not in (None, False):
        out['deprecated'] = _date(deprecated, 'deprecated')
    if sunset is not None:
        out['sunset'] = _date(sunset, 'sunset')
        out.setdefault('deprecated', min(today.isoformat(), out['sunset']))
        if out['sunset'] < out['deprecated']:
            raise ApiError('sunset must not be before deprecated', code='invalid_body')
    if successor is not None:
        if not isinstance(successor, str) or not successor.strip() or len(successor) > 2000 or not (
                successor.startswith(('https://', 'http://', '/')) or _NAME_RE.match(successor)):
            raise ApiError("successor must be a saved query's name, a path (/...) or a URL (https://...)",
                           code='invalid_body')
        if 'deprecated' not in out:
            raise ApiError('successor needs deprecated (or a sunset): it says what to use instead of a deprecated '
                           'query', code='invalid_body')
        out['successor'] = successor.strip()
    return out


def of(saved):
    """A version's lifecycle, {deprecated, sunset, successor}, or None when it isn't deprecated."""
    if not isinstance(saved, dict) or not saved.get('deprecated'):
        return None
    return {field: saved.get(field) for field in FIELDS}


def _midnight(day):
    return datetime.fromisoformat(day).replace(tzinfo=timezone.utc)


def retired(info, now=None):
    """Whether its sunset has come - from 00:00 UTC that day."""
    if not info or not info.get('sunset'):
        return False
    return (now or datetime.now(timezone.utc)) >= _midnight(info['sunset'])


def successor_url(successor, prefix=''):
    """Where `successor` is: a saved query's /q/ path (under the request's own /w/<workspace> prefix), or as given."""
    if not successor:
        return None
    if successor.startswith(('https://', 'http://', '/')):
        return successor
    return f"{prefix}/q/{quote(successor, safe='')}"


def headers(info, prefix=''):
    """The response headers of a call to a deprecated query, as (name, value) pairs."""
    out = [('Deprecation', f"@{int(_midnight(info['deprecated']).timestamp())}")]
    if info.get('sunset'):
        out.append(('Sunset', format_datetime(_midnight(info['sunset']), usegmt=True)))
    url = successor_url(info.get('successor'), prefix)
    if url:
        out.append(('Link', f'<{url}>; rel="successor-version"'))
    return out


def note(info):
    """One sentence for a reader - an OpenAPI description, an MCP tool's, a 410."""
    text = f"Deprecated since {info['deprecated']}"
    if info.get('sunset'):
        text += f"; it stops answering on {info['sunset']}"
    if info.get('successor'):
        text += f" - use {info['successor']} instead"
    return text + '.'


def gone(name, info):
    """The 410 a call gets from its sunset on."""
    successor = f" - use {info['successor']} instead" if info.get('successor') else ''
    return ApiError(f"'{name}' was retired on {info['sunset']}{successor}", 410, code='query_sunset')
