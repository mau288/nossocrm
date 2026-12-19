-- PROPOSTA (19/12/2026, rodada 2) - NAO APLICADA. Achado V3 (espaco). DEPENDE DE DECISAO DO MAURICIO: apaga dado.
--
-- PROBLEMA
--   messaging_webhook_events e o registro bruto do que a Evolution/Zernio mandam. Serve para nao processar
--   o mesmo evento duas vezes e para diagnostico. Nunca e limpo: 146.649 linhas desde 30/08/2026, 249 MB,
--   76 % do banco (327 MB de um plano de 500 MB). 68.917 linhas tem mais de 30 dias (89 MB so de payload).
--   A conversa e as mensagens NAO moram aqui (ficam em messaging_conversations / messaging_messages).
--
-- CORRECAO: tarefa diaria que apaga eventos ja processados e sem erro com mais de 30 dias, em lotes.
--   Evento com erro fica (sao poucos e servem de diagnostico). O prazo de 30 dias e sugestao.
--
-- A PRIMEIRA limpeza (68 mil linhas) deve ser feita em lotes, fora do horario de pico, e so depois de uma
-- copia do banco no dia. O espaco so volta de verdade depois de VACUUM (FULL trava a tabela: combinar horario).

CREATE OR REPLACE FUNCTION public.limpa_eventos_webhook_antigos(p_dias integer DEFAULT 30, p_lote integer DEFAULT 5000)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_apagadas integer;
BEGIN
  IF p_dias < 14 THEN
    RAISE EXCEPTION 'Prazo minimo de retencao: 14 dias';
  END IF;
  DELETE FROM public.messaging_webhook_events
   WHERE id IN (
     SELECT id FROM public.messaging_webhook_events
      WHERE created_at < now() - make_interval(days => p_dias)
        AND processed = true
        AND error IS NULL
      LIMIT p_lote
   );
  GET DIAGNOSTICS v_apagadas = ROW_COUNT;
  RETURN v_apagadas;
END;
$$;

REVOKE ALL ON FUNCTION public.limpa_eventos_webhook_antigos(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.limpa_eventos_webhook_antigos(integer, integer) TO service_role;

-- Indice que a limpeza (e qualquer consulta por data) precisa: hoje filtrar por created_at varre a tabela.
-- Rodar sozinho, fora de transacao:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mwe_created_at ON public.messaging_webhook_events (created_at);

-- Agendamento (so depois da primeira limpeza manual em lotes): todo dia as 04:10 de Brasilia (07:10 UTC).
--   SELECT cron.schedule('limpa-eventos-webhook', '10 7 * * *', $cron$SELECT public.limpa_eventos_webhook_antigos(30, 5000)$cron$);
