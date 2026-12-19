-- PROPOSTA (19/12/2026, rodada 2) - APLICADA em 19/12/2026 (OK do Mauricio). Achado V2 (velocidade).
--
-- PROBLEMA
--   A function gestao-alertas roda a cada 10 min (cron job 4) e consulta
--     messaging_webhook_events WHERE channel_id IN (...) AND error IS NOT NULL AND created_at > agora-10min
--   (supabase/functions/gestao-alertas/index.ts, alertWebhook). Nao existe indice que sirva: o banco varre a
--   tabela inteira (146 mil linhas, 133 MB) para achar 67 linhas com erro.
--   Medido em pg_stat_statements: 5.965 chamadas, media 4.774 ms cada = 7,9 horas de banco gastas.
--
-- CORRECAO: indice parcial so das linhas com erro (hoje 67 linhas; o indice fica com poucos kB).
-- APLICACAO: CONCURRENTLY, fora de transacao. Le a tabela uma vez (alguns segundos) sem travar a escrita.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mwe_com_erro
  ON public.messaging_webhook_events (created_at DESC)
  WHERE error IS NOT NULL;

-- Conferir: select indisvalid from pg_index where indexrelid = 'public.idx_mwe_com_erro'::regclass;
