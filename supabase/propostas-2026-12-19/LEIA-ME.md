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
