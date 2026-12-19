-- PROPOSTA (19/12/2026) — APLICADA em 19/12/2026 (OK do Mauricio). Vistoria do CRM, achado S1.
-- So vira migracao (mover para supabase/migrations/) depois do OK do Mauricio e do ensaio em
-- transacao com ROLLBACK.
-- ENSAIADA em 19/12/2026 (tudo desfeito no fim): vendedor->admin BLOQUEADO (42501); vendedor edita o proprio
-- perfil passa; admin logado trocando o proprio papel pelo navegador bloqueado; servidor (chave de servico) passa.
-- Controle sem a trava, no mesmo dia: vendedor->admin PASSOU. Politica real conferida em pg_policy: so `id = auth.uid()`.
--
-- PROBLEMA
--   A regra "profiles_update" (20260221200001) so confere `id = auth.uid()`. Ela deixa o usuario
--   editar a PROPRIA linha inteira — inclusive `role` e `organization_id`. Pelo navegador, um
--   vendedor consegue se promover a admin com um PATCH direto no PostgREST.
--   Confirmado no banco (pg_policy) e por teste desfeito em 19/12/2026.
--
-- CORRECAO
--   Gatilho BEFORE UPDATE: quando quem altera e um usuario logado (JWT `authenticated`), `role`,
--   `organization_id` e `is_ai_agent` nao podem mudar. Rotas do servidor (service_role) e o SQL
--   Editor continuam livres — e por elas que o admin troca papel de alguem.
--
-- ANTES DE APLICAR, conferir no banco:
--   select polname, pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)
--     from pg_policy where polrelid = 'public.profiles'::regclass;
--   select tgname from pg_trigger where tgrelid = 'public.profiles'::regclass and not tgisinternal;

CREATE OR REPLACE FUNCTION public.profiles_protege_campos_sensiveis()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Sem JWT (SQL Editor, migracao) ou com a chave de servico: passa.
  IF auth.uid() IS NULL OR coalesce(auth.role(), '') = 'service_role' THEN
    RETURN NEW;
  END IF;

  IF NEW.role IS DISTINCT FROM OLD.role
     OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.is_ai_agent IS DISTINCT FROM OLD.is_ai_agent THEN
    RAISE EXCEPTION 'Papel, organizacao e marca de agente so mudam pela area de Equipe (administrador).'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS profiles_protege_campos_sensiveis ON public.profiles;
CREATE TRIGGER profiles_protege_campos_sensiveis
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.profiles_protege_campos_sensiveis();

-- ENSAIO SUGERIDO (dentro de BEGIN ... ROLLBACK):
--   set local role authenticated;
--   set local request.jwt.claims = '{"sub":"<id de um vendedor>","role":"authenticated"}';
--   update public.profiles set role = 'admin' where id = '<id do vendedor>';   -- tem que dar 42501
--   update public.profiles set nickname = 'teste' where id = '<id do vendedor>'; -- tem que passar
