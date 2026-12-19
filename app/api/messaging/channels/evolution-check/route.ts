import { createClient } from '@/lib/supabase/server';
import { isAllowedOrigin } from '@/lib/security/sameOrigin';
import { checkEvolutionInstance } from '@/lib/messaging/evolution-admin';

function json<T>(body: T, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/**
 * POST /api/messaging/channels/evolution-check
 * ARK (19/12/2026): teste de verdade das credenciais de uma instancia da Evolution, ANTES de
 * salvar o canal. Corpo: { serverUrl, apiKey, instanceName }. Nao grava nada.
 */
export async function POST(req: Request) {
  if (!isAllowedOrigin(req)) return json({ error: 'Forbidden' }, 403);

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

  let body: { serverUrl?: string; apiKey?: string; instanceName?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Corpo inválido' }, 400);
  }

  const result = await checkEvolutionInstance({
    serverUrl: String(body.serverUrl ?? ''),
    apiKey: String(body.apiKey ?? ''),
    instanceName: String(body.instanceName ?? ''),
  });

  return json(result, 200);
}
