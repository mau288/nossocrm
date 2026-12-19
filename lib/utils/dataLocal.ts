/**
 * ARK (vistoria 19/12, rodada 3): datas "AAAA-MM-DD" no fuso de quem esta usando.
 *
 * O erro que isto evita: `new Date().toISOString().split('T')[0]` devolve o dia em UTC. Em Sao Paulo,
 * das 21h as 23h59 o dia em UTC ja e o seguinte: "hoje" virava amanha. E `new Date("2026-12-31")`
 * e meia-noite UTC, ou seja, 30/12 as 21h daqui: o filtro "ate 31/12" perdia o dia 31 inteiro.
 */

/** Dia local no formato dos campos <input type="date">: "2026-12-19". */
export function ymdLocal(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dia = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dia}`;
}

const SO_DATA = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Inicio do dia local de um "AAAA-MM-DD". Outros formatos caem no `new Date(texto)` normal. */
export function inicioDoDiaLocal(texto: string): Date {
  const m = SO_DATA.exec(texto);
  if (!m) return new Date(texto);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
}

/** Fim do dia local (23:59:59.999) de um "AAAA-MM-DD". */
export function fimDoDiaLocal(texto: string): Date {
  const m = SO_DATA.exec(texto);
  if (!m) return new Date(texto);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999);
}
