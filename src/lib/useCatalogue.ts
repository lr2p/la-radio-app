import { useCallback, useEffect, useState } from 'react';
import { cachedCatalogue, fetchCatalogue, onCatalogueChange, OdError, type OdCatalogue } from './ondemand';

/** Le catalogue à la demande, chargé une fois par visite et partagé entre les pages. */
export function useCatalogue(): { catalogue: OdCatalogue | null; error: string | null; retry: () => void } {
  const [catalogue, setCatalogue] = useState<OdCatalogue | null>(cachedCatalogue);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (catalogue) return;
    let alive = true;
    setError(null);
    fetchCatalogue()
      .then((c) => alive && setCatalogue(c))
      .catch((e: unknown) => alive && setError(e instanceof OdError ? e.code : 'defaut'));
    return () => {
      alive = false;
    };
  }, [catalogue, attempt]);
  // Un titre demandé vient d'entrer au catalogue : on montre la nouvelle liste.
  useEffect(() => onCatalogueChange(() => setCatalogue(cachedCatalogue())), []);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { catalogue, error, retry };
}
