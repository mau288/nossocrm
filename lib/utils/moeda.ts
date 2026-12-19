/**
 * ARK (vistoria 19/12, rodada 3): um formatador de reais para o painel, os relatorios e o PDF.
 * Antes cada tela montava o texto na mao com "$" e `toLocaleString()` sem idioma: saia "$1,234.5"
 * em navegador em ingles, e a versao curta arredondava para mil inteiro ("$1k" + "$1k" = "$3k").
 */
const BRL_INTEIRO = new Intl.NumberFormat('pt-BR', {
  style: 'currency',
  currency: 'BRL',
  maximumFractionDigits: 0,
});

const UMA_CASA = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 1 });

const BRL_CENTAVOS = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

/** "R$ 12.345" para valor redondo e "R$ 1.497,50" quando ha centavos. */
export function formatBRL(valor: number | null | undefined): string {
  const n = Number(valor);
  const v = Number.isFinite(n) ? n : 0;
  return Number.isInteger(v) ? BRL_INTEIRO.format(v) : BRL_CENTAVOS.format(v);
}

/** Versao curta com uma casa: "R$ 1,5 mil", "R$ 2,3 mi". Abaixo de mil mostra o valor inteiro. */
export function formatBRLCurto(valor: number | null | undefined): string {
  const n = Number(valor);
  const v = Number.isFinite(n) ? n : 0;
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `R$ ${UMA_CASA.format(v / 1_000_000)} mi`;
  if (abs >= 1_000) return `R$ ${UMA_CASA.format(v / 1_000)} mil`;
  return formatBRL(v);
}
