# Propostas de migracao — vistoria de 19/12/2026

Esta pasta NAO e lida por nada. Os arquivos so viram migracao quando forem movidos para
`supabase/migrations/` com o nome no padrao de data, depois de:

1. OK explicito do Mauricio;
2. ensaio em transacao com ROLLBACK no banco real (precisa do token novo da Management API);
3. conferencia do que esta no ar (as consultas estao no cabecalho de cada arquivo).

| Arquivo | Achado | Risco se nao aplicar |
|---|---|---|
| `01_profiles_protege_papel.sql` | vendedor pode trocar o proprio papel para admin | alto (so por quem sabe usar a API do navegador) |
| `02_merge_contacts_ligacoes_e_agendadas.sql` | mesclar contato deixa agendadas e ligacoes para tras | baixo (1 linha hoje) |

## Rodada 2 (19/12/2026, tarde) - com o token novo, direto no banco

| Arquivo | O que resolve | Ensaio (tudo desfeito) |
|---|---|---|
| 08_cadastro_nao_confia_no_papel.sql (+ desligar o cadastro publico no painel do Supabase) | quem sabe o id da organizacao se cadastra pela API publica e nasce admin | passou: com a correcao nasce vendedor; o conserto principal e desligar o cadastro publico |
| 01_profiles_protege_papel.sql | vendedor troca o proprio papel para admin | passou: vendedor barrado, edicao do proprio perfil segue |
| 07_organizations_trava_exclusao.sql | QUALQUER usuario logado apaga a organizacao (42 tabelas em cascata) | passou: vendedor nao le outra org, nao altera, nao cria, nao apaga |
| 03_indice_lista_conversas.sql | lista de conversas: 463 ms -> 9,5 ms | passou (EXPLAIN ANALYZE como admin e como vendedor) |
| 04_indice_erros_webhook.sql | alerta do gestor varre 146 mil linhas a cada 10 min (4,8 s) | nao ensaiado (criar indice na tabela grande trava a escrita por segundos; aplicar com CONCURRENTLY) |
| 06_funcoes_abertas_sem_login.sql | 4 funcoes que escrevem no banco e aceitam chamada sem login | nao ensaiado |
| 05_retencao_eventos_webhook.sql | registro de eventos = 76 % do banco, nunca limpo | nao ensaiado; APAGA DADO, depende de decisao |
| 02_merge_contacts_ligacoes_e_agendadas.sql | (rodada 1) unir contatos leva ligacoes e mensagens agendadas | nao ensaiado |

Ordem sugerida: desligar cadastro publico -> 07 -> 08 -> 01 -> 03 -> 04 -> 06 -> (05 e 02 com decisao). Cada uma vira arquivo em `supabase/migrations/`
so depois do OK do Mauricio. 03 e 04 usam CREATE INDEX CONCURRENTLY: um comando por chamada, fora de transacao.

## Rodada 5 (19/12/2026, noite) - achados corrigidos sem teste clicado

| Arquivo | O que resolve | Ensaio |
|---|---|---|
| 11_agendadas_estado_enviando.sql | mensagem programada aparecia "Enviada" antes de sair; cria o estado "sending" | nao ensaiado; nao altera linha. A function ja funciona sem ela (usa a reserva antiga) |

## Aplicadas em 19/12/2026 (OK do Mauricio) - sairam desta pasta e viraram migracao

| Era | Virou | Conferencia depois de aplicar |
|---|---|---|
| (configuracao) cadastro publico | `disable_signup = true` pela Management API | cadastro de fora: HTTP 422 signup_disabled; 5 usuarios antes e depois |
| 07 | `migrations/20261219010000_vistoria_organizations_trava_exclusao.sql` | vendedor le 1 org, apagar barrado (42501), alterar 0 linhas; admin le e altera; CRM no ar |
| 08 | `migrations/20261219020000_vistoria_cadastro_nao_confia_no_papel.sql` | cadastro pedindo admin nasce vendedor; servidor promove (ensaio desfeito) |
| 01 | `migrations/20261219030000_vistoria_profiles_protege_papel.sql` | vendedor->admin barrado (42501); edita o proprio perfil; servidor troca papel |
| 03 | `migrations/20261219040000_vistoria_indice_lista_conversas.sql` | indice valido, 528 kB |
| 04 | `migrations/20261219050000_vistoria_indice_erros_webhook.sql` | indice valido, 16 kB; consulta do alerta 4,8 s -> 0,2 ms |

Continuam aqui, esperando decisao: 02, 05 (apaga dado), 06, 09, 10.

