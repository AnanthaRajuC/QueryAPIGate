"""Response compression (QUERYAPIGATE_COMPRESSION): a response is gzipped when the client accepts gzip, so a page of
rows isn't sent at its full size - JSON rows shrink 5-10x - with no proxy in front to do it.

Compressed:
- text-like bodies only (JSON, NDJSON, CSV, TSV, XML, YAML, HTML, JavaScript, CSS, SVG): Parquet and XLSX already are;
- of at least MIN_BYTES - below that, gzip's header and the CPU cost more than they save;
- a stream (`?stream=true`) too, chunk by chunk, each flushed as it's written, so rows still arrive as they're read;
- the Console's files, kept compressed in memory by their ETag - they're the same until the next release.

Never compressed:
- `/auth/` (Console sign-in) and any response marked never(): those carrying a secret shown once - a new key, a token,
  the examples' keys. Compression next to text a caller controls is what BREACH reads a secret through;
- 206, 204 and 304 answers, a HEAD's, and a body something else already encoded.

`Vary: Accept-Encoding` goes on every response that could be compressed, compressed or not, so a cache in between
never hands a gzipped body to a client that didn't ask for one. ETags are left as they are: an `If-None-Match` or
`If-Match` names the representation's content, which compression doesn't change (both comparisons also take the weak
`W/` form a proxy may turn them into).

The Rust data plane compresses the pages it serves itself on the same rules (dataplane/src/respond.rs).
"""
import gzip
import threading
import zlib
from collections import OrderedDict

from . import config

MIN_BYTES = 1024
# Measured 2026-12-01 on a 1,000-row JSON page (149 KiB): 5 is 8.0x in 0.9 ms; 6 is 4% smaller for 34% more time, 1 is
# 27% larger, 9 is 7x slower
LEVEL = 5
COMPRESSIBLE = frozenset({
    'application/json', 'application/x-ndjson', 'application/xml', 'application/yaml', 'application/x-yaml',
    'application/javascript', 'application/problem+json', 'text/csv', 'text/tab-separated-values', 'text/plain',
    'text/html', 'text/css', 'text/javascript', 'text/xml', 'text/yaml', 'image/svg+xml',
})
_NEVER = '_qag_never_compress'
_ASSETS_KEPT = 64
_assets: OrderedDict = OrderedDict()
_assets_lock = threading.Lock()


def never(response):
    """Mark ``response`` as never compressed: it carries a secret (see the module docstring)."""
    setattr(response, _NEVER, True)
    return response


def accepts_gzip(header):
    """Whether an Accept-Encoding value accepts gzip: `gzip`, `x-gzip` or `*`, with a q-value above 0 - and gzip not
    refused by name (`gzip;q=0`), whatever `*` says."""
    named = star = None
    for item in (header or '').split(','):
        coding, _, params = item.strip().partition(';')
        coding = coding.strip().lower()
        q = 1.0
        for param in params.split(';'):
            name, _, value = param.strip().partition('=')
            if name.strip().lower() == 'q':
                try:
                    q = float(value.strip())
                except ValueError:
                    q = 0.0
        if coding in ('gzip', 'x-gzip'):
            named = max(named or 0.0, q) if named is not None else q
        elif coding == '*':
            star = q
    if named is not None:
        return named > 0
    return star is not None and star > 0


def etag_matches(header, etag):
    """Whether an If-None-Match or If-Match value names ``etag`` (quoted, as sent): `*`, or one of a list, its weak
    `W/` form included - a proxy that compresses turns a strong ETag weak, and ours are hashes of the content, which
    compression doesn't change."""
    if not header:
        return False
    if header.strip() == '*':
        return True
    bare = etag[2:] if etag.startswith('W/') else etag
    return any((tag[2:] if tag.startswith('W/') else tag) == bare
               for tag in (t.strip() for t in header.split(',')) if tag)


def _vary(response):
    present = {v.strip().lower() for v in response.headers.get('Vary', '').split(',') if v.strip()}
    if 'accept-encoding' not in present and '*' not in present:
        response.headers.add('Vary', 'Accept-Encoding')


def _streamed(chunks):
    """gzip, written as ``chunks`` come: each flushed, so the client reads rows as the database hands them over."""
    compressor = zlib.compressobj(LEVEL, zlib.DEFLATED, 31)  # 31: a gzip header and trailer
    try:
        for chunk in chunks:
            if isinstance(chunk, str):
                chunk = chunk.encode()
            if chunk:
                yield compressor.compress(chunk) + compressor.flush(zlib.Z_SYNC_FLUSH)
        yield compressor.flush(zlib.Z_FINISH)
    finally:
        close = getattr(chunks, 'close', None)
        if close is not None:
            close()


def _asset(response):
    """A Console file, compressed once per ETag."""
    etag = response.headers.get('ETag')
    with _assets_lock:
        if etag and etag in _assets:
            _assets.move_to_end(etag)
            return _assets[etag]
    response.direct_passthrough = False
    data = response.get_data()
    packed = gzip.compress(data, LEVEL, mtime=0) if len(data) >= MIN_BYTES else None
    if etag:
        with _assets_lock:
            _assets[etag] = packed
            while len(_assets) > _ASSETS_KEPT:
                _assets.popitem(last=False)
    if packed is None:
        response.set_data(data)
    return packed


def apply(response, request, asset=False):
    """Compress ``response`` for ``request`` where the rules above allow - in place, returned."""
    if config.compression() == 'off' or getattr(response, _NEVER, False):
        return response
    if response.status_code in (204, 206, 304) or response.status_code < 200:
        return response
    if 'Content-Encoding' in response.headers or response.mimetype not in COMPRESSIBLE:
        return response
    if request.path.startswith('/auth/'):
        return response
    _vary(response)
    if request.method == 'HEAD' or not accepts_gzip(request.headers.get('Accept-Encoding')):
        return response
    if response.direct_passthrough:
        if not asset:  # a file sent as it is read: an export's download, left to stream unchanged
            return response
        packed = _asset(response)
        if packed is None:
            return response
        response.set_data(packed)
    elif response.is_streamed:
        response.response = _streamed(response.response)
        response.headers.pop('Content-Length', None)
    else:
        data = response.get_data()
        if len(data) < MIN_BYTES:
            return response
        response.set_data(gzip.compress(data, LEVEL, mtime=0))
    response.headers['Content-Encoding'] = 'gzip'
    return response
