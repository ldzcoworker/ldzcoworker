// =============================================================================
// In-Memory Token Store — Unit Tests (P29-1a)
// =============================================================================

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { tokenStore } from './tokenStore';

describe('tokenStore', () => {
  beforeEach(() => {
    tokenStore.clear();
  });

  it('stores and clears a token in memory', () => {
    expect(tokenStore.get()).toBeNull();
    tokenStore.set('access-1');
    expect(tokenStore.get()).toBe('access-1');
    tokenStore.clear();
    expect(tokenStore.get()).toBeNull();
  });

  it('notifies subscribers on change', () => {
    const seen: Array<string | null> = [];
    const unsubscribe = tokenStore.subscribe((token) => seen.push(token));

    tokenStore.set('a');
    tokenStore.set('b');
    tokenStore.clear();
    unsubscribe();
    tokenStore.set('c');

    expect(seen).toEqual(['a', 'b', null]);
  });

  it('isolates subscriber failures', () => {
    const ok = vi.fn();
    tokenStore.subscribe(() => {
      throw new Error('subscriber failed');
    });
    tokenStore.subscribe(ok);

    expect(() => tokenStore.set('x')).not.toThrow();
    expect(ok).toHaveBeenCalledWith('x');
  });

  it('does not touch persistent browser storage', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    tokenStore.set('access-2');
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });
});
