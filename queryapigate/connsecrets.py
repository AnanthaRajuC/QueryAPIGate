"""Secrets in a connection's fields other than `password`: a JDBC URL's `;password=...`, a MongoDB URI's
`://user:secret@host`, an option called `trustStorePassword`.

`password` is the field for a secret - masked, encrypted at rest (store.py) - but a driver takes one in a URL or an
option of its own too, and those are read by every administrator (GET /api/v1/connections/{name} takes only
`connections.read`), kept in the audit log and written by `config export`. So wherever a connection is shown, `mask()`
hides the secret and nothing around it; sent back as it was shown, `restore()` keeps the stored one, and a mask left
in a value that changed is refused (`refuse_masks()`) - never saved as the secret, and never filled in, which would
send it wherever the changed URL points. A ${VAR} reference isn't a secret, and is shown as written.
"""
import re

from . import config, secretrefs
from .errors import ApiError

# Not looked into: `password` has its own masking, and the others are never free text.
_SKIPPED = frozenset({'name', 'db', 'active', 'password', 'credentials', 'created_at', 'updated_at', 'example'})
# How a secret's name ends, lowercased and without '_', '-' and '.'. Its end, so `passwordCharacterEncoding` isn't one.
_SECRET_NAMES = ('password', 'passwd', 'pwd', 'passphrase', 'secret', 'token', 'signature', 'apikey', 'accesskey',
                 'secretkey', 'privatekey')
_NOT_SECRET = ('', 'true', 'false')
_USERINFO_RE = re.compile(r"""://[^/\s:@;?#'"]*:([^/\s;?#'"]+)@""")
_ORACLE_RE = re.compile(r'jdbc:oracle:\w+:[^/@\s]+/("[^"]*"|[^@\s]+)@', re.I)  # jdbc:oracle:thin:scott/tiger@...
# name= in a URL, after what can come before one: anywhere, a query string's ? and &; in a JDBC URL, any vendor's
_QUERY_NAME_RE = re.compile(r'[?&]([\w.\-]+)=')
_JDBC_NAME_RE = re.compile(r'[;:?&(,]\s*([\w.\-]+)\s*=\s*')
_UNTIL = {';': re.compile(r'\{(?:[^}]|\}\})*\}|[^;]*'), '&': re.compile(r'[^&]*'), ',': re.compile(r'[^,)]*'),
          'text': re.compile(r"""[^&#\s'"]*""")}
_UNTIL.update({':': _UNTIL[';'], '?': _UNTIL['&'], '(': _UNTIL[',']})


def _names_a_secret(name):
    plain = re.sub(r'[_.\-]', '', name.lower())
    return plain == 'sig' or plain.endswith(_SECRET_NAMES)


def _spans(text):
    """Where in `text` a secret is: [(start, end)], in order, none overlapping."""
    if '=' not in text and '@' not in text:
        return []
    found = [m.span(1) for m in _USERINFO_RE.finditer(text)]
    jdbc = 'jdbc:' in text.lower()
    if jdbc:
        found += [m.span(1) for m in _ORACLE_RE.finditer(text)]
    for m in (_JDBC_NAME_RE if jdbc else _QUERY_NAME_RE).finditer(text):
        if _names_a_secret(m.group(1)):
            found.append(_UNTIL[m.group()[0] if jdbc else 'text'].match(text, m.end()).span())
    out = []
    for start, end in sorted(found):
        if out and start < out[-1][1]:
            out[-1] = (out[-1][0], max(end, out[-1][1]))
        elif text[start:end].lower() not in _NOT_SECRET and not secretrefs.is_reference(text[start:end]):
            out.append((start, end))
    return out


def _masked(_secret):
    return config.PASSWORD_MASK


def mask_text(text, hide=_masked):
    """`text` with each secret in it replaced by what `hide` gives for it."""
    for start, end in reversed(_spans(text)):
        text = text[:start] + hide(text[start:end]) + text[end:]
    return text


def mask(name, value, hide=_masked):
    """The value of the field or option `name`, with its secrets hidden."""
    if isinstance(value, dict):  # DuckDB's views: a view's name says nothing about the SQL it holds
        return {k: mask('' if name == 'views' else str(k), v, hide) for k, v in value.items()}
    if isinstance(value, list):
        return [mask(name, v, hide) for v in value]
    if value is None or isinstance(value, bool):
        return value
    if _names_a_secret(name):
        plain = str(value).lower() in _NOT_SECRET or secretrefs.is_reference(value)
        return value if plain else hide(str(value))
    return mask_text(value, hide) if isinstance(value, str) else value


def mask_details(details):
    """A connection as it may be shown. Its `password` isn't touched: that is store.mask_passwords()'s."""
    return {k: v if k in _SKIPPED else mask(k, v) for k, v in details.items()}


def restore(name, value, stored):
    """`value` as a client sent it, with what it was only shown masked put back from `stored`."""
    if stored is None or name in _SKIPPED:
        return value
    if isinstance(value, dict) and isinstance(stored, dict):
        return {k: v if mask(name, {k: stored.get(k)})[k] != v else stored.get(k) for k, v in value.items()}
    if isinstance(value, list) and isinstance(stored, list):
        return [next((s for s in stored if mask(name, s) == v), v) for v in value]
    return stored if mask(name, value=stored) == value else value


def refuse_masks(fields):
    """Refuse fields that have the mask where a secret goes."""
    def check(secret):
        if secret == config.PASSWORD_MASK:
            raise ApiError(f"'{name}' has {config.PASSWORD_MASK} in place of its secret: send it back as it was "
                           'shown to keep the stored one, or type the secret again', code='invalid_body')
        return secret

    for name, value in fields.items():
        if name not in _SKIPPED:
            mask(name, value, check)
