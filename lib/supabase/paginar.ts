/**
 * ARK (vistoria 19/12, rodada 5): leitura em paginas.
 *
 * O banco devolve no maximo 1.000 linhas por consulta. As listas "inteiras" (negocios de um funil,
 * atividades) paravam ali sem avisar: a partir do 1.001o item, o que era mais antigo simplesmente
 * nao aparecia no Kanban nem entrava nas somas. Aqui a leitura segue de 1.000 em 1.000 ate acabar,
 * com um teto (padrao 5.000) para nunca travar a tela.
 */
export async function lerEmPaginas<T>(
  pagina: (de: number, ate: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
  tamanho = 1000,
  maxPaginas = 5
): Promise<{ data: T[] | null; error: Error | null }> {
  const tudo: T[] = [];
  for (let i = 0; i < maxPaginas; i++) {
    const { data, error } = await pagina(i * tamanho, (i + 1) * tamanho - 1);
    if (error) return { data: null, error: error as Error };
    const linhas = data ?? [];
    tudo.push(...linhas);
    if (linhas.length < tamanho) break;
  }
  return { data: tudo, error: null };
}
