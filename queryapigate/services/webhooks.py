"""Webhooks as the Management API presents them (/api/v1/webhooks - ADR 0035 §5, §7).

webhooks.py holds the rules (validation, the secret and its rotation, delivery); this module audits every change -
never with the secret, which is only ever in the response that made it.
"""
from .. import store, webhooks
from .access import _diff, etag  # noqa: F401 - etag re-exported for the routes


def _audited(webhook):
    return {k: webhook[k] for k in ('url', 'types', 'filters', 'active', 'as_key') if k in webhook}


def list_all():
    return webhooks.list_all()


def load(name):
    return webhooks.get(name)


def create(data, actor, secret=None):
    """Returns the webhook with its secret - shown this once. ``secret``: a configuration file's ${VAR} reference, in
    place of one made here."""
    webhook, made = webhooks.create(data.get('name'), {k: v for k, v in data.items() if k != 'name'}, secret=secret)
    store.record_audit(actor, 'create_webhook', webhook['name'], _audited(webhook))
    return {**webhook, 'secret': made}


def update(name, data, actor):
    before = webhooks.get(name)
    after = webhooks.update(name, data)
    changes = _diff(_audited(before), _audited(after))
    if changes:
        store.record_audit(actor, 'update_webhook', name, changes)


def rotate(name, grace_minutes, actor):
    """Returns the webhook with its new secret - shown this once."""
    webhook, secret = webhooks.rotate(name, grace_minutes)
    store.record_audit(actor, 'rotate_webhook_secret', name,
                       {'grace_minutes': webhooks._validate_grace(grace_minutes),
                        'previous_expires_at': webhook['previous_expires_at']})
    return {**webhook, 'secret': secret}


def end_previous(name, actor):
    until = webhooks.end_previous(name)
    if until:
        store.record_audit(actor, 'end_webhook_previous_secret', name, {'would_have_worked_until': until})
    return webhooks.get(name)


def test(name, actor):
    result = webhooks.send_test(name)
    store.record_audit(actor, 'test_webhook', name, {'delivered': result['delivered'], 'status': result['status']})
    return result


def delete(name, actor):
    before = webhooks.get(name)
    webhooks.delete(name)
    store.record_audit(actor, 'delete_webhook', name, _audited(before))
