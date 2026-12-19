/**
 * ARK (19/12/2026): conferencia e configuracao de uma instancia da Evolution API pelo SERVIDOR.
 *
 * Por que existe: o assistente de canal novo salvava o canal sem falar com a Evolution — o botao
 * "Testar conexao" so esperava 2 s e dizia "validado", e ninguem chamava /webhook/set. Resultado
 * em 19/11 (Camila) e 27/11 (Julia): canal salvo com URL/chave erradas (autopreenchimento do
 * navegador), nome de instancia que nao existia e nenhum webhook; o chip ficava mudo no CRM ate
 * alguem corrigir na mao.
 *
 * So roda em rota de servidor (a chave da instancia nao pode ser usada pelo navegador: CORS e
 * exposicao).
 */

/** Os 5 eventos que a function messaging-webhook-evolution trata. */
export const EVOLUTION_WEBHOOK_EVENTS = [
  'MESSAGES_UPSERT',
  'MESSAGES_UPDATE',
  'CONNECTION_UPDATE',
  'MESSAGES_EDITED',
  'SEND_MESSAGE',
] as const;

export interface EvolutionCredentials {
  serverUrl: string;
  apiKey: string;
  instanceName: string;
}

export interface EvolutionCheckResult {
  ok: boolean;
  /** 'open' | 'close' | 'connecting' quando a instancia existe. */
  state?: string;
  /** Numero conectado, so digitos (ex.: 5511999998888). */
  phone?: string;
  /** Mensagem em portugues para mostrar na tela quando ok = false. */
  error?: string;
}

const TIMEOUT_MS = 12000;

/**
 * Valida e normaliza a URL do servidor. Devolve null quando nao e uma URL http(s) publica.
 * (Barra rede interna porque a rota busca a URL informada pelo usuario.)
 */
export function normalizeEvolutionServerUrl(raw: string | undefined | null): string | null {
  const value = (raw ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '0.0.0.0' ||
    host.includes(':') // IPv6 literal
  ) {
    return null;
  }
  if (url.username || url.password) return null;
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

async function evoRequest(
  base: string,
  apiKey: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown
): Promise<{ status: number; data: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { apikey: apiKey, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      cache: 'no-store',
      redirect: 'error',
    });
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

/** Confere se servidor, chave e nome da instancia batem com uma instancia real. */
export async function checkEvolutionInstance(creds: EvolutionCredentials): Promise<EvolutionCheckResult> {
  const base = normalizeEvolutionServerUrl(creds.serverUrl);
  if (!base) {
    return { ok: false, error: 'A URL do servidor precisa começar com https:// (ex.: https://evolution.suaempresa.com).' };
  }
  const apiKey = (creds.apiKey ?? '').trim();
  const instanceName = (creds.instanceName ?? '').trim();
  if (!apiKey) return { ok: false, error: 'Informe a API Key da instância.' };
  if (!instanceName) return { ok: false, error: 'Informe o nome da instância.' };

  const inst = encodeURIComponent(instanceName);
  try {
    const { status, data } = await evoRequest(base, apiKey, 'GET', `/instance/connectionState/${inst}`);
    if (status === 401 || status === 403) {
      return { ok: false, error: 'A Evolution recusou a API Key. Confira se a chave é a desta instância.' };
    }
    if (status === 404) {
      return {
        ok: false,
        error: `Não existe instância chamada "${instanceName}" nesse servidor. O nome precisa ser idêntico ao da Evolution, com espaços e traços.`,
      };
    }
    if (status < 200 || status >= 300) {
      return { ok: false, error: `A Evolution respondeu com erro ${status}. Confira a URL do servidor.` };
    }
    const state =
      (data as { instance?: { state?: string } } | null)?.instance?.state ??
      (data as { state?: string } | null)?.state;
    if (!state) {
      return { ok: false, error: 'O servidor respondeu, mas não parece ser uma Evolution API. Confira a URL.' };
    }

    // Numero conectado (melhor esforco).
    let phone: string | undefined;
    try {
      const r = await evoRequest(base, apiKey, 'GET', `/instance/fetchInstances?instanceName=${inst}`);
      const list = Array.isArray(r.data) ? (r.data as Array<{ ownerJid?: string; instance?: { owner?: string } }>) : [];
      const owner = list[0]?.ownerJid ?? list[0]?.instance?.owner;
      const digits = owner ? owner.split('@')[0].replace(/\D/g, '') : '';
      if (digits) phone = digits;
    } catch {
      // sem numero: segue
    }
    return { ok: true, state, phone };
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      error: aborted
        ? 'O servidor da Evolution não respondeu a tempo. Confira a URL.'
        : 'Não foi possível falar com o servidor da Evolution. Confira a URL.',
    };
  }
}

export interface EvolutionWebhookResult {
  ok: boolean;
  events?: string[];
  error?: string;
}

/**
 * Aponta o webhook da instancia para a function do CRM, com os 5 eventos.
 * `authHeader` e o cabecalho que a function confere (x-api-key).
 */
export async function setEvolutionWebhook(
  creds: EvolutionCredentials,
  webhookUrl: string,
  authHeader: string
): Promise<EvolutionWebhookResult> {
  const base = normalizeEvolutionServerUrl(creds.serverUrl);
  if (!base) return { ok: false, error: 'URL do servidor inválida.' };
  const inst = encodeURIComponent(creds.instanceName.trim());
  try {
    const { status } = await evoRequest(base, creds.apiKey.trim(), 'POST', `/webhook/set/${inst}`, {
      webhook: {
        enabled: true,
        url: webhookUrl,
        headers: { 'x-api-key': authHeader, 'Content-Type': 'application/json' },
        byEvents: false,
        base64: false,
        events: [...EVOLUTION_WEBHOOK_EVENTS],
      },
    });
    if (status < 200 || status >= 300) {
      return { ok: false, error: `A Evolution recusou a configuração do webhook (erro ${status}).` };
    }
    // Confere o que ficou gravado.
    const found = await evoRequest(base, creds.apiKey.trim(), 'GET', `/webhook/find/${inst}`);
    const w = found.data as { enabled?: boolean; url?: string; events?: string[] } | null;
    const events = Array.isArray(w?.events) ? w!.events! : [];
    const complete = EVOLUTION_WEBHOOK_EVENTS.every((e) => events.includes(e));
    if (!w?.enabled || w.url !== webhookUrl || !complete) {
      return { ok: false, events, error: 'O webhook foi enviado, mas a conferência não bateu. Verifique na Evolution.' };
    }
    return { ok: true, events };
  } catch {
    return { ok: false, error: 'Não foi possível configurar o webhook na Evolution.' };
  }
}

/** Le o cabecalho x-api-key do webhook ja configurado em outra instancia (canal irmao). */
export async function readEvolutionWebhookAuth(creds: EvolutionCredentials): Promise<string | null> {
  const base = normalizeEvolutionServerUrl(creds.serverUrl);
  if (!base) return null;
  try {
    const { status, data } = await evoRequest(
      base,
      creds.apiKey.trim(),
      'GET',
      `/webhook/find/${encodeURIComponent(creds.instanceName.trim())}`
    );
    if (status < 200 || status >= 300) return null;
    const headers = (data as { headers?: Record<string, string> } | null)?.headers ?? {};
    const key = Object.keys(headers).find((k) => k.toLowerCase() === 'x-api-key');
    return key ? headers[key] : null;
  } catch {
    return null;
  }
}
