import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setApiKey } from '@/auth/apiKey';
import { loadDesignerState, loadRunHistory, recordRun, saveDesignerState } from '@/features/designer/state';

import { ErrorBoundary } from './ErrorBoundary';
import { reloadForNewRelease } from './newRelease';

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

const Broken = (): never => {
  throw new TypeError('Failed to fetch dynamically imported module: /console/assets/old.js');
};

describe('a page that fails', () => {
  it('says so in the frame that still works, and another page is tried afresh', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rerender } = render(
      <ErrorBoundary of="/queries">
        <Broken />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('This page couldn’t be shown');
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to fetch');
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    rerender(
      <ErrorBoundary of="/home">
        <p>Home</p>
      </ErrorBoundary>,
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Home')).toBeInTheDocument();
  });

  it('reloads once for a script the new release no longer has, not again and again', () => {
    const reload = vi.fn();
    const missing = () => new Event('vite:preloadError', { cancelable: true });
    const first = missing();
    reloadForNewRelease(first, reload);
    expect(first.defaultPrevented).toBe(true);
    const second = missing();
    reloadForNewRelease(second, reload);
    expect(second.defaultPrevented).toBe(false); // thrown, and shown by the boundary
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('signing out', () => {
  it('takes the SQL that was run and typed with it - a changed key does not', () => {
    setApiKey('tok_alice');
    recordRun("SELECT * FROM staff WHERE name = 'Bea'", 'hr', 'json');
    saveDesignerState({ ...loadDesignerState(), sql: 'SELECT secret' });
    setApiKey('tok_alice_rotated');
    expect(loadRunHistory()).toHaveLength(1);
    setApiKey('');
    expect(loadRunHistory()).toEqual([]);
    expect(loadDesignerState().sql).toBe('');
  });
});
