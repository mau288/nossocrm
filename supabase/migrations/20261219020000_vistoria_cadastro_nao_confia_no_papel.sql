-- PROPOSTA (19/12/2026, rodada 2) - APLICADA em 19/12/2026 (OK do Mauricio). Achado S1 (seguranca). Anda junto com uma mudanca de
-- CONFIGURACAO (nao e SQL): desligar o cadastro publico no Supabase (Authentication > Sign In / Providers >
-- "Allow new users to sign up" = desligado; pela API: PATCH /v1/projects/<ref>/config/auth {"disable_signup": true}).
--
-- PROBLEMA
--   1. O cadastro publico esta LIGADO (disable_signup = false). A chave publica do projeto vai no navegador,
--      entao qualquer pessoa pode chamar o cadastro do Supabase direto, sem passar pela tela do CRM.
--   2. O gatilho handle_new_user copia `role` e `organization_id` dos dados que a propria pessoa manda no
--      cadastro (raw_user_meta_data). Quem mandar {"role":"admin","organization_id":"<id da organizacao>"}
--      nasce ADMIN dentro da organizacao.
--   Protecao que existe hoje: sem o id da organizacao o cadastro falha (get_singleton_organization_id exige
--   usuario logado) e a pessoa precisa confirmar o e-mail dela. O id da organizacao aparece em toda resposta
--   da API para quem ja e (ou ja foi) usuario do CRM.
--
-- COMPROVADO em 19/12/2026 (usuario de mentira inserido e desfeito na mesma transacao):
--   com o id da organizacao: perfil criado com papel admin; enxerga 7.032 contatos, 7.713 conversas e os
--   8 canais com credencial. Sem o id: o cadastro falha.
--
-- O CRM NAO USA o cadastro publico: usuarios nascem pelo convite (app/api/invites/accept) e pela instalacao
--   (app/api/setup-instance, lib/installer), sempre com a chave de servico, e as tres rotas gravam o papel
--   certo no perfil logo depois. Por isso o gatilho pode parar de confiar no papel enviado.
--
-- CORRECAO (defesa em profundidade; o conserto principal e desligar o cadastro publico)

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_org_id uuid;
BEGIN
  v_org_id := (new.raw_user_meta_data->>'organization_id')::uuid;

  IF v_org_id IS NULL THEN
    v_org_id := public.get_singleton_organization_id();
  END IF;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'Nenhuma organization encontrada. Rode o setup inicial antes de criar usuários.';
  END IF;

  -- O papel NUNCA vem do cadastro: todo perfil nasce 'vendedor'. Quem promove e a rota do servidor
  -- (convite aceito / instalacao), que regrava o perfil com a chave de servico.
  INSERT INTO public.profiles (id, email, name, avatar, role, organization_id)
  VALUES (
    new.id,
    new.email,
    COALESCE(new.raw_user_meta_data->>'name', new.raw_user_meta_data->>'full_name', split_part(new.email, '@', 1)),
    new.raw_user_meta_data->>'avatar_url',
    'vendedor',
    v_org_id
  );

  INSERT INTO public.user_settings (user_id)
  VALUES (new.id)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN new;
END;
$$;
