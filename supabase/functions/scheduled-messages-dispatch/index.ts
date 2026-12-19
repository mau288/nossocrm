// =============================================================================
// Scheduled Messages Dispatch — Edge Function
// =============================================================================
// Chamada a cada minuto pelo pg_cron (via pg_net). Envia as mensagens
// programadas vencidas (status pending, scheduled_at <= now) pelo provider do
// canal (Evolution ou Zernio) e marca sent/failed.
//
// ARK (vistoria 19/12, rodada 5):
// - A programada era marcada "sent" ANTES de sair (era a reserva contra execucao dupla). Se a
//   funcao caisse no meio, ficava "Enviada" sem ter sido. Agora a reserva usa o estado "sending"
//   e so vira "sent" depois que o canal confirma. Enquanto o banco nao aceitar "sending"
//   (proposta 11 em supabase/propostas-2026-12-19), a funcao cai sozinha no comportamento antigo.
// - No WhatsApp (Evolution) a mensagem passa a ser gravada na conversa por esta funcao, em nome
//   de quem programou. Antes quem gravava era o espelho, que a marcava como "agente de IA" e
//   atribuia a conversa ao agente. O espelho reconhece a linha (mesmo texto, sem id externo, ate
//   3 min) e so preenche o id: nao nasce bolha dupla.
// - No Instagram/TikTok (Zernio) continua como era: o espelho do canal grava a mensagem.
//
// Auth: header x-dispatch-secret deve bater com SCHEDULED_DISPATCH_SECRET.
// =============================================================================

import { createClient } from "jsr:@supabase/supabase-js@2";

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type ScheduledRow = {
  id: string;
  conversation_id: string;
  channel_id: string;
  content: string;
  created_by: string | null;
};

type ChannelRow = {
  id: string;
  provider: string;
  credentials: Record<string, string> | null;
};

type ConversationRow = {
  id: string;
  external_contact_id: string;
};

async function sendViaEvolution(
  credentials: Record<string, string>,
  phone: string,
  text: string
): Promise<{ ok: boolean; error?: string; externalId?: string }> {
  const serverUrl = (credentials.serverUrl ?? "").replace(/\/+$/, "");
  const instance = credentials.instanceName ?? "";
  const apiKey = credentials.apiKey ?? "";
  if (!serverUrl || !instance || !apiKey) {
    return { ok: false, error: "Canal Evolution sem credenciais completas" };
  }

  const number = phone.replace(/[^0-9]/g, "");
  try {
    const resp = await fetch(`${serverUrl}/message/sendText/${encodeURIComponent(instance)}`, {
      method: "POST",
      headers: { apikey: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ number, text }),
    });
    if (!resp.ok) {
      return { ok: false, error: `Evolution respondeu ${resp.status}` };
    }
    let externalId: string | undefined;
    try {
      const body = (await resp.json()) as { key?: { id?: string } };
      externalId = typeof body?.key?.id === "string" ? body.key.id : undefined;
    } catch {
      // resposta sem JSON: a mensagem saiu, so nao sabemos o id (o espelho preenche depois)
    }
    return { ok: true, externalId };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Falha de rede na Evolution" };
  }
}

async function sendViaZernio(
  credentials: Record<string, string>,
  conversationExternalId: string,
  text: string
): Promise<{ ok: boolean; error?: string }> {
  const apiKey = credentials.apiKey ?? "";
  const accountId = credentials.accountId ?? "";
  if (!apiKey || !accountId) {
    return { ok: false, error: "Canal Zernio sem credenciais completas" };
  }
  try {
    const resp = await fetch(
      `https://zernio.com/api/v1/inbox/conversations/${encodeURIComponent(conversationExternalId)}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ accountId, message: text }),
      }
    );
    if (!resp.ok) {
      return { ok: false, error: `Zernio respondeu ${resp.status}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Falha de rede na Zernio" };
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return json(405, { error: "Método não permitido" });
  }

  const secret = Deno.env.get("SCHEDULED_DISPATCH_SECRET");
  if (!secret || req.headers.get("x-dispatch-secret") !== secret) {
    return json(401, { error: "Não autorizado" });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) {
    return json(500, { error: "Supabase não configurado no runtime" });
  }
  const supabase = createClient(supabaseUrl, serviceKey);

  // Lote pequeno por execução (roda a cada minuto; evita estourar o tempo)
  const { data: due, error: dueErr } = await supabase
    .from("scheduled_messages")
    .select("id, conversation_id, channel_id, content, created_by")
    .eq("status", "pending")
    .lte("scheduled_at", new Date().toISOString())
    .order("scheduled_at", { ascending: true })
    .limit(10);

  if (dueErr) {
    console.error("[Dispatch] erro lendo pendentes:", dueErr);
    return json(500, { error: dueErr.message });
  }

  const results: Record<string, string> = {};

  // Programada que ficou "enviando" por mais de 5 min = a funcao caiu no meio. Nao reenvia
  // (poderia sair em dobro): vira falha com aviso para conferir na conversa.
  await supabase
    .from("scheduled_messages")
    .update({
      status: "failed",
      error: "Envio interrompido antes da confirmação. Confira na conversa se a mensagem saiu.",
      updated_at: new Date().toISOString(),
    })
    .eq("status", "sending")
    .lt("updated_at", new Date(Date.now() - 5 * 60_000).toISOString());

  for (const row of (due ?? []) as ScheduledRow[]) {
    // Reserva: só processa se ainda estiver pending (evita corrida entre execuções sobrepostas
    // do cron). Reserva como "sending"; se o banco ainda não aceita esse estado, usa a reserva
    // antiga ("sent" antes de sair).
    let usaEnviando = true;
    let { data: claimed, error: claimErr } = await supabase
      .from("scheduled_messages")
      .update({ status: "sending", updated_at: new Date().toISOString() })
      .eq("id", row.id)
      .eq("status", "pending")
      .select("id")
      .maybeSingle();
    if (claimErr) {
      usaEnviando = false;
      ({ data: claimed } = await supabase
        .from("scheduled_messages")
        .update({ status: "sent", sent_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", row.id)
        .eq("status", "pending")
        .select("id")
        .maybeSingle());
    }

    if (!claimed) continue; // outra execução pegou

    let messageId: string | null = null; // linha da mensagem na conversa (só Evolution)

    const fail = async (error: string) => {
      await supabase
        .from("scheduled_messages")
        .update({ status: "failed", error, sent_at: null, updated_at: new Date().toISOString() })
        .eq("id", row.id);
      if (messageId) {
        await supabase
          .from("messaging_messages")
          .update({
            status: "failed",
            error_code: "SCHEDULED_SEND_FAILED",
            error_message: error.slice(0, 300),
            failed_at: new Date().toISOString(),
          })
          .eq("id", messageId);
      }
      results[row.id] = `failed: ${error}`;
    };

    const { data: channel } = await supabase
      .from("messaging_channels")
      .select("id, provider, credentials")
      .eq("id", row.channel_id)
      .maybeSingle();

    const { data: conversation } = await supabase
      .from("messaging_conversations")
      .select("id, external_contact_id")
      .eq("id", row.conversation_id)
      .maybeSingle();

    if (!channel || !conversation) {
      await fail("Canal ou conversa não encontrados");
      continue;
    }

    const ch = channel as ChannelRow;
    const conv = conversation as ConversationRow;
    const credentials = (ch.credentials ?? {}) as Record<string, string>;

    let sent: { ok: boolean; error?: string; externalId?: string };
    if (ch.provider === "evolution") {
      // Grava a bolha na conversa ANTES de enviar, em nome de quem programou.
      const { data: msgRow, error: msgErr } = await supabase
        .from("messaging_messages")
        .insert({
          conversation_id: conv.id,
          direction: "outbound",
          content_type: "text",
          content: { type: "text", text: row.content },
          status: "queued",
          sender_type: row.created_by ? "user" : "system",
          sender_user_id: row.created_by,
          metadata: { source: "scheduled", scheduled_message_id: row.id },
        })
        .select("id")
        .maybeSingle();
      if (msgErr) {
        // Sem a linha, o espelho do canal grava a mensagem como antes. O envio segue.
        console.warn("[Dispatch] nao gravei a mensagem na conversa:", msgErr.message);
      } else {
        messageId = (msgRow?.id as string | undefined) ?? null;
      }
      sent = await sendViaEvolution(credentials, conv.external_contact_id, row.content);
    } else if (ch.provider === "zernio") {
      sent = await sendViaZernio(credentials, conv.external_contact_id, row.content);
    } else {
      sent = { ok: false, error: `Provider não suportado: ${ch.provider}` };
    }

    if (!sent.ok) {
      await fail(sent.error ?? "Falha desconhecida no envio");
      continue;
    }

    const agora = new Date().toISOString();
    if (usaEnviando) {
      await supabase
        .from("scheduled_messages")
        .update({ status: "sent", sent_at: agora, updated_at: agora })
        .eq("id", row.id);
    }
    if (messageId) {
      await supabase
        .from("messaging_messages")
        .update({ status: "sent", sent_at: agora })
        .eq("id", messageId)
        .eq("status", "queued");
      if (sent.externalId) {
        // O espelho pode ter preenchido o id primeiro: só grava se ainda estiver vazio. Se outra
        // linha já tiver esse id (índice único), o erro é ignorado.
        await supabase
          .from("messaging_messages")
          .update({ external_id: sent.externalId })
          .eq("id", messageId)
          .is("external_id", null);
      }
    }

    results[row.id] = "sent";
  }

  return json(200, { ok: true, processed: Object.keys(results).length, results });
});
