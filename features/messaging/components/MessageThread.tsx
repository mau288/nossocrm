'use client';

import React, { useEffect, useRef, useCallback, useMemo, useState } from 'react';
import { format, isSameDay } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { Loader2, MessageSquare, ArrowDown } from 'lucide-react';
import { PresenceIndicator } from './PresenceIndicator';
import { MessageBubble } from './MessageBubble';
import { useMessagesInfinite } from '@/lib/query/hooks/useMessagesQuery';
import type { MessagingMessage } from '@/lib/messaging/types';

/** Tipos de pacote da Evolution que nao sao mensagem visivel. */
const HIDDEN_WHATSAPP_TYPES = new Set([
  'secretEncryptedMessage', // edicao (a original ganha "editada")
  'reactionMessage', // reacao (vira pilula na mensagem-alvo)
  'albumMessage', // aviso "vem N fotos" — as fotos chegam como mensagens proprias
  'senderKeyDistributionMessage',
  'protocolMessage',
]);

interface MessageThreadProps {
  conversationId: string;
  /** Contact presence status from useContactPresence */
  presenceStatus?: 'online' | 'typing' | 'recording' | 'offline';
  onReply?: (message: MessagingMessage) => void;
}

function DateDivider({ date }: { date: Date }) {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);

  let label: string;
  if (isSameDay(date, today)) {
    label = 'Hoje';
  } else if (isSameDay(date, yesterday)) {
    label = 'Ontem';
  } else {
    label = format(date, "d 'de' MMMM", { locale: ptBR });
  }

  return (
    <div className="flex items-center justify-center my-4">
      <span className="px-3 py-1 text-xs font-medium text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-slate-800 rounded-full">
        {label}
      </span>
    </div>
  );
}

export function MessageThread({ conversationId, presenceStatus, onReply }: MessageThreadProps) {
  const {
    data,
    isLoading,
    error,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = useMessagesInfinite(conversationId);

  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const isLoadingOlderRef = useRef(false);
  // ARK (06/11/2026): a rolagem acompanha a ULTIMA mensagem (id), nao a quantidade na tela. Com 50+
  // mensagens carregadas a nova entrava, a mais antiga saia, a contagem nao mudava e a tela ficava
  // parada — a mensagem estava la, abaixo do que se via.
  const lastMessageIdRef = useRef<string | null>(null);
  const lastConversationRef = useRef<string | null>(null);
  const [hasNewBelow, setHasNewBelow] = useState(false);

  // Flatten pages into single message array (chronological order).
  // Filter out reaction messages — they are displayed as pills on the target
  // message bubble, not as standalone bubbles in the thread.
  // ARK: tambem ficam de fora os pacotes internos do WhatsApp que o espelho antigo gravou como
  // texto cru ("[secretEncryptedMessage]", "[mensagem]" de reacao, aviso de album...).
  // ARK (vistoria 19/12, rodada 3): a pagina 0 e a MAIS NOVA e cada pagina seguinte e mais antiga.
  // Juntar na ordem das paginas punha o historico antigo EMBAIXO das mensagens novas ao rolar para
  // cima (conversa com mais de 50 mensagens), e a mensagem que chegava pelo tempo real entrava no
  // meio. Agora: paginas da mais antiga para a mais nova, sem repetir id, ordenado pelo horario.
  const messages = useMemo(() => {
    const paginas = data?.pages ?? [];
    const vistos = new Set<string>();
    const todas: (typeof paginas)[number]['messages'] = [];
    for (let i = paginas.length - 1; i >= 0; i--) {
      for (const m of paginas[i].messages) {
        if (vistos.has(m.id)) continue;
        vistos.add(m.id);
        todas.push(m);
      }
    }
    const quando = (texto: string | undefined) => {
      const t = texto ? Date.parse(texto) : NaN;
      return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER; // sem horario = recem-criada, vai para o fim
    };
    todas.sort((a, b) => quando(a.createdAt) - quando(b.createdAt));
    return todas.filter(
      (m) =>
        m.contentType !== 'reaction' &&
        !HIDDEN_WHATSAPP_TYPES.has(String(m.metadata?.message_type ?? '')),
    );
  }, [data]);

  const lastMessage = messages.length ? messages[messages.length - 1] : null;
  const lastMessageId = lastMessage?.id ?? null;
  const lastMessageDirection = lastMessage?.direction ?? null;

  const scrollToBottom = useCallback((behavior: ScrollBehavior) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setHasNewBelow(false);
  }, []);

  // Mensagem nova: desce a tela se a gente mandou ou se o leitor esta perto do fim; se ele estiver
  // lendo mensagens antigas la em cima, mostra o aviso "Nova mensagem" em vez de puxar a tela.
  // Troca de conversa (ou primeira carga): vai direto para o fim.
  useEffect(() => {
    const el = scrollRef.current;
    if (!lastMessageId || !el) return;
    const conversationChanged = lastConversationRef.current !== conversationId;
    if (conversationChanged || lastMessageIdRef.current === null) {
      lastConversationRef.current = conversationId;
      lastMessageIdRef.current = lastMessageId;
      setHasNewBelow(false);
      el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
      requestAnimationFrame(() => el.scrollTo({ top: el.scrollHeight, behavior: 'auto' }));
      return;
    }
    if (lastMessageIdRef.current === lastMessageId) return;
    lastMessageIdRef.current = lastMessageId;
    isLoadingOlderRef.current = false;
    // O DOM ja tem a bolha nova quando o efeito roda; 400 px cobre a bolha + a folga de leitura.
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (lastMessageDirection === 'outbound' || distanceFromBottom < 400) {
      scrollToBottom('smooth');
    } else {
      setHasNewBelow(true);
    }
  }, [lastMessageId, lastMessageDirection, conversationId, scrollToBottom]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !hasNewBelow) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) setHasNewBelow(false);
  }, [hasNewBelow]);

  // IntersectionObserver on sentinel to trigger loading older messages
  const handleSentinel = useCallback(
    (entries: IntersectionObserverEntry[]) => {
      const [entry] = entries;
      if (entry.isIntersecting && hasNextPage && !isFetchingNextPage) {
        const el = scrollRef.current;
        const prevScrollHeight = el?.scrollHeight || 0;

        isLoadingOlderRef.current = true;
        fetchNextPage().then(() => {
          // Preserve scroll position after loading older messages
          requestAnimationFrame(() => {
            if (el) {
              const newScrollHeight = el.scrollHeight;
              el.scrollTop += newScrollHeight - prevScrollHeight;
            }
          });
        });
      }
    },
    [hasNextPage, isFetchingNextPage, fetchNextPage]
  );

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel) return;

    const observer = new IntersectionObserver(handleSentinel, {
      root: scrollRef.current,
      threshold: 0.1,
    });
    observer.observe(sentinel);

    return () => observer.disconnect();
  }, [handleSentinel]);

  // Group messages by date — must be before early returns (Rules of Hooks)
  const messagesWithDates = useMemo(() => {
    const result: Array<
      { type: 'date'; date: Date } | { type: 'message'; message: MessagingMessage }
    > = [];
    let lastDate: string | null = null;

    messages.forEach((message) => {
      const messageDate = new Date(message.createdAt);
      const dateKey = format(messageDate, 'yyyy-MM-dd');

      if (dateKey !== lastDate) {
        result.push({ type: 'date', date: messageDate });
        lastDate = dateKey;
      }
      result.push({ type: 'message', message });
    });

    return result;
  }, [messages]);

  if (isLoading) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="animate-pulse text-slate-400">Carregando mensagens...</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="text-red-500">Erro ao carregar mensagens</div>
      </div>
    );
  }

  if (messages.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-slate-400 dark:text-slate-500">
        <MessageSquare className="w-12 h-12 mb-3 opacity-50" />
        <p>Nenhuma mensagem ainda</p>
        <p className="text-sm">Envie uma mensagem para iniciar a conversa</p>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      role="log"
      aria-live="polite"
      aria-label="Mensagens da conversa"
      className="flex-1 overflow-y-auto p-4 space-y-2 bg-slate-50 dark:bg-slate-900/50"
      onScroll={handleScroll}
    >
      {/* Sentinel for loading older messages */}
      <div ref={sentinelRef} className="h-1" />

      {isFetchingNextPage && (
        <div className="flex items-center justify-center py-3">
          <Loader2 className="w-4 h-4 animate-spin text-slate-400 mr-2" />
          <span className="text-xs text-slate-400">Carregando mensagens anteriores...</span>
        </div>
      )}

      {messagesWithDates.map((item, index) => {
        if (item.type === 'date') {
          return <DateDivider key={`date-${format(item.date, 'yyyy-MM-dd')}`} date={item.date} />;
        }
        return (
          <MessageBubble
            key={item.message.id}
            message={item.message}
            conversationId={conversationId}
            allMessages={messages}
            onReply={onReply}
          />
        );
      })}

      {/* Typing / recording indicator */}
      {presenceStatus && presenceStatus !== 'offline' && presenceStatus !== 'online' && (
        <div className="flex items-center gap-2 px-2 py-1.5">
          <PresenceIndicator status={presenceStatus} showLabel size="md" />
        </div>
      )}

      {/* ARK (06/11/2026): aviso de mensagem nova abaixo do que o leitor esta vendo */}
      {hasNewBelow && (
        <div className="sticky bottom-2 flex justify-center pointer-events-none">
          <button
            type="button"
            onClick={() => scrollToBottom('smooth')}
            className="pointer-events-auto flex items-center gap-1.5 px-3 py-1.5 text-sm font-semibold rounded-full shadow-lg bg-primary-500 text-black hover:bg-primary-400 transition-colors"
          >
            <ArrowDown className="w-4 h-4" />
            Nova mensagem
          </button>
        </div>
      )}
    </div>
  );
}
