-- PROPOSTA (19/12/2026, rodada 2) - NAO APLICADA. Achado S3 (seguranca).
--
-- PROBLEMA
--   O aviso de seguranca do Supabase lista 32 funcoes SECURITY DEFINER que qualquer pessoa SEM login consegue
--   chamar pela API (a chave publica "anon" vai no navegador). A maioria confere auth.uid() por dentro e esta
--   certa. Estas quatro NAO conferem nada e escrevem no banco:
--     cleanup_rate_limits(int)                  apaga linhas de rate_limits
--     update_message_status_if_newer(text,...)  muda o status de uma mensagem pelo id externo (da para marcar "falhou")
--     expire_old_pending_advances()             expira avancos de etapa pendentes da IA
--     trigger_hitl_alerts()                     grava alertas em deal_activities
--   Quem usa de verdade (conferido no codigo em 19/12):
--     update_message_status_if_newer -> so edge functions (meta, resend, zapi), com a chave de servico
--     expire_old_pending_advances    -> lib/ai/agent/hitl-stage-advance.ts (rota de servidor com sessao do usuario)
--     cleanup_rate_limits, trigger_hitl_alerts -> ninguem no codigo
--   validate_api_key fica como esta: a API publica chama com a chave anon de proposito (lib/public-api/auth.ts).
--
-- CORRECAO: tirar o direito de execucao de quem nao precisa. A chave de servico continua podendo tudo.

REVOKE EXECUTE ON FUNCTION public.cleanup_rate_limits(integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.update_message_status_if_newer(text, text, timestamp with time zone, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.trigger_hitl_alerts() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.expire_old_pending_advances() FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.cleanup_rate_limits(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.update_message_status_if_newer(text, text, timestamp with time zone, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.trigger_hitl_alerts() TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_old_pending_advances() TO authenticated, service_role;

-- Conferir depois:
--   select proname, has_function_privilege('anon', oid, 'execute') anon, has_function_privilege('authenticated', oid, 'execute') auth
--     from pg_proc where proname in ('cleanup_rate_limits','update_message_status_if_newer','trigger_hitl_alerts','expire_old_pending_advances');
