-- PROPOSTA 10 (vistoria 19/12, rodada 3) -- NAO APLICADA, NAO ENSAIADA. Precisa de decisao.
--
-- Conferido no banco em 19/12/2026 (somente leitura):
--   contact_merge_log.source_contact_id e target_contact_id sao NOT NULL com ON DELETE SET NULL
--   (combinacao impossivel: o SET NULL sempre falha), e contacts.merged_into_id referencia
--   contacts(id) sem regra de exclusao. Resultado: contato que recebeu fusao nunca pode ser
--   apagado. Hoje sao 4 contatos nessa situacao (4 linhas no log, 5 contatos de origem).
--
-- O codigo (rodada 3) ja confere isso ANTES de apagar negocios e avisa o usuario. Esta proposta
-- so serve se o Mauricio quiser PERMITIR a exclusao desses contatos.
--
-- Passo 1 (seguro): o historico da fusao sobrevive a exclusao do contato.
alter table public.contact_merge_log alter column source_contact_id drop not null;
alter table public.contact_merge_log alter column target_contact_id drop not null;

-- Passo 2 (DECISAO): o que fazer com os contatos de ORIGEM (os que foram fundidos e ficaram
-- escondidos por merged_into_id) quando o destino for apagado?
--   (a) apagar junto:       ON DELETE CASCADE  -- some tudo; e o que se espera de "excluir"
--   (b) soltar o vinculo:   ON DELETE SET NULL -- CUIDADO: o contato de origem REAPARECE na lista
-- Nao aplicar sem escolher. Exemplo da opcao (a):
-- alter table public.contacts drop constraint contacts_merged_into_id_fkey;
-- alter table public.contacts add constraint contacts_merged_into_id_fkey
--   foreign key (merged_into_id) references public.contacts(id) on delete cascade;
