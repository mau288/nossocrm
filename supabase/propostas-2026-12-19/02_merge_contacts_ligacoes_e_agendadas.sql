-- PROPOSTA (19/12/2026) — NAO APLICADA. Vistoria do CRM, achado C3.
-- So vira migracao depois do OK do Mauricio e do ensaio em transacao com ROLLBACK.
--
-- PROBLEMA
--   merge_contacts move negocios, conversas, atividades etc. para o contato que fica, mas esquece
--   `whatsapp_calls` e `scheduled_messages`: elas continuam apontando para o contato excluido.
--   Medido em 19/12/2026: 1 mensagem agendada nessa situacao, 0 ligacoes (tabela vazia).
--
-- CORRECAO
--   A funcao abaixo e a de 20261101150000_onda2b_identidade_contato.sql, copiada por script, com
--   UM bloco a mais (marcado "ARK (19/12/2026)"). Nada mais muda.
--
-- ANTES DE APLICAR: comparar com a funcao que esta no ar
--   select pg_get_functiondef('public.merge_contacts(uuid,uuid)'::regprocedure);
--   (se o banco tiver uma versao mais nova que a do arquivo, refazer a partir dela)
--
-- Arrumar a linha ja orfa (escrita em dado de producao: so com OK):
--   update scheduled_messages s set contact_id = c.merged_into_id
--     from contacts c where c.id = s.contact_id and c.deleted_at is not null and c.merged_into_id is not null;

CREATE OR REPLACE FUNCTION public.merge_contacts(
  p_source_id UUID,
  p_target_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_org_id UUID;
  v_caller_id UUID;
  v_source RECORD;
  v_target RECORD;
  v_moved JSONB DEFAULT '{}'::jsonb;
  v_count INTEGER;
BEGIN
  v_caller_id := auth.uid();

  IF p_source_id = p_target_id THEN
    RAISE EXCEPTION 'Cannot merge contact into itself';
  END IF;

  IF p_source_id < p_target_id THEN
    SELECT * INTO v_source FROM contacts WHERE id = p_source_id AND deleted_at IS NULL FOR UPDATE;
    SELECT * INTO v_target FROM contacts WHERE id = p_target_id AND deleted_at IS NULL FOR UPDATE;
  ELSE
    SELECT * INTO v_target FROM contacts WHERE id = p_target_id AND deleted_at IS NULL FOR UPDATE;
    SELECT * INTO v_source FROM contacts WHERE id = p_source_id AND deleted_at IS NULL FOR UPDATE;
  END IF;

  IF v_source IS NULL OR v_target IS NULL THEN
    RAISE EXCEPTION 'Contact not found or already deleted';
  END IF;

  IF v_source.organization_id != v_target.organization_id THEN
    RAISE EXCEPTION 'Contacts from different organizations';
  END IF;

  v_org_id := v_target.organization_id;

  -- service_role (sem auth.uid) passa; usuário precisa ser da org
  IF v_caller_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM profiles WHERE id = v_caller_id AND organization_id = v_org_id
  ) THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  IF v_source.merged_into_id IS NOT NULL THEN
    RAISE EXCEPTION 'Source contact already merged';
  END IF;
  IF v_target.merged_into_id IS NOT NULL THEN
    RAISE EXCEPTION 'Target contact already merged';
  END IF;

  -- 1. Preencher campos nulos do target com dados do source + juntar tags
  --    ARK (Onda 2B): tags somam (rastro de funis nunca se perde), source/@/avatar
  --    completam, telefone fica no canônico, lifecycle 'contato' vence.
  UPDATE contacts SET
    email = COALESCE(email, v_source.email),
    phone = COALESCE(public.normalize_phone_e164(phone), public.normalize_phone_e164(v_source.phone), phone, v_source.phone),
    instagram_username = COALESCE(instagram_username, v_source.instagram_username),
    tiktok_username = COALESCE(tiktok_username, v_source.tiktok_username),
    source = COALESCE(NULLIF(source, ''), v_source.source),
    avatar = COALESCE(NULLIF(avatar, ''), v_source.avatar),
    company_name = COALESCE(company_name, v_source.company_name),
    client_company_id = COALESCE(client_company_id, v_source.client_company_id),
    name = CASE
      WHEN (name ~ '^\+?[0-9 ()\-]+$' OR name ~* '^contato do ')
       AND v_source.name IS NOT NULL
       AND NOT (v_source.name ~ '^\+?[0-9 ()\-]+$' OR v_source.name ~* '^contato do ')
      THEN v_source.name ELSE name END,
    tags = (
      SELECT coalesce(array_agg(x ORDER BY ord), ARRAY[]::text[])
      FROM (
        SELECT DISTINCT ON (lower(x)) x, ord
        FROM unnest(coalesce(tags, ARRAY[]::text[]) || coalesce(v_source.tags, ARRAY[]::text[])) WITH ORDINALITY AS u(x, ord)
        WHERE btrim(x) <> ''
        ORDER BY lower(x), ord
      ) d
    ),
    lifecycle = CASE WHEN lifecycle = 'contato' OR v_source.lifecycle = 'contato' THEN 'contato' ELSE lifecycle END,
    lifecycle_changed_at = CASE WHEN lifecycle = 'conversa' AND v_source.lifecycle = 'contato' THEN now() ELSE lifecycle_changed_at END,
    lifecycle_reason = CASE WHEN lifecycle = 'conversa' AND v_source.lifecycle = 'contato' THEN 'merge' ELSE lifecycle_reason END,
    total_value = COALESCE(total_value, 0) + COALESCE(v_source.total_value, 0),
    notes = CASE
      WHEN notes IS NULL THEN v_source.notes
      WHEN v_source.notes IS NOT NULL THEN LEFT(notes || E'\n---\n' || v_source.notes, 50000)
      ELSE notes
    END,
    updated_at = NOW()
  WHERE id = p_target_id;

  ALTER TABLE deals DISABLE TRIGGER check_deal_duplicate_trigger;
  UPDATE deals SET contact_id = p_target_id WHERE contact_id = p_source_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('deals', v_count);
  ALTER TABLE deals ENABLE TRIGGER check_deal_duplicate_trigger;

  UPDATE messaging_conversations SET contact_id = p_target_id WHERE contact_id = p_source_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('conversations', v_count);

  UPDATE voice_calls SET contact_id = p_target_id WHERE contact_id = p_source_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('voice_calls', v_count);

  -- ARK (19/12/2026): ligacoes de WhatsApp e mensagens agendadas tambem acompanham o contato.
  UPDATE whatsapp_calls SET contact_id = p_target_id WHERE contact_id = p_source_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('whatsapp_calls', v_count);

  UPDATE scheduled_messages SET contact_id = p_target_id WHERE contact_id = p_source_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('scheduled_messages', v_count);

  UPDATE activities SET contact_id = p_target_id WHERE contact_id = p_source_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('activities', v_count);

  UPDATE activities
  SET participant_contact_ids = (
    SELECT ARRAY(SELECT DISTINCT unnest(
      array_replace(participant_contact_ids, p_source_id, p_target_id)
    ))
  )
  WHERE p_source_id = ANY(participant_contact_ids);

  UPDATE ai_decisions SET contact_id = p_target_id WHERE contact_id = p_source_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('ai_decisions', v_count);

  UPDATE ai_audio_notes SET contact_id = p_target_id WHERE contact_id = p_source_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('ai_audio_notes', v_count);

  UPDATE leads SET converted_to_contact_id = p_target_id
    WHERE converted_to_contact_id = p_source_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('leads', v_count);

  UPDATE webhook_events_in SET created_contact_id = p_target_id
    WHERE created_contact_id = p_source_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  v_moved := v_moved || jsonb_build_object('webhook_events', v_count);

  UPDATE contacts SET
    merged_into_id = p_target_id,
    deleted_at = NOW(),
    updated_at = NOW()
  WHERE id = p_source_id;

  INSERT INTO contact_merge_log (
    organization_id, source_contact_id, target_contact_id, merged_by,
    source_snapshot, records_moved
  ) VALUES (
    v_org_id, p_source_id, p_target_id, v_caller_id,
    row_to_json(v_source)::jsonb,
    v_moved
  );

  RETURN jsonb_build_object(
    'success', true,
    'targetId', p_target_id,
    'sourceId', p_source_id,
    'recordsMoved', v_moved
  );
END;
$$;
