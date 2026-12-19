'use client';

import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/context/AuthContext';
import { queryKeys, DEALS_VIEW_KEY } from '../queryKeys';
import { dealsBoardViewKey } from '../dealsViewCache';
import { useUIState } from '@/store/uiState';
import { dealsViewQueryFn, dealsBoardViewQueryFn } from './useDealsQuery';
import { boardsService, companiesService, activitiesService, dealsService } from '@/lib/supabase';

const STALE_30S  = 30  * 1000;
const STALE_2MIN =  2  * 60 * 1000;
const STALE_5MIN =  5  * 60 * 1000;

type PrefetchEntry = {
  queryKey: readonly unknown[];
  queryFn: () => Promise<unknown>;
  staleTime: number;
};

/**
 * Mapa rota → queries que devem ser pré-aquecidas.
 *
 * Regra: queryKey e staleTime devem ser idênticos aos dos hooks reais,
 * para que o dado prefetchado seja aproveitado sem re-fetch ao montar.
 */
const ROUTE_PREFETCH: Readonly<Record<string, PrefetchEntry[]>> = {
  '/boards': [
    {
      queryKey: queryKeys.boards.lists(),
      queryFn: async () => {
        const { data, error } = await boardsService.getAll();
        if (error) throw error;
        return data ?? [];
      },
      staleTime: STALE_5MIN,
    },
  ],

  '/contacts': [
    // ARK (vistoria 19/12, rodada 2): aqui era pre-carregado `contactsService.getAll()` (1.000 contatos,
    // ~600 KB) so de passar o mouse no menu. A tela de Contatos nao usa essa chave (ela pagina com
    // useContactsPaginated), entao era download jogado fora.
    {
      queryKey: queryKeys.companies.lists(),
      queryFn: async () => {
        const { data, error } = await companiesService.getAll();
        if (error) throw error;
        return data ?? [];
      },
      staleTime: STALE_5MIN,
    },
  ],

  '/activities': [
    {
      queryKey: queryKeys.activities.lists(),
      queryFn: async () => {
        const { data, error } = await activitiesService.getAll();
        if (error) throw error;
        return data ?? [];
      },
      staleTime: STALE_30S,
    },
    {
      // useActivitiesController usa useDeals() → queryKeys.deals.lists() + dealsService.getAll()
      queryKey: queryKeys.deals.lists(),
      queryFn: async () => {
        const { data, error } = await dealsService.getAll({});
        if (error) throw error;
        return data ?? [];
      },
      staleTime: STALE_2MIN,
    },
  ],

  '/dashboard': [
    {
      queryKey: DEALS_VIEW_KEY,
      queryFn: () => dealsViewQueryFn(),
      staleTime: STALE_2MIN,
    },
    {
      queryKey: queryKeys.boards.lists(),
      queryFn: async () => {
        const { data, error } = await boardsService.getAll();
        if (error) throw error;
        return data ?? [];
      },
      staleTime: STALE_5MIN,
    },
  ],
};

/**
 * Hook que retorna uma função `prefetch(href)` estável.
 *
 * Chame no `onMouseEnter` dos links de navegação para pré-aquecer o cache
 * antes do usuário clicar. TanStack Query ignora o prefetch automaticamente
 * se os dados já estiverem dentro do staleTime.
 *
 * @example
 * ```tsx
 * const prefetch = usePrefetchRoute();
 * <Link href="/boards" onMouseEnter={() => prefetch('/boards')}>...</Link>
 * ```
 */
export function usePrefetchRoute() {
  const queryClient = useQueryClient();
  const { user, loading: authLoading } = useAuth();

  return useCallback(
    (href: string) => {
      // Não prefetch sem auth — as queries dependem de RLS do Supabase
      if (authLoading || !user) return;

      const entries = ROUTE_PREFETCH[href];
      if (!entries) return;

      for (const { queryKey, queryFn, staleTime } of entries) {
        queryClient.prefetchQuery({ queryKey, queryFn, staleTime });
      }

      // ARK (Onda 1 / 1.3): o Kanban e por board — pre-aquece so o board ativo.
      if (href === '/boards') {
        const boardId = useUIState.getState().activeBoardId;
        if (boardId && !boardId.startsWith('temp-')) {
          queryClient.prefetchQuery({
            queryKey: dealsBoardViewKey(boardId),
            queryFn: () => dealsBoardViewQueryFn(boardId),
            staleTime: STALE_2MIN,
          });
        }
      }
    },
    [queryClient, user, authLoading]
  );
}
