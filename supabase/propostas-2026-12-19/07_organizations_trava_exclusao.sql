-- PROPOSTA (19/12/2026, rodada 2) - NAO APLICADA. Achado S2 (seguranca) - O MAIS GRAVE DA VISTORIA.
--
-- PROBLEMA
--   A tabela `organizations` tem uma unica regra, "authenticated_access": FOR ALL TO authenticated
--   USING (deleted_at IS NULL) WITH CHECK (true). Ou seja: QUALQUER usuario logado (vendedor inclusive)
--   pode ler, criar, alterar e APAGAR organizacoes direto pela API do banco, sem passar pelo CRM.
--   42 tabelas apontam para `organizations` com ON DELETE CASCADE (contatos, negocios, funis, canais,
--   conversas, perfis...). Um DELETE na organizacao apaga o CRM inteiro. O plano gratuito nao tem backup
--   automatico.
--
-- COMPROVADO em 19/12/2026 (teste desfeito no fim, com uma organizacao de mentira criada no proprio teste):
--   vendedor apagou a organizacao de mentira (1 linha), criou outra e alterou a real (update sem mudanca).
--
-- QUEM USA `organizations` NO CODIGO (conferido): so leitura pelo navegador/servidor com sessao
--   (lib/ai/agent/context-builder.ts, lib/ai/briefing/briefing.service.ts, app/api/health/route.ts).
--   Criar e apagar acontecem so com a chave de servico (app/api/setup-instance, lib/installer), que
--   ignora estas regras e continua funcionando.
--
-- CORRECAO
--   Ler: so a propria organizacao. Alterar: so admin da propria organizacao, sem poder marcar como apagada.
--   Criar e apagar: ninguem pelo navegador.

DROP POLICY IF EXISTS authenticated_access ON public.organizations;

CREATE POLICY organizations_select_propria ON public.organizations
  FOR SELECT TO authenticated
  USING (id = public.get_user_org_id() AND deleted_at IS NULL);

CREATE POLICY organizations_update_admin ON public.organizations
  FOR UPDATE TO authenticated
  USING (
    id = public.get_user_org_id()
    AND deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.role = 'admin')
  )
  WITH CHECK (id = public.get_user_org_id() AND deleted_at IS NULL);

REVOKE INSERT, DELETE, TRUNCATE ON public.organizations FROM anon, authenticated;

-- Conferir depois:
--   select polname, polcmd from pg_policy where polrelid = 'public.organizations'::regclass;
--   select has_table_privilege('authenticated','public.organizations','delete');   -- tem que dar false
