-- PROPOSTA 09 (vistoria 19/12, rodada 3) -- NAO APLICADA. Escreve em dados: so com OK do Mauricio.
--
-- O que e: 803 contatos vindos do Instagram nao tem o @ no cadastro, mas o @ esta guardado na
-- conversa (messaging_conversations.metadata->>'instagram_username'). Sem o @ no contato a busca
-- de Contatos por @ nao acha a pessoa e o contato fica so com o nome.
--
-- Medido em 19/12/2026 (somente leitura): 803 contatos ganhariam o @; nenhum @ ja existe em outro
-- contato ativo; nenhum @ repetido entre os candidatos. So preenche quem esta VAZIO: nao troca
-- nenhum valor existente. Para desfazer: a lista dos ids alterados sai no RETURNING (guardar).

with cand as (
  select distinct on (ct.id)
         ct.id,
         lower(trim(leading '@' from c.metadata->>'instagram_username')) as u
  from public.contacts ct
  join public.messaging_conversations c on c.contact_id = ct.id
  where ct.deleted_at is null
    and ct.merged_into_id is null
    and coalesce(ct.instagram_username, '') = ''
    and coalesce(c.metadata->>'instagram_username', '') <> ''
  order by ct.id, c.last_message_at desc nulls last
)
update public.contacts ct
   set instagram_username = cand.u
  from cand
 where ct.id = cand.id
   and cand.u <> ''
   and not exists (
     select 1 from public.contacts o
      where o.id <> ct.id and o.deleted_at is null and o.merged_into_id is null
        and lower(o.instagram_username) = cand.u
   )
returning ct.id;
