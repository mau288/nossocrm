import { createClient } from '@/lib/supabase/server';
import { isAllowedOrigin } from '@/lib/security/sameOrigin';
import {
  checkEvolutionInstance,
  readEvolutionWebhookAuth,
  setEvolutionWebhook,
  type EvolutionCredentials,
} from '@/lib/messaging/evolution-admin';

function json<T>(body: T, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

interface RouteParams {
  params: Promise<{ id: string }>;
}

function asCreds(value: unknown): EvolutionCredentials | null {
  const c = (value ?? {}) as Record<string, unknown>;
  if (typeof c.serverUrl !== 'string' || typeof c.apiKey !== 'string' || typeof c.instanceName !== 'string') {
    return null;
  }
  return { serverUrl: c.serverUrl, apiKey: c.apiKey, instanceName: c.instanceName };
}

/**
 * POST /api/messaging/channels/[id]/evolution-setup
 * ARK (19/12/2026): depois de criar um canal da Evolution, aponta o webhook da instancia para a
 * function do CRM com os 5 eventos e acerta o status do canal. Antes isso era feito na mao (ou
 * nao era feito, e o chip ficava mudo no CRM).
 *
 * Pode ser chamada de novo a qualquer momento para um canal existente (reconfigura o webhook).
 */
export async function POST(req: Request, { params }: RouteParams) {
  if (!isAllowedOrigin(req)) return json({ error: 'Forbidden' }, 403);

  const { id: channelId } = await params;
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return json({ error: 'Unauthorized' }, 401);

  const { data: profile } = await supabase
    .from('profiles')
    .select('id, role, organization_id')
    .eq('id', user.id)
    .single();
  if (!profile?.organization_id) return json({ error: 'Profile not found' }, 404);
  if (profile.role !== 'admin') return json({ error: 'Forbidden - Admin access required' }, 403);

  const { data: channel, error: channelError } = await supabase
    .from('messaging_channels')
    .select('id, provider, status, credentials')
    .eq('id', channelId)
    .eq('organization_id', profile.organization_id)
    .is('deleted_at', null)
    .single();
  if (channelError || !channel) return json({ error: 'Channel not found' }, 404);
  if (channel.provider !== 'evolution') {
    return json({ error: 'Só canais da Evolution API têm configuração automática de webhook.' }, 400);
  }

  const creds = asCreds(channel.credentials);
  if (!creds) return json({ ok: false, error: 'Canal sem URL, API Key ou nome da instância.' }, 200);

  const check = await checkEvolutionInstance(creds);
  if (!check.ok) return json({ ok: false, step: 'check', error: check.error }, 200);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!supabaseUrl) return json({ ok: false, step: 'webhook', error: 'NEXT_PUBLIC_SUPABASE_URL ausente no servidor.' }, 200);
  const webhookUrl = `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/messaging-webhook-evolution/${channel.id}`;

  // Cabecalho que a function confere. Ordem: segredo global no ambiente -> o mesmo cabecalho de
  // um canal irmao ja configurado (mesma organizacao) -> a propria API Key do canal (o fallback
  // da function quando nao ha segredo global).
  //
  // ARK (vistoria 19/12, rodada 5): o segredo global (ou o de um canal irmao) era enviado para a
  // URL de servidor que o proprio canal informa. Um canal apontando para um servidor de terceiros
  // receberia o segredo que protege TODOS os chips. Agora esse segredo so vai para um servidor em
  // que ja existe outro canal nosso; servidor novo recebe um segredo proprio, guardado no canal
  // (credentials.webhookSecret), que a function tambem aceita.
  const hostDe = (u: string) => {
    try {
      return new URL(u).host.toLowerCase();
    } catch {
      return '';
    }
  };
  const { data: siblings } = await supabase
    .from('messaging_channels')
    .select('id, credentials')
    .eq('organization_id', profile.organization_id)
    .eq('provider', 'evolution')
    .neq('id', channel.id)
    .is('deleted_at', null)
    .order('created_at', { ascending: true })
    .limit(20);
  const meuHost = hostDe(creds.serverUrl);
  const servidorConhecido =
    !!meuHost && (siblings ?? []).some((sib) => hostDe(asCreds(sib.credentials)?.serverUrl ?? '') === meuHost);
  const segredoDoCanal = (channel.credentials as Record<string, unknown> | null)?.webhookSecret;

  let authHeader: string | null = null;
  let authSource = '';
  if (typeof segredoDoCanal === 'string' && segredoDoCanal.length >= 24) {
    authHeader = segredoDoCanal;
    authSource = 'segredo-do-canal';
  } else if (!servidorConhecido) {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const novo = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const { error: saveErr } = await supabase
      .from('messaging_channels')
      .update({ credentials: { ...((channel.credentials as Record<string, unknown>) ?? {}), webhookSecret: novo } })
      .eq('id', channel.id);
    if (saveErr) {
      return json({ ok: false, step: 'webhook', error: 'Não consegui guardar o segredo do canal: ' + saveErr.message }, 200);
    }
    authHeader = novo;
    authSource = 'segredo-do-canal-novo';
  } else {
    authHeader = process.env.EVOLUTION_WEBHOOK_SECRET ?? null;
    authSource = 'env';
  }
  if (!authHeader) {
    for (const sib of siblings ?? []) {
      const sibCreds = asCreds(sib.credentials);
      if (!sibCreds) continue;
      if (hostDe(sibCreds.serverUrl) !== meuHost) continue; // so reaproveita de quem esta no MESMO servidor
      const found = await readEvolutionWebhookAuth(sibCreds);
      if (found) {
        authHeader = found;
        authSource = 'canal-irmao';
        break;
      }
    }
  }
  if (!authHeader) {
    authHeader = creds.apiKey;
    authSource = 'api-key-do-canal';
  }

  const webhook = await setEvolutionWebhook(creds, webhookUrl, authHeader);
  if (!webhook.ok) {
    return json({ ok: false, step: 'webhook', state: check.state, error: webhook.error, events: webhook.events ?? [] }, 200);
  }

  // Status do canal conforme o estado real da instancia.
  const newStatus = check.state === 'open' ? 'connected' : check.state === 'close' ? 'disconnected' : null;
  if (newStatus && newStatus !== channel.status) {
    await supabase.from('messaging_channels').update({ status: newStatus }).eq('id', channel.id);
  }

  return json(
    {
      ok: true,
      state: check.state,
      phone: check.phone ?? null,
      events: webhook.events ?? [],
      authSource,
    },
    200
  );
}
