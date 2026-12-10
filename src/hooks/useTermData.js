import { useState, useEffect, useCallback, useRef } from 'react';
import { getSelectedTermLabel } from '../api/endpoints/apiService';

// Cache to store term data and avoid duplicate API calls
const termDataCache = new Map();

// Seed the cache with a label we already know (e.g. the one shown on a search
// result that was just clicked). The next useTermData(term, group) then gets an
// instant cache hit, so the title renders immediately instead of waiting on the
// term's full .jsonld download.
export const primeTermDataCache = (group, term, label) => {
  if (!group || !term || !label) return;
  const cacheKey = `${group}:${term}`;
  if (!termDataCache.has(cacheKey)) {
    termDataCache.set(cacheKey, { label, actualGroup: group });
  }
};

export const useTermData = (searchTerm, group) => {
  const [termData, setTermData] = useState(null);
  const [actualGroup, setActualGroup] = useState(group);
  const [isUsingFallback, setIsUsingFallback] = useState(false);
  const [isLoadingTerm, setIsLoadingTerm] = useState(false);
  // The term whose label this hook currently owes. A label still in flight for a term the user
  // has already left must not land on the new term's page.
  const requestedKeyRef = useRef(null);

  const fetchTermData = useCallback(async (term, groupName) => {
    if (!term || !groupName) return;

    const cacheKey = `${groupName}:${term}`;
    requestedKeyRef.current = cacheKey;

    if (termDataCache.has(cacheKey)) {
      const cachedData = termDataCache.get(cacheKey);
      setTermData(cachedData.label);
      setActualGroup(cachedData.actualGroup);
      setIsUsingFallback(cachedData.actualGroup !== groupName);
      setIsLoadingTerm(false);
      return;
    }

    // Drop the previous term's label right away, so the view shows this term's own fallback
    // rather than the stale title until the fetch completes.
    setTermData(null);
    setIsUsingFallback(false);
    setIsLoadingTerm(true);

    const result = await getSelectedTermLabel(term, groupName);
    termDataCache.set(cacheKey, result);
    if (requestedKeyRef.current !== cacheKey) return;

    setTermData(result.label);
    setActualGroup(result.actualGroup);
    setIsUsingFallback(result.actualGroup !== groupName);
    setIsLoadingTerm(false);
  }, []);

  useEffect(() => {
    fetchTermData(searchTerm, group);
    return () => {
      requestedKeyRef.current = null;
    };
  }, [searchTerm, group, fetchTermData]);

  return {
    termData,
    actualGroup,
    isUsingFallback,
    isLoadingTerm,
    refreshTermData: () => {
      // Clear cache for this term and refetch
      const cacheKey = `${group}:${searchTerm}`;
      termDataCache.delete(cacheKey);
      fetchTermData(searchTerm, group);
    }
  };
};

// Utility function to clear the entire cache if needed
export const clearTermDataCache = () => {
  termDataCache.clear();
};
