'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { MessageSquare, User, CheckCircle, MoreVertical, LinkIcon, Trash2, RotateCcw, Search, ArrowLeft, Info, X } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from '@/lib/utils';
import { sanitizeUrl } from '@/lib/utils/sanitize';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/context/AuthContext';
import { ConversationList } from './components/ConversationList';
import { MessageThread } from './components/MessageThread';
import { MessageInput } from './components/MessageInput';
import { ContactPanel } from './components/ContactPanel';
import { ContactLinkModal } from './components/Modals/ContactLinkModal';
import { SendToFunnelModal } from './components/Modals/SendToFunnelModal';
import { PullToWhatsAppModal } from './components/Modals/PullToWhatsAppModal';
import { NewConversationModal } from './components/Modals/NewConversationModal';
import { normalizePhoneE164, phoneLookupVariants } from '@/lib/phone';

import { ChannelIndicator } from './components/ChannelIndicator';
import { WindowExpiryBadge } from './components/WindowExpiryBadge';
import { MessageSearchBar } from './components/MessageSearchBar';
import { AssignmentDropdown } from './components/AssignmentDropdown';
import {
  useConversation,
  useMarkConversationRead,
  useResolveConversation,
  useReopenConversation,
  useDeleteConversation,
  addPendingDeletion,
  removePendingDeletion,
} from '@/lib/query/hooks/useConversationsQuery';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Modal } from '@/components/ui/Modal';
import { useRealtimeSyncMessaging } from '@/lib/realtime/useRealtimeSync';
import { queryKeys } from '@/lib/query';
import { useContactPresence } from '@/lib/messaging/hooks/useContactPresence';
import type { ConversationView } from '@/lib/messaging/types';

/** Formas de um telefone gravadas em `external_contact_id` (sempre com "+"): com e sem o nono digito. */
function variantesComMais(phone: string): string[] {
  const todas = phoneLookupVariants(phone).filter((v) => v.startsWith('+'));
  if (!todas.includes(phone)) todas.push(phone);
  return todas;
}

interface MessagingPageProps {
  initialConversationId?: string;
}

export function MessagingPage({ initialConversationId }: MessagingPageProps = {}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const conversationIdParam = searchParams.get('id');
  const queryClient = useQueryClient();
  const { profile } = useAuth();
  const { getPresence } = useContactPresence();

  const [selectedConversationId, setSelectedConversationId] = useState<string | undefined>(
    initialConversationId || conversationIdParam || undefined
  );

  // ARK: botao "Mensagem" do negocio/contato chega como
  // /messaging?newConversation=true&contactPhone=...&contactId=...&contactName=...
  // Regra: se ja existe conversa com esse telefone (qualquer chip), assume a mais recente
  // (aberta primeiro); senao pergunta o chip e cria a conversa pronta pra mandar mensagem.
  const wantsNewConversation = searchParams.get('newConversation') === 'true';
  const newConvPhoneParam = searchParams.get('contactPhone') || '';
  const newConvContactId = searchParams.get('contactId') || undefined;
  const newConvContactName = searchParams.get('contactName') || undefined;
  const [isNewConvModalOpen, setIsNewConvModalOpen] = useState(false);
  const [newConvPhone, setNewConvPhone] = useState('');
  const handledNewConvRef = useRef(false);

  const openConversation = useCallback((id: string) => {
    setSelectedConversationId(id);
    router.replace(`/messaging?id=${id}`, { scroll: false });
  }, [router]);

  // ARK (06/11/2026): abrir conversa pelo numero digitado (botao "Abrir por numero" e atalho da busca).
  // Aceita com/sem 55 e com mascara; casa pelos ultimos 8 digitos + DDD (numero salvo com/sem o nono
  // digito). Existe conversa (qualquer chip) -> abre a mais recente, aberta primeiro. Nao existe ->
  // janela de nova conversa com o telefone preenchido.
  const openByPhone = useCallback(async (raw: string) => {
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 10) return;
    const full = digits.length >= 12 && digits.startsWith('55') ? digits : digits.length <= 11 ? `55${digits}` : digits;
    const phone = `+${full}`;
    const ddd = full.startsWith('55') ? full.slice(2, 4) : '';
    const { data } = await supabase
      .from('messaging_conversations')
      .select('id, external_contact_id')
      .ilike('external_contact_id', `%${full.slice(-8)}`)
      .order('status', { ascending: true })          // 'open' vem antes de 'resolved'
      .order('last_message_at', { ascending: false, nullsFirst: false })
      .limit(20);
    const rows = (data ?? []) as { id: string; external_contact_id: string | null }[];
    const hit =
      rows.find((r) => r.external_contact_id === phone) ??
      rows.find((r) => {
        const d = (r.external_contact_id ?? '').replace(/\D/g, '');
        return !ddd || (d.startsWith('55') && d.slice(2, 4) === ddd);
      });
    if (hit) {
      openConversation(hit.id);
      return;
    }
    setNewConvPhone(phone);
    setIsNewConvModalOpen(true);
  }, [openConversation]);

  useEffect(() => {
    if (!wantsNewConversation || handledNewConvRef.current || !profile?.organization_id) return;
    handledNewConvRef.current = true;
    const digits = newConvPhoneParam.replace(/\D/g, '');
    const phone = normalizePhoneE164(newConvPhoneParam) || (digits ? `+${digits}` : '');
    if (!phone) {
      router.replace('/messaging', { scroll: false });
      return;
    }
    (async () => {
      // ARK (vistoria 19/12, rodada 3): a busca era por igualdade exata, mas 62 % das conversas do
      // WhatsApp estao gravadas SEM o nono digito (como o numero vem do WhatsApp) e o contato do CRM
      // e sempre COM. O botao "Mensagem" nao achava a conversa e criava uma segunda (20 pares
      // duplicados no mesmo chip em 19/12). Agora procura as duas formas.
      const { data } = await supabase
        .from('messaging_conversations')
        .select('id')
        .in('external_contact_id', variantesComMais(phone))
        .order('status', { ascending: true })          // 'open' vem antes de 'resolved'
        .order('last_message_at', { ascending: false, nullsFirst: false })
        .limit(1);
      if (data && data.length > 0) {
        openConversation(data[0].id);
        return;
      }
      setNewConvPhone(phone);
      setIsNewConvModalOpen(true);
    })();
  }, [wantsNewConversation, newConvPhoneParam, profile?.organization_id, router, openConversation]);

  const handleCreateConversation = useCallback(async (params: {
    channelId: string;
    phoneNumber: string;
    contactName?: string;
    contactId?: string;
  }) => {
    if (!profile?.organization_id) throw new Error('Organização não encontrada');
    // ARK (vistoria 19/12, rodada 3): numero digitado sem o 55 virava "+11999999999" (numero de
    // outro pais). Ate 11 digitos = DDD + numero: entra o 55 na frente.
    const soDigitos = params.phoneNumber.replace(/\D/g, '');
    const phone = `+${soDigitos.length <= 11 ? `55${soDigitos}` : soDigitos}`;

    // Ja existe nesse chip? Assume, mesmo que resolvida (reabre). Procura com e sem o nono digito.
    const { data: existing } = await supabase
      .from('messaging_conversations')
      .select('id, status')
      .eq('channel_id', params.channelId)
      .in('external_contact_id', variantesComMais(phone))
      .order('last_message_at', { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle();
    if (existing?.id) {
      if (existing.status !== 'open') {
        await supabase.from('messaging_conversations').update({ status: 'open' }).eq('id', existing.id);
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.messagingConversations.all });
      openConversation(existing.id);
      return;
    }

    const { data: channel } = await supabase
      .from('messaging_channels')
      .select('business_unit_id')
      .eq('id', params.channelId)
      .maybeSingle();

    const { data: created, error } = await supabase
      .from('messaging_conversations')
      .insert({
        organization_id: profile.organization_id,
        channel_id: params.channelId,
        business_unit_id: channel?.business_unit_id ?? null,
        external_contact_id: phone,
        external_contact_name: params.contactName || newConvContactName || phone,
        contact_id: params.contactId ?? newConvContactId ?? null,
        status: 'open',
        priority: 'normal',
      })
      .select('id')
      .single();
    if (error) throw error;

    queryClient.invalidateQueries({ queryKey: queryKeys.messagingConversations.all });
    openConversation(created.id);
  }, [profile?.organization_id, queryClient, openConversation, newConvContactName, newConvContactId]);
  const [isLinkModalOpen, setIsLinkModalOpen] = useState(false);
  const [isFunnelModalOpen, setIsFunnelModalOpen] = useState(false);
  const [isHandoffModalOpen, setIsHandoffModalOpen] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  // ARK (03/11/2026): no celular/tablet o painel do contato abre como gaveta por cima da conversa
  const [showContactPanel, setShowContactPanel] = useState(false);
  const [replyToMessage, setReplyToMessage] = useState<import('@/lib/messaging/types').MessagingMessage | null>(null);

  // Subscribe to realtime updates
  useRealtimeSyncMessaging();

  // Fetch selected conversation details
  const { data: selectedConversation, isLoading: isConversationLoading } = useConversation(selectedConversationId);

  // Mutations
  const { mutate: markAsRead } = useMarkConversationRead();
  const { mutate: resolveConversation } = useResolveConversation();
  const { mutate: reopenConversation } = useReopenConversation();
  const { mutate: deleteConversation, isPending: isDeleting } = useDeleteConversation();

  // Handle delete conversation
  const handleDeleteConversation = useCallback(() => {
    if (!selectedConversationId) return;

    const idToDelete = selectedConversationId;
    // Mark as pending deletion BEFORE any state updates so the select filter in
    // useConversations immediately starts filtering this ID. This prevents stale
    // refetches (e.g. from markAsRead.onSettled) from re-adding the conversation
    // to the list while the delete mutation is in-flight.
    addPendingDeletion(idToDelete);
    // Safety fallback: if the realtime DELETE event never arrives (network issue, etc.),
    // ensure the guard is eventually cleared so the pending-deletion filter doesn't persist.
    setTimeout(() => removePendingDeletion(idToDelete), 10_000);
    // Clear selection immediately so useConversation becomes disabled (enabled: false)
    // before invalidation or realtime events trigger a refetch of the deleted conversation
    setSelectedConversationId(undefined);
    setShowDeleteConfirm(false);
    router.push('/messaging', { scroll: false });

    // Cancel in-flight refetches so they don't overwrite the optimistic removal below
    queryClient.cancelQueries({ queryKey: queryKeys.messagingConversations.all });

    // Optimistically remove from list cache immediately
    queryClient.setQueriesData(
      { queryKey: queryKeys.messagingConversations.all },
      (old: unknown) => {
        if (!Array.isArray(old)) return old;
        return (old as ConversationView[]).filter((conv) => conv.id !== idToDelete);
      }
    );

    deleteConversation(idToDelete);
  }, [selectedConversationId, deleteConversation, router, queryClient]);

  // Clear URL if conversation was deleted or not found
  useEffect(() => {
    if (selectedConversationId && selectedConversation === null && !isConversationLoading) {
      setSelectedConversationId(undefined);
      router.replace('/messaging', { scroll: false });
    }
  }, [selectedConversationId, selectedConversation, isConversationLoading, router]);

  // Mark as read when opening a conversation
  useEffect(() => {
    if (selectedConversationId && selectedConversation && selectedConversation.unreadCount > 0) {
      markAsRead(selectedConversationId);
    }
  }, [selectedConversationId, selectedConversation, markAsRead]);


  // Update URL when conversation changes
  const handleSelectConversation = useCallback((id: string) => {
    setSelectedConversationId(id);
    // ARK (vistoria 19/12, rodada 3): a faixa "respondendo a" ficava presa de uma conversa para a outra.
    setReplyToMessage(null);
    setShowSearch(false);
    setShowContactPanel(false);
    router.push(`/messaging?id=${id}`, { scroll: false });
  }, [router]);

  // ARK (03/11/2026): botao "voltar" do celular — sai da conversa e mostra a lista de novo
  const handleBackToList = useCallback(() => {
    setSelectedConversationId(undefined);
    setShowSearch(false);
    setShowContactPanel(false);
    router.push('/messaging', { scroll: false });
  }, [router]);

  // Link conversation to contact
  const handleLinkContact = useCallback(async (contactId: string) => {
    if (!selectedConversationId) return;

    const { error } = await supabase
      .from('messaging_conversations')
      .update({ contact_id: contactId })
      .eq('id', selectedConversationId);

    if (error) throw error;

    // ARK (Onda 2): vincular a um contato e uma acao explicita — se o registro ainda era
    // 'conversa', vira contato de verdade.
    await supabase.rpc('promote_contact', { p_contact_id: contactId, p_reason: 'vinculo' });

    // Invalidate queries to refresh data
    queryClient.invalidateQueries({
      queryKey: queryKeys.messagingConversations.all,
    });
    queryClient.invalidateQueries({ queryKey: queryKeys.contacts.all });
  }, [selectedConversationId, queryClient]);

  // ARK (Onda 2): "Enviar para contatos" — promove o registro 'conversa' a contato.
  const [isPromoting, setIsPromoting] = useState(false);
  const handlePromoteContact = useCallback(async () => {
    const contactId = selectedConversation?.contactId;
    if (!contactId) return;
    setIsPromoting(true);
    try {
      const { error } = await supabase.rpc('promote_contact', { p_contact_id: contactId, p_reason: 'manual' });
      if (error) throw error;
      queryClient.invalidateQueries({ queryKey: queryKeys.messagingConversations.all });
      queryClient.invalidateQueries({ queryKey: queryKeys.contacts.all });
    } catch (err) {
      console.error('[Messaging] promote_contact:', err);
    } finally {
      setIsPromoting(false);
    }
  }, [selectedConversation?.contactId, queryClient]);

  // Create contact and link
  // ARK (Onda 2B): "Criar e Vincular" passa pela porta unica — normaliza o telefone (9o digito),
  // reaproveita contato existente (telefone/e-mail/@) e carimba origem:manual.
  const handleCreateContact = useCallback(async (params: { name: string; phone?: string }) => {
    if (!profile?.organization_id) throw new Error('Organization not found');

    const { data, error: createError } = await supabase.rpc('upsert_contact_identity', {
      p_organization_id: profile.organization_id,
      p_name: params.name,
      p_phone: params.phone || null,
      p_channel: 'manual',
      p_lifecycle: 'contato',
    });

    if (createError) throw createError;
    const contactId = (data as { contact_id?: string } | null)?.contact_id;
    if (!contactId) throw new Error('Contato nao criado');
    return contactId;
  }, [profile?.organization_id]);

  // View contact in CRM
  const handleViewContact = useCallback((contactId: string) => {
    router.push(`/contacts?id=${contactId}`);
  }, [router]);

  // View deals for contact
  const handleViewDeals = useCallback((contactId: string) => {
    router.push(`/boards?contact=${contactId}`);
  }, [router]);

  return (
    <div className="h-full flex overflow-hidden pb-[calc(var(--app-bottom-nav-height,0px)+var(--app-safe-area-bottom,0px))]">
      {/* Conversation List — ARK (03/11/2026): no celular ocupa a tela toda e some quando ha conversa aberta */}
      <div className={cn('w-full md:w-80 flex-shrink-0 min-h-0', selectedConversationId ? 'hidden md:block' : 'block')}>
        <ConversationList
          selectedId={selectedConversationId}
          onSelect={handleSelectConversation}
          getPresence={getPresence}
          onOpenByPhone={openByPhone}
        />
      </div>

      {/* Message Thread — ARK (03/11/2026): no celular so aparece com conversa aberta */}
      <div className={cn('flex-1 min-w-0 flex-col bg-slate-50 dark:bg-slate-900/50', selectedConversationId ? 'flex' : 'hidden md:flex')}>
        {selectedConversation ? (
          <>
            {/* Header */}
            <div className="h-16 px-2 md:px-4 flex items-center gap-2 md:gap-3 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-white/10">
              <button
                type="button"
                onClick={handleBackToList}
                className="md:hidden p-2 -ml-1 text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-white rounded-lg"
                title="Voltar para a lista"
                aria-label="Voltar para a lista"
              >
                <ArrowLeft className="w-5 h-5" />
              </button>
              {/* ARK (03/11/2026): no celular/tablet, tocar na foto ou no nome abre o painel do contato */}
              <button
                type="button"
                onClick={() => setShowContactPanel(true)}
                className="flex-1 min-w-0 flex items-center gap-2 md:gap-3 text-left rounded-lg lg:cursor-default lg:pointer-events-none"
                title="Dados do contato"
              >
              <div className="relative flex-shrink-0">
                {sanitizeUrl(selectedConversation.externalContactAvatar) ? (
                  <img
                    src={sanitizeUrl(selectedConversation.externalContactAvatar)}
                    alt={selectedConversation.externalContactName || 'Contato'}
                    className="w-10 h-10 rounded-full object-cover"
                  />
                ) : (
                  <div className="w-10 h-10 rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center">
                    <User className="w-5 h-5 text-slate-400" />
                  </div>
                )}
                <div className="absolute -bottom-0.5 -right-0.5">
                  <ChannelIndicator type={selectedConversation.channelType} size="sm" />
                </div>
              </div>
              <div className="flex-1 min-w-0">
                <h2 className="font-semibold text-slate-900 dark:text-white truncate">
                  {selectedConversation.contactName || selectedConversation.externalContactName || 'Contato desconhecido'}
                </h2>
                <div className="flex items-center gap-2 min-w-0">
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    {selectedConversation.channelName}
                  </p>
                  <WindowExpiryBadge
                    windowExpiresAt={selectedConversation.windowExpiresAt}
                    variant="inline"
                  />
                  <span className="lg:hidden text-[10px] text-primary-600 dark:text-primary-400 whitespace-nowrap">toque p/ dados</span>
                </div>
              </div>
              </button>
              <div className="flex items-center gap-0.5 md:gap-2 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => setShowContactPanel(true)}
                  className="lg:hidden p-2 text-primary-500 hover:bg-primary-50 dark:hover:bg-primary-500/10 rounded-lg transition-colors"
                  title="Dados do contato (funil, follow-up, tags)"
                  aria-label="Dados do contato"
                >
                  <Info className="w-5 h-5" />
                </button>
                <AssignmentDropdown
                  conversationId={selectedConversation.id}
                  assignedUserId={selectedConversation.assignedUserId}
                />
                <button
                  type="button"
                  onClick={() => setShowSearch((v) => !v)}
                  className={cn(
                    'hidden md:block p-2 rounded-lg transition-colors',
                    showSearch
                      ? 'text-primary-500 bg-primary-50 dark:bg-primary-500/10'
                      : 'text-slate-400 hover:text-slate-600 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/5'
                  )}
                  title="Buscar mensagens"
                >
                  <Search className="w-5 h-5" />
                </button>
                {selectedConversation.status === 'open' && (
                  <button
                    type="button"
                    onClick={() => resolveConversation(selectedConversation.id)}
                    className="p-2 text-slate-400 hover:text-green-500 hover:bg-green-50 dark:hover:bg-green-500/10 rounded-lg transition-colors"
                    title="Marcar como resolvida"
                  >
                    <CheckCircle className="w-5 h-5" />
                  </button>
                )}
                {!selectedConversation.contactId && (
                  <button
                    type="button"
                    onClick={() => setIsLinkModalOpen(true)}
                    className="hidden md:block p-2 text-slate-400 hover:text-primary-500 hover:bg-primary-50 dark:hover:bg-primary-500/10 rounded-lg transition-colors"
                    title="Vincular contato"
                  >
                    <LinkIcon className="w-5 h-5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowDeleteConfirm(true)}
                  className="p-2 text-slate-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 rounded-lg transition-colors"
                  title="Excluir conversa"
                >
                  <Trash2 className="w-5 h-5" />
                </button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      className="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/5 rounded-lg transition-colors"
                    >
                      <MoreVertical className="w-5 h-5" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-48">
                    {selectedConversation.status === 'resolved' && (
                      <DropdownMenuItem
                        onClick={() => reopenConversation(selectedConversation.id)}
                        className="gap-2"
                      >
                        <RotateCcw className="w-4 h-4" />
                        Reabrir conversa
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={() => setShowDeleteConfirm(true)}
                      className="gap-2 text-red-600 focus:text-red-600 focus:bg-red-50 dark:focus:bg-red-500/10"
                    >
                      <Trash2 className="w-4 h-4" />
                      Excluir conversa
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            {/* Search Bar */}
            {showSearch && (
              <MessageSearchBar
                conversationId={selectedConversation.id}
                onClose={() => setShowSearch(false)}
              />
            )}

            {/* Messages */}
            <MessageThread
              conversationId={selectedConversation.id}
              presenceStatus={selectedConversation.contactId ? getPresence(selectedConversation.contactId) : undefined}
              onReply={setReplyToMessage}
            />

            {/* Input */}
            <MessageInput
              key={selectedConversation.id}
              conversation={selectedConversation}
              replyTo={replyToMessage}
              onCancelReply={() => setReplyToMessage(null)}
            />
          </>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center text-slate-400 dark:text-slate-500">
            <MessageSquare className="w-16 h-16 mb-4 opacity-50" />
            <p className="text-lg">Selecione uma conversa</p>
            <p className="text-sm">Escolha uma conversa da lista para visualizar</p>
          </div>
        )}
      </div>

      {/* Contact Panel — coluna fixa so em tela larga (lg+) */}
      <div className="hidden lg:block w-80 border-l border-slate-200 dark:border-white/10 bg-white dark:bg-slate-900 flex-shrink-0">
        <ContactPanel
          conversation={selectedConversation}
          isLoading={isConversationLoading && !!selectedConversationId}
          onLinkContact={() => setIsLinkModalOpen(true)}
          onPromoteContact={handlePromoteContact}
          isPromoting={isPromoting}
          onViewContact={handleViewContact}
          onViewDeals={handleViewDeals}
          onSendToFunnel={() => setIsFunnelModalOpen(true)}
          onPullToWhatsApp={() => setIsHandoffModalOpen(true)}
        />
      </div>

      {/* ARK (03/11/2026): celular/tablet — painel do contato como gaveta pela direita (fecha antes de abrir modal, que fica em z-50) */}
      {showContactPanel && selectedConversation && (
        <div className="fixed inset-0 z-[60] lg:hidden">
          <div className="absolute inset-0 bg-black/50" onClick={() => setShowContactPanel(false)} aria-hidden="true" />
          <div className="absolute right-0 top-0 h-full w-full max-w-sm bg-white dark:bg-slate-900 shadow-2xl flex flex-col">
            <div className="h-12 px-3 flex items-center justify-between border-b border-slate-200 dark:border-white/10">
              <span className="text-sm font-semibold text-slate-700 dark:text-slate-200">Dados do contato</span>
              <button
                type="button"
                onClick={() => setShowContactPanel(false)}
                className="p-2 text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-white rounded-lg"
                aria-label="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto">
              <ContactPanel
                conversation={selectedConversation}
                isLoading={isConversationLoading && !!selectedConversationId}
                onLinkContact={() => { setShowContactPanel(false); setIsLinkModalOpen(true); }}
                onPromoteContact={handlePromoteContact}
                isPromoting={isPromoting}
                onViewContact={handleViewContact}
                onViewDeals={handleViewDeals}
                onSendToFunnel={() => { setShowContactPanel(false); setIsFunnelModalOpen(true); }}
                onPullToWhatsApp={() => { setShowContactPanel(false); setIsHandoffModalOpen(true); }}
              />
            </div>
          </div>
        </div>
      )}

      {/* Puxar pro WhatsApp: handoff do Instagram com disparo imediato */}
      {selectedConversation?.contactId && (
        <PullToWhatsAppModal
          isOpen={isHandoffModalOpen}
          onClose={() => setIsHandoffModalOpen(false)}
          contactId={selectedConversation.contactId}
          contactName={
            selectedConversation.contactName ||
            selectedConversation.externalContactName ||
            'Contato'
          }
          originTag={`origem:${selectedConversation.channelType}`}
          onDone={(conversationId) => router.push(`/messaging?id=${conversationId}`)}
        />
      )}

      {/* Enviar pro Funil Modal */}
      {selectedConversation?.contactId && (
        <SendToFunnelModal
          isOpen={isFunnelModalOpen}
          onClose={() => setIsFunnelModalOpen(false)}
          contactId={selectedConversation.contactId}
          contactName={
            selectedConversation.contactName ||
            selectedConversation.externalContactName ||
            'Contato'
          }
          conversationId={selectedConversation.id}
          channelName={selectedConversation.channelName}
        />
      )}

      {/* ARK: nova conversa a partir do botao Mensagem (fora do bloco condicional acima) */}
      <NewConversationModal
        isOpen={isNewConvModalOpen}
        onClose={() => {
          setIsNewConvModalOpen(false);
          if (!selectedConversationId) router.replace('/messaging', { scroll: false });
        }}
        onCreateConversation={handleCreateConversation}
        defaultContactId={newConvContactId}
        defaultContactName={newConvContactName}
        defaultContactPhone={newConvPhone}
      />

      {/* Contact Link Modal */}
      <ContactLinkModal
        isOpen={isLinkModalOpen}
        onClose={() => setIsLinkModalOpen(false)}
        onLinkContact={handleLinkContact}
        onCreateContact={handleCreateContact}
        currentContactId={selectedConversation?.contactId}
        suggestedPhone={selectedConversation?.contactPhone || undefined}
        suggestedName={selectedConversation?.externalContactName || undefined}
      />

      {/* Delete Confirmation Modal */}
      <Modal
        isOpen={showDeleteConfirm}
        onClose={() => setShowDeleteConfirm(false)}
        title="Excluir conversa"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-slate-600 dark:text-slate-300">
            Tem certeza que deseja excluir esta conversa? Todas as mensagens serão perdidas permanentemente.
          </p>
          <div className="flex gap-3 justify-end">
            <button
              type="button"
              onClick={() => setShowDeleteConfirm(false)}
              className="px-4 py-2 text-sm font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors"
              disabled={isDeleting}
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={handleDeleteConversation}
              disabled={isDeleting}
              className="px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors disabled:opacity-50"
            >
              {isDeleting ? 'Excluindo...' : 'Excluir'}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
