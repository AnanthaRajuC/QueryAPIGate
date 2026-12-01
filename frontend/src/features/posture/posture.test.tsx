import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend } from '@/test/fakeBackend';
import { baseRoutes } from '@/test/fixtures';
import { renderAt } from '@/test/renderApp';

vi.mock('@/components/SqlEditor', () => ({ SqlEditor: () => <textarea aria-label="SQL" /> }));

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const check = (id: string, status: string, severity: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Title of ${id}`,
  severity,
  status,
  summary: `Summary of ${id}.`,
  fix: status === 'pass' ? null : `Fix for ${id}.`,
  items: [],
  scope: 'workspace',
  ...extra,
});

const POSTURE = {
  score: 71,
  grade: 'C',
  counts: { fail: 2, manual: 1, pass: 1 },
  checked_at: '2026-12-01 10:00:00',
  checks: [
    check('pii_masked', 'fail', 'high', {
      items: [{ name: 'contacts', type: 'query', note: 'customers.email' }],
    }),
    check('shared_admin_key', 'fail', 'medium', {
      scope: 'server',
      items: [{ name: 'QUERYAPIGATE_API_KEY', type: 'setting', note: 'set' }],
    }),
    check('read_only_accounts', 'manual', 'medium', {
      items: [{ name: 'shop', type: 'connection', note: 'postgres' }],
    }),
    check('keys_expire', 'pass', 'low'),
  ],
};

describe('Security posture', () => {
  it('shows the score, what to fix with what it found, and folds the passing checks away', async () => {
    fakeBackend({ ...baseRoutes(), 'GET /api/v1/security/posture': () => POSTURE });
    renderAt('/security-posture');
    const score = await screen.findByLabelText('Grade C');
    expect(score.closest('#posture-score')).toHaveTextContent('71/100');
    expect(document.getElementById('posture-score')).toHaveTextContent(
      '2 to fix1 to check yourself1 passing',
    );

    const fix = document.getElementById('posture-fail')!;
    const rows = within(fix).getAllByRole('link');
    expect(rows.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['contacts', '/queries/contacts'],
    ]);
    expect(fix).toHaveTextContent('customers.email');
    expect(fix).toHaveTextContent('Fix: Fix for pii_masked.');
    expect(within(fix).getByText('QUERYAPIGATE_API_KEY').tagName).toBe('CODE'); // a setting: no screen to open
    expect(fix.querySelector('[data-check="shared_admin_key"] .posture-scope')).toHaveTextContent('server');

    const manual = document.getElementById('posture-manual')!;
    expect(manual).toHaveTextContent('Check: Fix for read_only_accounts.');

    expect(document.getElementById('posture-pass')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '1 passing · Show' }));
    expect(document.getElementById('posture-pass')).toHaveTextContent('Title of keys_expire');
  });

  it('says so when there is nothing to fix, and checks again on request', async () => {
    const { calls } = fakeBackend({
      ...baseRoutes(),
      'GET /api/v1/security/posture': () => ({
        ...POSTURE,
        score: 100,
        grade: 'A',
        counts: { fail: 0, manual: 1, pass: 1 },
        checks: POSTURE.checks.filter((c) => c.status !== 'fail'),
      }),
    });
    renderAt('/security-posture');
    expect(await screen.findByText('Nothing to fix')).toBeInTheDocument();
    const before = calls.filter((c) => c.path === '/api/v1/security/posture').length;
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.path === '/api/v1/security/posture').length).toBe(before + 1),
    );
  });

  it('is in the Access area', async () => {
    fakeBackend({ ...baseRoutes(), 'GET /api/v1/security/posture': () => POSTURE });
    renderAt('/security-posture');
    await screen.findByLabelText('Grade C');
    expect(screen.getAllByRole('link', { name: /Security posture/ }).length).toBeGreaterThan(0);
  });
});
