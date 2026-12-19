/**
 * @fileoverview Progresso da meta do funil (ARK #53).
 *
 * A meta conta só GANHOS (igual ao relatório) e, quando tem início/fim, só os ganhos
 * fechados dentro da janela. Sem período, vale o comportamento antigo: tudo que o funil
 * já ganhou. Usado pelo cabeçalho do board e pelo arquivamento da meta.
 */

import type { BoardGoal, Deal } from '@/types';

const BRL = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

export interface GoalProgress {
  /** Valor no tipo da meta: R$, quantidade ou %. */
  value: number;
  display: string;
  wonCount: number;
  wonValue: number;
  lostCount: number;
}

/** Dia local (YYYY-MM-DD) de um ISO — comparar em UTC erraria perto da meia-noite. */
const diaLocal = (iso: string) => new Date(iso).toLocaleDateString('sv-SE');

export function dentroDoPeriodo(closedAt: string | undefined, goal: BoardGoal | undefined): boolean {
  if (!goal?.startDate && !goal?.endDate) return true;
  if (!closedAt) return false;
  const dia = diaLocal(closedAt);
  if (goal.startDate && dia < goal.startDate) return false;
  if (goal.endDate && dia > goal.endDate) return false;
  return true;
}

export function calcularProgressoMeta(goal: BoardGoal | undefined, deals: Deal[], boardId: string): GoalProgress {
  const type = goal?.type || 'currency';
  let wonCount = 0;
  let lostCount = 0;
  let wonValue = 0;
  for (const d of deals) {
    if (d.boardId !== boardId) continue;
    if (!d.isWon && !d.isLost) continue;
    if (!dentroDoPeriodo(d.closedAt, goal)) continue;
    if (d.isWon) {
      wonCount += 1;
      wonValue += d.value || 0;
    } else {
      lostCount += 1;
    }
  }

  if (type === 'currency') {
    return { value: wonValue, display: BRL.format(wonValue), wonCount, wonValue, lostCount };
  }
  if (type === 'percentage') {
    const closed = wonCount + lostCount;
    const percent = closed === 0 ? 0 : Math.round((wonCount / closed) * 100);
    return { value: percent, display: `${percent}%`, wonCount, wonValue, lostCount };
  }
  return { value: wonCount, display: wonCount.toString(), wonCount, wonValue, lostCount };
}

/**
 * ARK (19/12/2026): le o alvo da meta do jeito que se escreve no Brasil.
 * Antes: tirava tudo que nao fosse digito ou ponto e dava parseFloat — "50.000" virava 50,
 * "R$ 50.000,00" virava 50 e "50000,50" virava 5000050.
 *   "135" -> 135 · "50.000" -> 50000 · "R$ 50.000,00" -> 50000 · "1.500,50" -> 1500.5 · "12.5" -> 12.5
 */
export function parseAlvoBr(texto: string | null | undefined): number {
  if (!texto) return 0;
  const limpo = String(texto).replace(/[^0-9.,]/g, '');
  if (!limpo) return 0;
  let normalizado: string;
  if (limpo.includes(',')) {
    // virgula = decimal; ponto = milhar
    normalizado = limpo.replace(/\./g, '').replace(',', '.');
  } else if (/^\d{1,3}(\.\d{3})+$/.test(limpo)) {
    // so pontos, em grupos de 3: milhar ("50.000", "1.250.000")
    normalizado = limpo.replace(/\./g, '');
  } else {
    normalizado = limpo;
  }
  const n = parseFloat(normalizado);
  return Number.isFinite(n) ? n : 0;
}

export function alvoNumerico(goal: BoardGoal | undefined): number {
  return parseAlvoBr(goal?.targetValue);
}

export function percentualDaMeta(valor: number, alvo: number): number {
  if (alvo === 0) return 0;
  return Math.min(100, Math.max(0, (valor / alvo) * 100));
}

const dataBR = (iso: string) => {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
};

/** "01/11/2026 → 30/12/2026", "a partir de …", "até …" ou null sem período. */
export function formatPeriodo(goal: { startDate?: string; endDate?: string } | undefined): string | null {
  if (!goal?.startDate && !goal?.endDate) return null;
  if (goal.startDate && goal.endDate) return `${dataBR(goal.startDate)} → ${dataBR(goal.endDate)}`;
  if (goal.startDate) return `a partir de ${dataBR(goal.startDate)}`;
  return `até ${dataBR(goal.endDate!)}`;
}
