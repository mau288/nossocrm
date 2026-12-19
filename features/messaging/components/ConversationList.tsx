'use client';

import React, { useState, useMemo, useCallback, useEffect, useRef, memo } from 'react';
import { Search, Filter, Inbox, CheckCircle, Clock, X, RefreshCw, Phone } from 'lucide-react';
import { useQueryClient, useIsFetching } from '@tanstack/react-query';
import { cn } from '@/lib/utils';
import { queryKeys } from '@/lib/query';
import { ConversationItem } from './ConversationItem';
import { ChannelIndicator } from './ChannelIndicator';
import { useConversations } from '@/lib/query/hooks/useConversationsQuery';
import { useContactTagsQuery } from '@/lib/query/hooks/useContactTagsQuery';
import type { ConversationFilters, ConversationStatus, ChannelType, ConversationView } from '@/lib/messaging/types';
import type { PresenceStatus } from '@/lib/messaging/hooks/useContactPresence';

interface ConversationItemWrapperProps {
  conversation: ConversationView;
  isSelected: boolean;
  onSelect: (id: string) => void;
  presenceStatus?: PresenceStatus;
}

const ConversationItemWrapper = memo(function ConversationItemWrapper({
  conversation,
  isSelected,
  onSelect,
  presenceStatus,
}: ConversationItemWrapperProps) {
  const handleClick = useCallback(() => {
    onSelect(conversation.id);
  }, [onSelect, conversation.id]);

  return (
    <ConversationItem
      conversation={conversation}
      isSelected={isSelected}
      onClick={handleClick}
      presenceStatus={presenceStatus}
    />
  );
});

interface ConversationListProps {
  selectedId?: string;
  onSelect: (conversationId: string) => void;
  businessUnitId?: string;
  getPresence?: (contactId: string) => 'online' | 'typing' | 'recording' | 'offline';
  /** ARK (06/11/2026): abre a conversa de um numero (ou a janela de nova conversa se nao existir) */
  onOpenByPhone?: (phone: string) => void;
}

const CHANNEL_OPTIONS: { id: ChannelType | 'all'; label: string }[] = [
  { id: 'all', label: 'Todos os canais' },
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'instagram', label: 'Instagram' },
  { id: 'tiktok', label: 'TikTok' },
  { id: 'email', label: 'Email' },
  { id: 'sms', label: 'SMS' },
];

// ARK (06/11/2026): filtros da lista lembrados no navegador (canal, nao lidas, tags e aba) ate o
// usuario limpar. Antes viviam so na memoria da tela: recarregar a pagina ou sair de Mensagens e
// voltar zerava o filtro de WhatsApp e a lista voltava a misturar Instagram/ManyChat.
const FILTERS_STORAGE_KEY = 'ark.messaging.filters.v1';
type SavedFilters = { status?: unknown; channel?: unknown; unreadOnly?: unknown; tags?: unknown };

export const ConversationList = memo(function ConversationList({
  selectedId,
  onSelect,
  businessUnitId,
  getPresence,
  onOpenByPhone,
}: ConversationListProps) {
  // ARK: 'awaiting' = aba "Nao respondidas" (aberta + ultima mensagem do lead)
  const [statusFilter, setStatusFilter] = useState<ConversationStatus | 'all' | 'awaiting'>('open');
  const [searchQuery, setSearchQuery] = useState('');
  // ARK (vistoria 19/12, rodada 2): a busca ia ao banco a CADA tecla (ILIKE em 7,7 mil conversas, com
  // canal, contato e responsavel) e cada variante ficava em cache. Agora espera 300 ms sem digitar.
  // Limpar o campo vale na hora.
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    if (!searchQuery) {
      setDebouncedSearch('');
      return;
    }
    const t = setTimeout(() => setDebouncedSearch(searchQuery), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);
  // ARK (06/11/2026): "Abrir por numero"
  const [showOpenByPhone, setShowOpenByPhone] = useState(false);
  const [phoneInput, setPhoneInput] = useState('');
  const phoneInputDigits = phoneInput.replace(/\D/g, '');
  const searchDigits = searchQuery.replace(/\D/g, '');
  const searchLooksPhone = searchDigits.length >= 10 && /^[\d\s()+\-.]+$/.test(searchQuery.trim());
  const [channelFilter, setChannelFilter] = useState<ChannelType | 'all'>('all');
  const [showUnreadOnly, setShowUnreadOnly] = useState(false);
  // ARK: filtro por tag do contato (qualquer uma das marcadas)
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const { data: availableTags = [] } = useContactTagsQuery();
  const toggleTag = useCallback((tag: string) => {
    setTagFilter((prev) => (prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]));
  }, []);
  const [showFilters, setShowFilters] = useState(false);

  // Filtros lembrados: salvar so depois de carregar (o efeito de salvar vem ANTES do de carregar de
  // proposito — na montagem ele roda com o ref ainda false e nao sobrescreve o que esta salvo).
  const filtersLoadedRef = useRef(false);
  useEffect(() => {
    if (!filtersLoadedRef.current) return;
    try {
      window.localStorage.setItem(
        FILTERS_STORAGE_KEY,
        JSON.stringify({ status: statusFilter, channel: channelFilter, unreadOnly: showUnreadOnly, tags: tagFilter })
      );
    } catch {
      /* armazenamento indisponivel: segue sem lembrar */
    }
  }, [statusFilter, channelFilter, showUnreadOnly, tagFilter]);
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(FILTERS_STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as SavedFilters;
        if (saved.status === 'open' || saved.status === 'resolved' || saved.status === 'awaiting') setStatusFilter(saved.status);
        if (typeof saved.channel === 'string' && CHANNEL_OPTIONS.some((c) => c.id === saved.channel)) {
          setChannelFilter(saved.channel as ChannelType | 'all');
        }
        if (typeof saved.unreadOnly === 'boolean') setShowUnreadOnly(saved.unreadOnly);
        if (Array.isArray(saved.tags)) setTagFilter(saved.tags.filter((t): t is string => typeof t === 'string'));
      }
    } catch {
      /* valor invalido: ignora */
    }
    filtersLoadedRef.current = true;
  }, []);

  // Botao "Atualizar": recarrega lista, thread aberta e contador da barra lateral.
  // useIsFetching gira o icone enquanto qualquer query de conversas estiver em voo.
  const queryClient = useQueryClient();
  const refreshing = useIsFetching({ queryKey: queryKeys.messagingConversations.all }) > 0;
  const handleRefresh = useCallback(() => {
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.messagingConversations.all }),
      queryClient.invalidateQueries({ queryKey: queryKeys.messagingMessages.all }),
    ]);
  }, [queryClient]);

  const filters: ConversationFilters = useMemo(() => ({
    status: statusFilter === 'awaiting' ? 'open' : statusFilter,
    awaitingReply: statusFilter === 'awaiting' || undefined,
    businessUnitId,
    search: debouncedSearch || undefined,
    channelType: channelFilter !== 'all' ? channelFilter : undefined,
    hasUnread: showUnreadOnly || undefined,
    tags: tagFilter.length ? tagFilter : undefined,
  }), [statusFilter, businessUnitId, debouncedSearch, channelFilter, showUnreadOnly, tagFilter]);

  const {
    data: conversations,
    isLoading,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useConversations(filters);

  // ARK (Onda 1 / 1.1): lista paginada — a sentinela no fim pede a proxima pagina.
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasNextPage) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && !isFetchingNextPage) void fetchNextPage();
      },
      { root: listRef.current, rootMargin: '200px 0px' }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const activeFiltersCount = useMemo(() => {
    let count = 0;
    if (channelFilter !== 'all') count++;
    if (showUnreadOnly) count++;
    if (tagFilter.length) count++;
    return count;
  }, [channelFilter, showUnreadOnly, tagFilter]);

  const clearFilters = () => {
    setChannelFilter('all');
    setShowUnreadOnly(false);
    setTagFilter([]);
  };

  const statusTabs = [
    { id: 'open' as const, label: 'Abertas', icon: Inbox },
    { id: 'awaiting' as const, label: 'Não respondidas', icon: Clock },
    { id: 'resolved' as const, label: 'Resolvidas', icon: CheckCircle },
  ];

  return (
    <div className="flex flex-col h-full bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-white/10">
      {/* Header */}
      <div className="p-4 border-b border-slate-200 dark:border-white/10">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
            Conversas
          </h2>
          <div className="flex items-center gap-1">
          {onOpenByPhone && (
            <button
              type="button"
              onClick={() => setShowOpenByPhone((v) => !v)}
              className={cn(
                'p-2 rounded-lg transition-colors',
                showOpenByPhone
                  ? 'bg-primary-100 dark:bg-primary-500/20 text-primary-600 dark:text-primary-400'
                  : 'text-slate-400 hover:bg-slate-100 dark:hover:bg-white/5 hover:text-slate-600 dark:hover:text-white'
              )}
              title="Abrir conversa por número"
              aria-label="Abrir conversa por número"
              aria-expanded={showOpenByPhone}
            >
              <Phone className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={handleRefresh}
            disabled={refreshing}
            className="p-2 rounded-lg transition-colors text-slate-400 hover:bg-slate-100 dark:hover:bg-white/5 hover:text-slate-600 dark:hover:text-white disabled:opacity-60"
            title="Atualizar conversas"
            aria-label="Atualizar conversas"
          >
            <RefreshCw className={cn('w-4 h-4', refreshing && 'animate-spin')} />
          </button>
          <button
            type="button"
            onClick={() => setShowFilters(!showFilters)}
            className={cn(
              'relative p-2 rounded-lg transition-colors',
              showFilters || activeFiltersCount > 0
                ? 'bg-primary-100 dark:bg-primary-500/20 text-primary-600 dark:text-primary-400'
                : 'text-slate-400 hover:bg-slate-100 dark:hover:bg-white/5 hover:text-slate-600 dark:hover:text-white'
            )}
            title="Filtros"
            aria-label="Filtros"
            aria-expanded={showFilters}
          >
            <Filter className="w-4 h-4" />
            {activeFiltersCount > 0 && (
              <span className="absolute -top-1 -right-1 w-4 h-4 flex items-center justify-center text-[10px] font-bold text-white bg-primary-500 rounded-full">
                {activeFiltersCount}
              </span>
            )}
          </button>
          </div>
        </div>

        {/* ARK (06/11/2026): abrir conversa digitando o numero */}
        {onOpenByPhone && showOpenByPhone && (
          <form
            className="flex gap-2 mb-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (phoneInputDigits.length < 10) return;
              onOpenByPhone(phoneInput);
              setPhoneInput('');
              setShowOpenByPhone(false);
            }}
          >
            <input
              type="tel"
              inputMode="tel"
              autoFocus
              placeholder="Número com DDD"
              value={phoneInput}
              onChange={(e) => setPhoneInput(e.target.value)}
              className="flex-1 min-w-0 px-3 py-2 text-sm bg-slate-100 dark:bg-white/5 border border-transparent rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500 text-slate-900 dark:text-white placeholder-slate-400"
            />
            <button
              type="submit"
              disabled={phoneInputDigits.length < 10}
              className="px-3 py-2 text-sm font-medium rounded-lg bg-primary-100 dark:bg-primary-500/20 text-primary-700 dark:text-primary-300 hover:bg-primary-200 dark:hover:bg-primary-500/30 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Abrir
            </button>
          </form>
        )}

        {/* Search */}
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
          <input
            type="text"
            placeholder="Buscar conversas..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-9 pr-4 py-2 text-sm bg-slate-100 dark:bg-white/5 border border-transparent rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500 text-slate-900 dark:text-white placeholder-slate-400"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* ARK (06/11/2026): a busca e um numero completo -> atalho para abrir a conversa dele em qualquer aba */}
        {onOpenByPhone && searchLooksPhone && (
          <button
            type="button"
            onClick={() => onOpenByPhone(searchQuery)}
            className="mt-2 w-full flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg bg-primary-100 dark:bg-primary-500/20 text-primary-700 dark:text-primary-300 hover:bg-primary-200 dark:hover:bg-primary-500/30 transition-colors text-left"
          >
            <Phone className="w-4 h-4 flex-shrink-0" />
            <span className="truncate">Abrir conversa com {searchQuery.trim()}</span>
          </button>
        )}

        {/* Status tabs */}
        {/* ARK (03/11/2026): 3 abas na coluna de 320 px — cada uma ocupa 1/3, icone so no celular (coluna cheia) */}
        <div className="flex gap-1 mt-3">
          {statusTabs.map((tab) => {
            const isActive = statusFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                title={tab.label}
                className={cn(
                  'flex flex-1 items-center justify-center gap-1.5 px-2 py-1.5 text-sm md:text-xs font-medium rounded-lg transition-colors whitespace-nowrap',
                  isActive
                    ? 'bg-primary-100 dark:bg-primary-500/20 text-primary-700 dark:text-primary-300'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-white/5'
                )}
              >
                <tab.icon className="w-4 h-4 md:hidden" />
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Additional Filters Panel */}
        {showFilters && (
          <div className="mt-3 p-3 bg-slate-50 dark:bg-white/5 rounded-lg space-y-3">
            {/* Channel Filter */}
            <div>
              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1.5">
                Canal
              </label>
              <div className="flex flex-wrap gap-1.5">
                {CHANNEL_OPTIONS.map((channel) => (
                  <button
                    key={channel.id}
                    type="button"
                    onClick={() => setChannelFilter(channel.id)}
                    className={cn(
                      'flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-full transition-colors',
                      channelFilter === channel.id
                        ? 'bg-primary-500 text-white'
                        : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-white/10 hover:border-primary-300'
                    )}
                  >
                    {channel.id !== 'all' && (
                      <ChannelIndicator type={channel.id as ChannelType} size="sm" />
                    )}
                    {channel.id === 'all' ? channel.label : ''}
                  </button>
                ))}
              </div>
            </div>

            {/* ARK: Tag Filter */}
            <div>
              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1.5">
                Tags do contato{tagFilter.length > 1 ? ' (qualquer uma)' : ''}
              </label>
              {availableTags.length === 0 ? (
                <p className="text-xs text-slate-400">Nenhuma tag em uso ainda.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                  {availableTags.map(({ tag, count }) => {
                    const active = tagFilter.includes(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => toggleTag(tag)}
                        aria-pressed={active}
                        title={`${count} contato${count === 1 ? '' : 's'}`}
                        className={cn(
                          'flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-full transition-colors',
                          active
                            ? 'bg-primary-500 text-white'
                            : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-white/10 hover:border-primary-300'
                        )}
                      >
                        {tag}
                        <span className={cn('text-[10px]', active ? 'text-white/80' : 'text-slate-400')}>{count}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Unread Filter */}
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Apenas não lidas
              </label>
              <button
                type="button"
                role="switch"
                aria-checked={showUnreadOnly}
                aria-label="Apenas não lidas"
                onClick={() => setShowUnreadOnly(!showUnreadOnly)}
                className={cn(
                  'relative w-9 h-5 rounded-full transition-colors',
                  showUnreadOnly
                    ? 'bg-primary-500'
                    : 'bg-slate-300 dark:bg-slate-600'
                )}
              >
                <span
                  className={cn(
                    'absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform',
                    showUnreadOnly && 'translate-x-4'
                  )}
                />
              </button>
            </div>

            {/* Clear Filters */}
            {activeFiltersCount > 0 && (
              <button
                type="button"
                onClick={clearFilters}
                className="w-full py-1.5 text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-white transition-colors"
              >
                Limpar filtros
              </button>
            )}
          </div>
        )}
      </div>

      {/* List */}
      <div ref={listRef} className="flex-1 overflow-y-auto">
        {isLoading ? (
          <div className="p-4 space-y-3">
            {[...Array(5)].map((_, i) => (
              <div key={i} className="animate-pulse flex gap-3">
                <div className="w-10 h-10 rounded-full bg-slate-200 dark:bg-slate-700" />
                <div className="flex-1 space-y-2">
                  <div className="h-4 bg-slate-200 dark:bg-slate-700 rounded w-3/4" />
                  <div className="h-3 bg-slate-200 dark:bg-slate-700 rounded w-1/2" />
                </div>
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="p-4 text-center text-red-500">
            Erro ao carregar conversas
          </div>
        ) : conversations?.length === 0 ? (
          <div className="p-8 text-center">
            <Inbox className="w-12 h-12 mx-auto text-slate-300 dark:text-slate-600 mb-3" />
            <p className="text-slate-500 dark:text-slate-400">
              {statusFilter === 'open'
                ? 'Nenhuma conversa aberta'
                : statusFilter === 'awaiting'
                  ? 'Nenhuma conversa aguardando resposta'
                  : 'Nenhuma conversa resolvida'}
            </p>
          </div>
        ) : (
          <>
            {conversations?.map((conversation) => (
              <ConversationItemWrapper
                key={conversation.id}
                conversation={conversation}
                isSelected={conversation.id === selectedId}
                onSelect={onSelect}
                presenceStatus={conversation.contactId && getPresence ? getPresence(conversation.contactId) : undefined}
              />
            ))}
            {hasNextPage && (
              <div ref={sentinelRef} className="py-3 text-center text-xs text-slate-400">
                {isFetchingNextPage ? 'Carregando mais conversas…' : ' '}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
});
