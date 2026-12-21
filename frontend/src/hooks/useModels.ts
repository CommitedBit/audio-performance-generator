import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { accountSignal, onAccountChange } from '../api/accountScope';
import { type Capability, type ModelsResponse, type ProviderInfo, fetchModels } from '../api/client';

interface ModelsState {
  models: ModelsResponse | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
  account: AbortSignal;
  expired: boolean;
}

/**
 * Discovers what the server can generate.
 *
 * The old UI hardcoded three ElevenLabs voice ids. Everything selectable is now
 * driven by this, so swapping a model server changes the UI with no code edit.
 */
export function useModels(): ModelsState {
  // The catalogue and the choices made from it belong to this visit.
  // Old event handlers must see the abort even before React replaces them.
  const [account] = useState(accountSignal);
  const expired = useSyncExternalStore(onAccountChange, () => account.aborted);
  const [models, setModels] = useState<ModelsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    const ac = new AbortController();
    const signal = AbortSignal.any([ac.signal, account]);
    if (signal.aborted) return;
    fetchModels(signal)
      .then(res => {
        if (signal.aborted) return;
        setModels(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [nonce, account]);

  // Loading starts true for the first fetch; a refresh raises it here, in the
  // event, rather than in the effect, where setState costs an extra render.
  const refresh = useCallback(() => {
    if (account.aborted) return;
    setLoading(true);
    setNonce(n => n + 1);
  }, [account]);
  return { models, loading, error, refresh, account, expired };
}

/** Providers that can actually serve this capability right now. */
export function availableFor(models: ModelsResponse | null, capability: Capability): ProviderInfo[] {
  if (!models) return [];
  return models.providers.filter(p => p.capability === capability && p.available);
}

/** Every provider for a capability, available or not — the UI explains the gaps. */
export function allFor(models: ModelsResponse | null, capability: Capability): ProviderInfo[] {
  if (!models) return [];
  return models.providers.filter(p => p.capability === capability);
}
