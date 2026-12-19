-- APLICADA em 19/12/2026 (OK do Mauricio). Vistoria, achado V2 (continuacao).
--
-- PROBLEMA
--   O agendamento `gestao-alertas` (cron, a cada 10 min) chama a function com net.http_post sem
--   informar o tempo de espera, entao vale o padrao do pg_net: 5.000 ms. A function responde em
--   4,2 a 4,6 s (medido em 19/12, ja com o indice idx_mwe_com_erro) e, quando passa de 5 s, o
--   agendador desiste de esperar e registra "Timeout of 5000 ms reached" (cerca de 40 vezes em 24 h).
--
-- CORRECAO
--   Esperar ate 15 s. So o tempo de espera muda: endereco, cabecalhos, corpo e horario ficam iguais.
--   A troca e feita dentro do banco, sem ler nem copiar o segredo do cabecalho. Roda de novo sem efeito.

DO $$
DECLARE
  v_id bigint;
  v_cmd text;
BEGIN
  SELECT jobid, command INTO v_id, v_cmd FROM cron.job WHERE jobname = 'gestao-alertas';
  IF v_id IS NULL THEN
    RAISE NOTICE 'agendamento gestao-alertas nao existe; nada a fazer';
    RETURN;
  END IF;
  IF v_cmd LIKE '%timeout_milliseconds%' THEN
    RAISE NOTICE 'agendamento ja tem tempo de espera definido; nada a fazer';
    RETURN;
  END IF;
  IF (length(v_cmd) - length(replace(v_cmd, 'body := ''{}''::jsonb', ''))) / length('body := ''{}''::jsonb') <> 1 THEN
    RAISE EXCEPTION 'comando do agendamento nao esta no formato esperado; nao alterei';
  END IF;
  PERFORM cron.alter_job(
    job_id := v_id,
    command := replace(v_cmd, 'body := ''{}''::jsonb', 'body := ''{}''::jsonb, timeout_milliseconds := 15000')
  );
END $$;

-- Para desfazer: cron.alter_job(job_id, command := replace(command, ', timeout_milliseconds := 15000', ''))
-- Conferir: select regexp_replace(command, '[0-9a-f]{24,}', '***', 'g') from cron.job where jobname = 'gestao-alertas';
