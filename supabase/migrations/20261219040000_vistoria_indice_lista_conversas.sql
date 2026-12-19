-- PROPOSTA (19/12/2026, rodada 2) - APLICADA em 19/12/2026 (OK do Mauricio). Achado V1 (velocidade).
--
-- PROBLEMA
--   A lista de conversas da tela Mensagens ordena por
--     last_message_at DESC NULLS LAST, id ASC   (lib/query/hooks/useMessagingConversationsQuery.ts e useConversationsQuery.ts)
--   Os indices existentes sao (organization_id, status, last_message_at DESC), que no Postgres quer dizer
--   NULLS FIRST. A ordem nao bate, entao o banco le TODAS as conversas abertas (7.475 de 7.713), busca canal,
--   contato e responsavel de cada uma e so depois corta as 50 da pagina.
--   Medido em pg_stat_statements: 58.833 chamadas, media 174 ms, pior caso 7 s; variantes de 485 ms.
--
-- ENSAIO (19/12, EXPLAIN ANALYZE no papel de usuario real, indice criado e desfeito na mesma transacao):
--   admin:    463 ms -> 9,5 ms        vendedor: 334 ms -> 7,5 ms
--
-- APLICACAO: CREATE INDEX CONCURRENTLY nao roda dentro de transacao -> rodar este arquivo sozinho,
--   um comando por chamada. Tabela pequena (3 MB): termina em menos de 1 s e nao trava a escrita.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mc_lista_org_status_ultima
  ON public.messaging_conversations (organization_id, status, last_message_at DESC NULLS LAST, id);

-- Depois de aplicar, conferir: select indisvalid from pg_index where indexrelid = 'public.idx_mc_lista_org_status_ultima'::regclass;
-- Sobra para uma limpeza futura (nao faz parte desta proposta): idx_messaging_conversations_unit_status_date (3,5 MB, 0 usos).
