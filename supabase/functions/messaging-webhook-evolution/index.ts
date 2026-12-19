/**
 * Evolution API Webhook Handler
 *
 * Recebe eventos da Evolution API (mensagens, status, etc.) e processa:
 * - Mensagens recebidas → cria/atualiza conversa + insere mensagem
 * - Status updates → atualiza status da mensagem
 * - Connection updates → atualiza status do canal
 *
 * Rota:
 * - `POST /functions/v1/messaging-webhook-evolution/<channel_id>`
 *
 * Autenticação:
 * - Header `x-api-key` ou `apikey` verificado contra `EVOLUTION_WEBHOOK_SECRET`
 *   (global) ou, se ausente, contra o `apiKey` nos credentials do canal.
 * - Nunca aceita sem auth (default-deny).
 *
 * Deploy:
 * - Esta função deve ser deployada com `--no-verify-jwt` pois recebe
 *   chamadas externas da Evolution API sem JWT do Supabase.
 * - Exemplo: `supabase functions deploy messaging-webhook-evolution --no-verify-jwt`
 */
import { createClient } from "npm:@supabase/supabase-js@2";

/**
 * ARK (Onda 3, sobra da Onda 0 / 0.2): o supabase-js lanca PostgrestError, que NAO e
 * instanceof Error — por isso todo erro de banco virava "Unknown error" no log. Mesmo
 * extrator da function da Zernio.
 */
function errMsg(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const e = error as { code?: unknown; message?: unknown; details?: unknown; hint?: unknown };
    const parts = [e.code, e.message, e.details, e.hint].filter((x) => typeof x === "string" && x) as string[];
    if (parts.length) return parts.join(" | ").slice(0, 500);
    try {
      return JSON.stringify(error).slice(0, 500);
    } catch {
      /* ignore */
    }
  }
  return String(error ?? "Unknown error");
}

// =============================================================================
// TYPES
// =============================================================================

interface EvolutionMessageKey {
  remoteJid: string;
  id: string;
  fromMe: boolean;
  /** Evolution >= 2.3: quando remoteJid e um @lid, o numero real vem aqui (xxx@s.whatsapp.net) */
  remoteJidAlt?: string;
  /** Variante usada por algumas versoes: numero real do remetente */
  senderPn?: string;
  addressingMode?: string;
}

interface EvolutionMessageContent {
  conversation?: string;
  extendedTextMessage?: { text?: string };
  imageMessage?: { caption?: string };
  audioMessage?: Record<string, unknown>;
  videoMessage?: { caption?: string };
  documentMessage?: { fileName?: string };
  stickerMessage?: Record<string, unknown>;
  locationMessage?: { degreesLatitude?: number; degreesLongitude?: number };
  // ARK: tipos que antes viravam etiqueta crua na conversa
  reactionMessage?: { key?: { id?: string }; text?: string };
  secretEncryptedMessage?: { secretEncType?: number | string; targetMessageKey?: { id?: string } };
  templateMessage?: Record<string, unknown>;
  groupInviteMessage?: { groupName?: string; caption?: string };
  /** Quando a instancia esta com webhookBase64 ligado, o arquivo vem embutido aqui */
  base64?: string;
}

interface EvolutionMessageData {
  key: EvolutionMessageKey;
  pushName?: string;
  senderPn?: string;
  message?: EvolutionMessageContent;
  messageType?: string;
  messageTimestamp?: number;
}

// ARK (19/12/2026): a Evolution 2.3.x manda o messages.update como OBJETO achatado
// ({ keyId, fromMe, remoteJid, status: "DELIVERY_ACK" }), nao como lista de { key, update }.
// O codigo so entendia a lista com status numerico: nenhum "entregue"/"lido" foi gravado
// (0 lidas em 28.198 enviadas ate 19/12). Os dois formatos sao aceitos.
interface EvolutionUpdateData {
  key?: EvolutionMessageKey;
  update?: { status?: number | string };
  keyId?: string;
  fromMe?: boolean;
  remoteJid?: string;
  status?: number | string;
}

interface EvolutionUpsertPayload {
  event: "messages.upsert";
  instance: string;
  data: EvolutionMessageData;
}

interface EvolutionUpdatePayload {
  event: "messages.update";
  instance: string;
  data: EvolutionUpdateData[] | EvolutionUpdateData;
}

interface EvolutionConnectionUpdatePayload {
  event: "connection.update";
  instance: string;
  data: { state?: string };
}

type EvolutionPayload =
  | EvolutionUpsertPayload
  | EvolutionUpdatePayload
  | EvolutionConnectionUpdatePayload
  | { event: string; instance: string; data: unknown };

// =============================================================================
// HELPERS
// =============================================================================

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-api-key, apikey",
  "Access-Control-Max-Age": "86400",
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

function getApiKeyFromRequest(req: Request): string {
  const xApiKey = req.headers.get("x-api-key") || "";
  if (xApiKey.trim()) return xApiKey.trim();

  const apikey = req.headers.get("apikey") || "";
  if (apikey.trim()) return apikey.trim();

  return "";
}

/**
 * Timing-safe string comparison to prevent timing oracle attacks on API key checks.
 * Falls back to constant-time XOR if subtle crypto is unavailable.
 */
async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  // Length must match; pad shorter to length of longer with fixed byte
  const len = Math.max(aBytes.length, bBytes.length);
  const aPadded = new Uint8Array(len);
  const bPadded = new Uint8Array(len);
  aPadded.set(aBytes);
  bPadded.set(bBytes);
  try {
    // Import both as HMAC keys and compare — subtleCrypto provides constant-time
    const key = await crypto.subtle.importKey(
      "raw", aPadded, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", key, bPadded);
    const sigBytes = new Uint8Array(sig);
    // Verify: sign bPadded with key derived from aPadded, then check it's consistent
    // Simpler: XOR fallback is acceptable when lengths differ (already detected above)
    let result = aBytes.length === bBytes.length ? 0 : 1;
    for (let i = 0; i < len; i++) result |= (aPadded[i] ^ bPadded[i]);
    return result === 0 && sigBytes.length > 0;
  } catch {
    // Constant-time XOR fallback
    let result = aBytes.length === bBytes.length ? 0 : 1;
    for (let i = 0; i < len; i++) result |= (aPadded[i] ^ bPadded[i]);
    return result === 0;
  }
}

/**
 * Normalize remoteJid to a clean phone number.
 * Handles @s.whatsapp.net and @lid suffixes.
 *
 * ARK: o WhatsApp passou a identificar parte dos contatos por LID (ex.: 185851908755616@lid)
 * em vez do telefone. Na Evolution 2.3.x o numero real vem em key.remoteJidAlt (ou key.senderPn).
 * O codigo original lia data.senderPn (nivel errado do payload), entao o LID virava "telefone"
 * e cada contato ganhava uma segunda conversa com id inutil. Sem alternativa conhecida, mantem o
 * LID (nao perde mensagem) e avisa no log.
 */
/**
 * Celular brasileiro nos dois formatos: +55 DD 9XXXXXXXX e +55 DD XXXXXXXX (sem o nono digito).
 * Para qualquer outro numero (fixo, estrangeiro, LID) devolve so o proprio numero.
 */
function brMobileVariants(phone: string): string[] {
  const d = phone.replace(/\D/g, "");
  if (d.length === 13 && d.startsWith("55") && d[4] === "9") {
    return [phone, `+${d.slice(0, 4)}${d.slice(5)}`];
  }
  if (d.length === 12 && d.startsWith("55") && /[6-9]/.test(d[4])) {
    return [phone, `+${d.slice(0, 4)}9${d.slice(4)}`];
  }
  return [phone];
}

function normalizeRemoteJid(remoteJid: string, altJid?: string): string | null {
  if (!remoteJid) return null;
  if (remoteJid.includes("@lid")) {
    const alt = altJid ? altJid.split("@")[0].replace(/\D/g, "") : "";
    if (alt) return `+${alt}`;
    console.warn(`[Evolution] @lid sem remoteJidAlt/senderPn — usando o LID como id: ${remoteJid}`);
  }
  const phone = remoteJid.split("@")[0];
  const digits = phone.replace(/\D/g, "");
  return digits ? `+${digits}` : null;
}

// =============================================================================
// MEDIA (ARK)
// =============================================================================
// O webhook chega sem o arquivo (base64:false). Para audio/imagem/video/documento/
// sticker buscamos o binario na propria Evolution (getBase64FromMediaMessage) e
// guardamos no bucket publico `messaging-media`, no formato que a UI ja espera
// (mediaUrl, mimeType, fileName, fileSize, duration). Falha aqui nao derruba a
// mensagem: ela fica gravada e a midia simplesmente nao aparece (com warn no log).

const MEDIA_CONTENT_TYPES = new Set(["audio", "image", "video", "document", "sticker"]);

/** Acima disso o arquivo nao e copiado para o storage (plano gratuito = 1 GB no total). */
const MAX_MEDIA_BYTES = 30 * 1024 * 1024;

/** Tipos que nao sao mensagem visivel: nao geram bolha na conversa. */
const SILENT_MESSAGE_TYPES = new Set([
  "albumMessage", "senderKeyDistributionMessage", "protocolMessage", "messageContextInfo",
]);

/**
 * Copia do payload para o log de auditoria SEM o arquivo embutido.
 * O log guardava o pacote bruto: com webhookBase64 ligado cada midia (inclusive de grupo, que
 * nem e processada) gravava ate 13 MB. Em setembro/2026 isso levou o banco a 755 MB no plano
 * de 500 MB. Nada le esse payload; o que importa no log e o id do evento (deduplicacao).
 */
function slimForLog(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length > 8000 ? `[${value.length} caracteres omitidos]` : value;
  }
  if (value === null || typeof value !== "object" || depth > 10) return value;
  if (Array.isArray(value)) return value.map((v) => slimForLog(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "base64" || k === "jpegThumbnail" || k === "pngThumbnail") {
      out[k] = "[omitido]";
      continue;
    }
    out[k] = slimForLog(v, depth + 1);
  }
  return out;
}

function readFileLength(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  if (v && typeof v === "object" && typeof (v as { low?: unknown }).low === "number") {
    return (v as { low: number }).low;
  }
  return undefined;
}

const EXT_BY_MIME: Record<string, string> = {
  "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/amr": "amr",
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
  "video/mp4": "mp4", "video/3gpp": "3gp", "application/pdf": "pdf", "text/plain": "txt", "text/csv": "csv",
};

async function fetchAndStoreEvolutionMedia(
  supabase: ReturnType<typeof createClient>,
  credentials: Record<string, string> | null | undefined,
  organizationId: string,
  data: EvolutionMessageData,
): Promise<Record<string, unknown> | null> {
  // Metadados do proprio pacote (tamanho, tipo, nome) — disponiveis antes de baixar qualquer coisa
  const typed = (data.message as Record<string, unknown> | undefined)?.[data.messageType ?? ""] as
    | Record<string, unknown>
    | undefined;
  const declaredSize = readFileLength(typed?.fileLength);
  if (declaredSize !== undefined && declaredSize > MAX_MEDIA_BYTES) {
    console.warn(`[Evolution] Midia de ${declaredSize} bytes acima do teto — nao copiada (${data.key.id})`);
    return { tooLarge: true, fileSize: declaredSize, mimeType: String(typed?.mimetype ?? "").split(";")[0].trim() };
  }

  let media: { base64?: string; mimetype?: string; fileName?: string; size?: { fileLength?: { low?: number } } } = {};
  if (data.message?.base64) {
    // Instancia com webhookBase64 ligado: o arquivo ja veio, nao precisa de outra chamada
    media = {
      base64: data.message.base64,
      mimetype: typeof typed?.mimetype === "string" ? typed.mimetype : undefined,
      fileName: typeof typed?.fileName === "string" ? typed.fileName : undefined,
    };
  } else {
    const serverUrl = (credentials?.serverUrl ?? "").replace(/\/+$/, "");
    const instance = credentials?.instanceName ?? "";
    const apiKey = credentials?.apiKey ?? "";
    if (!serverUrl || !instance || !apiKey) {
      console.warn("[Evolution] Canal sem credenciais completas — midia nao baixada");
      return null;
    }
    const resp = await fetch(`${serverUrl}/chat/getBase64FromMediaMessage/${encodeURIComponent(instance)}`, {
      method: "POST",
      headers: { apikey: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ message: { key: { id: data.key.id } }, convertToMp4: false }),
    });
    if (!resp.ok) {
      console.warn(`[Evolution] getBase64FromMediaMessage ${resp.status} para ${data.key.id}`);
      return null;
    }
    media = await resp.json();
  }
  if (!media.base64) return null;
  if (media.base64.length * 0.75 > MAX_MEDIA_BYTES) {
    return { tooLarge: true, fileSize: Math.round(media.base64.length * 0.75) };
  }

  const mimeType = (media.mimetype || "application/octet-stream").split(";")[0].trim();
  const binary = atob(media.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  const fromName = media.fileName && media.fileName.includes(".") ? media.fileName.split(".").pop() : undefined;
  const ext = (fromName || EXT_BY_MIME[mimeType] || "bin").toLowerCase().replace(/[^a-z0-9]/g, "");
  // ARK (19/12/2026): o nome do arquivo passa a ser a assinatura do CONTEUDO (sha256), nao o id
  // da mensagem. Antes cada envio gravava uma copia nova: a mesma imagem mandada a 339 leads
  // ocupava 210 MB e 45 % do balde (411 MB de 923 MB) era arquivo repetido. Agora o mesmo
  // arquivo e guardado uma vez so; quando ja existe, a mensagem apenas aponta para ele.
  // Nada apaga arquivo deste balde, entao compartilhar o mesmo arquivo entre mensagens e seguro.
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const sha = Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("");
  const path = `${organizationId}/evolution/sha256-${sha}.${ext}`;

  const { error: upErr } = await supabase.storage
    .from("messaging-media")
    .upload(path, bytes, { contentType: mimeType, upsert: false });
  if (upErr) {
    // "ja existe" (HTTP 400 com statusCode "409", code KeyAlreadyExists) = o arquivo ja esta guardado
    const e = upErr as { message?: string; statusCode?: string | number; status?: number };
    const jaExiste = String(e.statusCode ?? "") === "409" || e.status === 409 ||
      /already exists|duplicate/i.test(e.message ?? "");
    if (!jaExiste) {
      console.warn(`[Evolution] Upload da midia falhou (${mimeType}): ${upErr.message}`);
      return null;
    }
  }
  const { data: pub } = supabase.storage.from("messaging-media").getPublicUrl(path);

  const audio = data.message?.audioMessage as Record<string, unknown> | undefined;
  const seconds = typeof audio?.seconds === "number" ? audio.seconds : undefined;
  return {
    mediaUrl: pub.publicUrl,
    mimeType,
    fileName: media.fileName || `${data.key.id}.${ext}`,
    fileSize: media.size?.fileLength?.low ?? declaredSize ?? bytes.length,
    ...(seconds !== undefined ? { duration: seconds } : {}),
  };
}

/**
 * Extract text preview from Evolution API message by messageType.
 * Used only for last_message_preview (string field).
 */
function extractMessageText(data: EvolutionMessageData): string {
  const { messageType, message } = data;
  if (!message) return "[mensagem]";

  switch (messageType) {
    case "conversation":
      return message.conversation || "[mensagem]";
    case "extendedTextMessage":
      return message.extendedTextMessage?.text || "[mensagem]";
    case "imageMessage":
      return (message.imageMessage as Record<string, unknown>)?.caption as string || "[imagem]";
    case "audioMessage":
      return "[áudio]";
    case "videoMessage":
      return (message.videoMessage as Record<string, unknown>)?.caption as string || "[vídeo]";
    case "documentMessage":
      return (message.documentMessage as Record<string, unknown>)?.fileName as string || "[documento]";
    case "stickerMessage":
      return "[sticker]";
    case "templateMessage":
      return extractTemplateText(message.templateMessage) || "[modelo]";
    case "groupInviteMessage":
      return `Convite para o grupo ${message.groupInviteMessage?.groupName ?? ""}`.trim();
    case "locationMessage": {
      const lat = message.locationMessage?.degreesLatitude ?? 0;
      const lng = message.locationMessage?.degreesLongitude ?? 0;
      return `[localização: ${lat}, ${lng}]`;
    }
    default:
      return "[mensagem]";
  }
}

/** Texto de uma mensagem-modelo (botoes do bot): o corpo fica dentro do template hidratado. */
function extractTemplateText(tpl: Record<string, unknown> | undefined): string {
  if (!tpl) return "";
  const hyd = (tpl.hydratedTemplate ?? tpl.hydratedFourRowTemplate ?? tpl.fourRowTemplate) as
    | Record<string, unknown>
    | undefined;
  const parts = [hyd?.hydratedTitleText, hyd?.hydratedContentText, hyd?.hydratedFooterText]
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  return parts.join("\n");
}

/**
 * Extract structured content from Evolution API message by messageType.
 * Returns { contentType, content } to preserve the real media type.
 */
function extractMessageContent(data: EvolutionMessageData): { contentType: string; content: Record<string, unknown> } {
  const { messageType, message } = data;
  if (!message) return { contentType: "text", content: { type: "text", text: "[mensagem]" } };

  switch (messageType) {
    case "conversation":
      return { contentType: "text", content: { type: "text", text: message.conversation || "[mensagem]" } };
    case "extendedTextMessage":
      return { contentType: "text", content: { type: "text", text: message.extendedTextMessage?.text || "[mensagem]" } };
    case "imageMessage":
      return {
        contentType: "image",
        content: { type: "image", mediaUrl: "", caption: (message.imageMessage as Record<string, unknown>)?.caption as string },
      };
    case "audioMessage":
      return { contentType: "audio", content: { type: "audio", mediaUrl: "" } };
    case "videoMessage":
      return {
        contentType: "video",
        content: { type: "video", mediaUrl: "", caption: (message.videoMessage as Record<string, unknown>)?.caption as string },
      };
    case "documentMessage": {
      const doc = message.documentMessage as Record<string, unknown>;
      return { contentType: "document", content: { type: "document", mediaUrl: "", fileName: doc?.fileName as string } };
    }
    case "stickerMessage":
      return { contentType: "sticker", content: { type: "sticker", mediaUrl: "" } };
    case "reactionMessage":
      // O trigger do banco soma o emoji em metadata.reactions da mensagem-alvo; a tela
      // mostra como pilula e esconde a linha da reacao.
      return {
        contentType: "reaction",
        content: {
          type: "reaction",
          emoji: message.reactionMessage?.text ?? "",
          messageId: message.reactionMessage?.key?.id ?? "",
        },
      };
    case "templateMessage":
      return { contentType: "text", content: { type: "text", text: extractTemplateText(message.templateMessage) || "[modelo]" } };
    case "groupInviteMessage":
      return {
        contentType: "text",
        content: { type: "text", text: `Convite para o grupo ${message.groupInviteMessage?.groupName ?? ""}`.trim() },
      };
    case "locationMessage": {
      const loc = message.locationMessage as Record<string, unknown>;
      return {
        contentType: "location",
        content: { type: "location", latitude: loc?.degreesLatitude ?? 0, longitude: loc?.degreesLongitude ?? 0 },
      };
    }
    default:
      return { contentType: "text", content: { type: "text", text: `[${messageType || "mensagem"}]` } };
  }
}

/**
 * Map Evolution API numeric status to internal string status.
 * 3 → sent, 4 → delivered, 5 → read
 */
function mapNumericStatus(status: number): string | null {
  const map: Record<number, string> = {
    3: "sent",
    4: "delivered",
    5: "read",
  };
  return map[status] ?? null;
}

/**
 * Status do messages.update nos dois formatos: numero (3/4/5) ou texto da Evolution 2.3.x.
 * "ERROR" fica de fora de proposito: medido em 19/12/2026, 94 de 107 mensagens com ERROR eram
 * de grupo e parte das outras foi entregue antes ou depois — e ruido, nao falha de envio.
 */
function mapUpdateStatus(status: number | string | undefined): string | null {
  if (typeof status === "number") return mapNumericStatus(status);
  if (typeof status !== "string") return null;
  const map: Record<string, string> = {
    SERVER_ACK: "sent",
    DELIVERY_ACK: "delivered",
    READ: "read",
    PLAYED: "read",
  };
  return map[status.toUpperCase()] ?? null;
}

/** Normaliza o corpo do messages.update (lista antiga ou objeto achatado) para uma lista unica. */
function normalizeUpdates(
  data: unknown
): Array<{ externalId: string; fromMe: boolean; remoteJid: string; status: number | string | undefined }> {
  const list = Array.isArray(data) ? data : data && typeof data === "object" ? [data] : [];
  const out: Array<{ externalId: string; fromMe: boolean; remoteJid: string; status: number | string | undefined }> = [];
  for (const raw of list as EvolutionUpdateData[]) {
    const externalId = raw?.keyId ?? raw?.key?.id;
    if (!externalId) continue;
    out.push({
      externalId,
      fromMe: (raw.fromMe ?? raw.key?.fromMe) === true,
      remoteJid: raw.remoteJid ?? raw.key?.remoteJid ?? "",
      status: raw.status ?? raw.update?.status,
    });
  }
  return out;
}

/**
 * Evento de grupo ou de status@broadcast: o CRM nao trata grupo, entao nem grava no livro
 * (medido em 19/12/2026: 824 dos ultimos 5.000 eventos, 16,5 %, eram de grupo ou broadcast).
 */
function isGroupOrBroadcastEvent(payload: EvolutionPayload, eventNorm: string): boolean {
  const isIgnoredJid = (jid: unknown) =>
    typeof jid === "string" && (jid.includes("@g.us") || jid === "status@broadcast");
  if (eventNorm === "messages.upsert" || eventNorm === "send.message") {
    return isIgnoredJid((payload as EvolutionUpsertPayload).data?.key?.remoteJid);
  }
  if (eventNorm === "messages.update") {
    const updates = normalizeUpdates((payload as EvolutionUpdatePayload).data);
    return updates.length > 0 && updates.every((u) => isIgnoredJid(u.remoteJid));
  }
  return false;
}

/**
 * Generate stable event ID for audit logging and deduplication.
 * Produces unique, deterministic IDs per event type:
 * - messages.upsert: evo_msg_{messageId}
 * - messages.update: evo_status_{messageId}_{numericStatus}
 * - connection.update: evo_conn_{channelId}_{state}
 * - other: evo_{event}_{timestamp}
 */
function generateStableEventId(
  payload: EvolutionPayload,
  channelId: string,
  eventNorm: string
): string {
  // send.message = mensagem que saiu pela API da Evolution (agente do n8n, agendada, o proprio CRM).
  // Mesmo id de evento do upsert: se a Evolution mandar os dois, o segundo e descartado.
  if (eventNorm === "messages.upsert" || eventNorm === "send.message") {
    const data = (payload as EvolutionUpsertPayload).data;
    return `evo_msg_${data.key.id}`;
  }

  if (eventNorm === "messages.update") {
    // ARK (19/12/2026): com o formato achatado o id caia sempre em "unknown_<agora>" e a
    // deduplicacao nunca valia para status. Agora e mensagem + status nos dois formatos.
    const updates = normalizeUpdates((payload as EvolutionUpdatePayload).data);
    if (updates.length > 0) {
      const first = updates[0];
      return `evo_status_${first.externalId}_${first.status ?? "unknown"}`;
    }
    return `evo_status_unknown_${Date.now()}`;
  }

  if (eventNorm === "connection.update") {
    const state = (payload as EvolutionConnectionUpdatePayload).data?.state ?? "unknown";
    // ARK (02/11/2026): o id era so canal+estado, e o indice UNIQUE (channel_id, external_event_id)
    // fazia TODO 'open'/'close' depois do primeiro virar "duplicado" — o CRM nunca via o chip
    // reconectar (Raul preso em "connected" desde 17/09; Julio Oficial reconectou e nada chegou).
    const when = (payload as { date_time?: string }).date_time ?? new Date().toISOString();
    return `evo_conn_${channelId}_${state}_${when}`;
  }

  // Fallback for unhandled events
  return `evo_${eventNorm.replace(/\./g, "_")}_${Date.now()}`;
}

/**
 * Determine event type string for audit logging.
 */
function determineEventType(eventNorm: string): string {
  return eventNorm || "unknown";
}

/**
 * Trigger AI Agent processing for inbound message.
 * Fire-and-forget: errors are logged but don't fail the webhook.
 */
async function triggerAIProcessing(params: {
  conversationId: string;
  organizationId: string;
  messageText: string;
  messageId?: string;
}): Promise<void> {
  const appUrl = Deno.env.get("APP_URL") || Deno.env.get("CRM_APP_URL") || "http://localhost:3000";
  const internalSecret = Deno.env.get("INTERNAL_API_SECRET");

  if (!internalSecret) {
    console.warn("[Evolution] INTERNAL_API_SECRET not set, skipping AI processing");
    return;
  }

  const endpoint = `${appUrl}/api/messaging/ai/process`;

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": internalSecret,
      },
      body: JSON.stringify({
        conversationId: params.conversationId,
        organizationId: params.organizationId,
        messageText: params.messageText,
        messageId: params.messageId,
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      console.error(`[Evolution] AI processing failed: ${response.status} ${text}`);
      return;
    }

    const result = await response.json();
    console.log("[Evolution] AI processing result:", result);
  } catch (error) {
    console.error("[Evolution] AI processing fetch error:", error);
  }
}

// =============================================================================
// MAIN HANDLER
// =============================================================================

Deno.serve(async (req) => {
  // CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return json(405, { error: "Método não permitido" });
  }

  // Extract channelId from URL path (multi-tenant auth pattern)
  // Supports both /{channelId} and /{channelId}/{eventName} (webhookByEvents mode)
  const url = new URL(req.url);
  const uuidRegex = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const channelId = url.pathname.match(uuidRegex)?.[0] ?? null;
  if (!channelId) {
    return json(400, { error: "channel_id ausente na URL" });
  }

  // Parse payload
  let payload: EvolutionPayload;
  try {
    payload = (await req.json()) as EvolutionPayload;
  } catch {
    return json(400, { error: "JSON inválido" });
  }

  // Setup Supabase client
  const supabaseUrl =
    Deno.env.get("CRM_SUPABASE_URL") ?? Deno.env.get("SUPABASE_URL");
  const serviceKey =
    Deno.env.get("CRM_SUPABASE_SECRET_KEY") ??
    Deno.env.get("CRM_SUPABASE_SERVICE_ROLE_KEY") ??
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !serviceKey) {
    return json(500, { error: "Supabase não configurado no runtime" });
  }

  const supabase = createClient(supabaseUrl, serviceKey);

  // Fetch channel by ID (not by instance name — avoids attacker-controlled lookup)
  // ARK (02/11/2026): sem filtro de status. Antes so 'connected'/'active' passavam: depois de um
  // 'close' (status -> disconnected) ou do "Conectar" da tela (status -> connecting), TODO webhook
  // do chip era descartado com "Canal nao encontrado" — inclusive o connection.update 'open' que
  // devolveria o status. O chip reconectava na Evolution e o CRM ficava cego para sempre.
  const { data: channel, error: channelErr } = await supabase
    .from("messaging_channels")
    .select("id, organization_id, business_unit_id, external_identifier, status, credentials")
    .eq("id", channelId)
    .is("deleted_at", null)
    .maybeSingle();

  if (channelErr) {
    console.error("[Evolution] Error fetching channel:", channelErr);
    return json(200, { ok: false, error: "Erro ao buscar canal" });
  }

  if (!channel) {
    return json(200, { ok: false, error: "Canal não encontrado" });
  }

  // Auth default-deny: try global EVOLUTION_WEBHOOK_SECRET first,
  // then fall back to apiKey stored in channel credentials.
  // Never accept without auth.
  const webhookSecret =
    Deno.env.get("EVOLUTION_WEBHOOK_SECRET") ??
    (channel.credentials as Record<string, string>)?.apiKey;
  const providedKey = getApiKeyFromRequest(req);

  // ARK (vistoria 19/12, rodada 5): canal em servidor Evolution diferente do nosso recebe um
  // segredo PROPRIO (credentials.webhookSecret, gerado pela rota evolution-setup), para o segredo
  // global nunca ser entregue a um servidor de terceiros. Os canais atuais nao tem esse campo e
  // seguem autenticando pelo segredo global, exatamente como antes.
  const channelSecret = (channel.credentials as Record<string, string>)?.webhookSecret;
  const okGlobal = !!webhookSecret && !!providedKey && (await timingSafeEqual(providedKey, webhookSecret));
  const okCanal =
    !okGlobal && typeof channelSecret === "string" && channelSecret.length >= 24 && !!providedKey &&
    (await timingSafeEqual(providedKey, channelSecret));

  if (!okGlobal && !okCanal) {
    return json(401, { error: "API key inválida" });
  }

  // Log instance name from payload (truncated to prevent log injection)
  const instanceName = (payload as { instance?: string }).instance ?? "";

  // Normalize event name: Evolution v2 sends UPPERCASE, some versions use lowercase
  const eventNorm = payload.event?.toLowerCase().replace(/_/g, ".");

  // ARK (02/11/2026): self-heal do status. Se chegou mensagem/status por um canal que o CRM
  // acha 'disconnected'/'connecting', o chip esta vivo — marca 'connected' sem esperar o
  // connection.update (que a Evolution so manda na hora da reconexao).
  if (eventNorm !== "connection.update" && channel.status !== "connected" && channel.status !== "active") {
    const { error: healErr } = await supabase
      .from("messaging_channels")
      .update({ status: "connected" })
      .eq("id", channel.id);
    if (healErr) console.error("[Evolution] self-heal do status falhou:", healErr.message);
    else console.log(`[Evolution] canal ${channel.id} estava '${channel.status}', recebeu ${eventNorm}: marcado connected`);
  }

  // ARK (19/12/2026): evento de grupo/broadcast sai antes do livro — o CRM nao trata grupo e
  // cada status de mensagem de grupo virava uma linha a mais em messaging_webhook_events.
  if (isGroupOrBroadcastEvent(payload, eventNorm)) {
    return json(200, { ok: true, ignored: "group" });
  }

  // =========================================================================
  // AUDIT LOGGING & DEDUPLICATION
  // =========================================================================
  const externalEventId = generateStableEventId(payload, channelId, eventNorm);

  const { error: eventInsertErr } = await supabase
    .from("messaging_webhook_events")
    .insert({
      channel_id: channelId,
      event_type: determineEventType(eventNorm),
      external_event_id: externalEventId,
      payload: slimForLog(payload) as Record<string, unknown>,
      processed: false,
    });

  // If duplicate (already processed), return early with success
  if (eventInsertErr?.message?.toLowerCase().includes("duplicate")) {
    console.log(`[Evolution] Duplicate event ignored: ${externalEventId}`);
    return json(200, { ok: true, duplicate: true, event_id: externalEventId });
  }

  if (eventInsertErr) {
    // Log but don't fail — audit logging is best-effort
    console.error("[Evolution] Error logging webhook event:", eventInsertErr);
  }

  try {
    if (eventNorm === "messages.upsert" || eventNorm === "send.message") {
      // ARK: sem o send.message, tudo que saia por API (respostas do agente de IA, mensagens
      // agendadas) ficava invisivel no CRM — a Evolution so manda upsert para o que sai do aparelho.
      await handleMessagesUpsert(supabase, channel, payload as EvolutionUpsertPayload, eventNorm === "send.message");
    } else if (eventNorm === "messages.update") {
      await handleMessagesUpdate(supabase, channel, payload as EvolutionUpdatePayload);
    } else if (eventNorm === "connection.update") {
      await handleConnectionUpdate(supabase, channel, payload as EvolutionConnectionUpdatePayload);
    } else if (eventNorm === "messages.edited") {
      await handleMessagesEdited(supabase, payload as unknown as { data?: unknown });
    } else {
      console.log(`[Evolution] Unhandled event: ${payload.event} instance: ${instanceName.slice(0, 64)}`);
    }

    // Mark event as processed
    await supabase
      .from("messaging_webhook_events")
      .update({ processed: true, processed_at: new Date().toISOString() })
      .eq("channel_id", channelId)
      .eq("external_event_id", externalEventId);

    return json(200, { ok: true, event: payload.event });
  } catch (error) {
    console.error("[Evolution] Webhook processing error:", error);

    // Log error in webhook event
    await supabase
      .from("messaging_webhook_events")
      .update({
        processed: true,
        processed_at: new Date().toISOString(),
        error: errMsg(error),
      })
      .eq("channel_id", channelId)
      .eq("external_event_id", externalEventId);

    // Always return 200 to avoid retry storms
    return json(200, {
      ok: false,
      error: "Erro ao processar webhook",
      details: errMsg(error),
    });
  }
});

// =============================================================================
// EVENT HANDLERS
// =============================================================================

/** Marca a mensagem-alvo como editada (e troca o texto, se o novo texto for conhecido). */
async function markMessageEdited(
  supabase: ReturnType<typeof createClient>,
  targetExternalId: string | undefined,
  newText?: string,
) {
  if (!targetExternalId) return;
  const { data: target } = await supabase
    .from("messaging_messages")
    .select("id, content, metadata, content_type")
    .eq("external_id", targetExternalId)
    .maybeSingle();
  if (!target) return;

  const metadata = { ...((target.metadata as Record<string, unknown>) ?? {}) };
  const content = { ...((target.content as Record<string, unknown>) ?? {}) };
  metadata.edited = true;
  metadata.edited_at = new Date().toISOString();
  if (newText && target.content_type === "text" && content.text !== newText) {
    if (metadata.original_text === undefined) metadata.original_text = content.text ?? null;
    content.text = newText;
  }
  const { error } = await supabase
    .from("messaging_messages")
    .update({ content, metadata })
    .eq("id", target.id);
  if (error) console.warn("[Evolution] Falha ao marcar mensagem editada:", error.message);
}

/** Procura o texto novo em qualquer formato que a Evolution use para edicao. */
function findEditedText(node: unknown, depth = 0): string | undefined {
  if (!node || typeof node !== "object" || depth > 6) return undefined;
  const o = node as Record<string, unknown>;
  if (typeof o.conversation === "string" && o.conversation) return o.conversation;
  const ext = o.extendedTextMessage as { text?: unknown } | undefined;
  if (ext && typeof ext.text === "string" && ext.text) return ext.text;
  for (const k of ["editedMessage", "message", "protocolMessage", "data"]) {
    const found = findEditedText(o[k], depth + 1);
    if (found) return found;
  }
  return undefined;
}

async function handleMessagesEdited(
  supabase: ReturnType<typeof createClient>,
  payload: { data?: unknown },
) {
  const items = Array.isArray(payload.data) ? payload.data : [payload.data];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const key = (o.key ?? (o.message as Record<string, unknown> | undefined)?.key) as { id?: string } | undefined;
    const protoKey = ((o.message as Record<string, unknown> | undefined)?.protocolMessage as
      | { key?: { id?: string } }
      | undefined)?.key;
    const targetId = protoKey?.id ?? key?.id ?? (typeof o.keyId === "string" ? o.keyId : undefined);
    await markMessageEdited(supabase, targetId, findEditedText(o));
  }
}

async function handleMessagesUpsert(
  supabase: ReturnType<typeof createClient>,
  channel: {
    id: string;
    organization_id: string;
    business_unit_id: string;
    external_identifier: string;
    credentials?: Record<string, string> | null;
  },
  payload: EvolutionUpsertPayload,
  // ARK (Onda 3): send.message = saiu pela API (agente de IA do n8n, agendada); messages.upsert fromMe = aparelho/WhatsApp Web
  viaApi = false
) {
  const { data } = payload;

  const remoteJid = data.key.remoteJid;

  // Skip groups and broadcast — not supported for now
  if (remoteJid.includes("@g.us")) return;
  if (remoteJid === "status@broadcast") return;

  // ARK: pacotes que nao sao mensagem visivel
  const messageType = data.messageType ?? "";
  if (SILENT_MESSAGE_TYPES.has(messageType)) return;
  if (messageType === "secretEncryptedMessage") {
    // Edicao de mensagem: o texto novo vem criptografado neste pacote. Marcamos a original
    // como editada; o texto chega (quando chega) pelo evento messages.edited.
    await markMessageEdited(supabase, data.message?.secretEncryptedMessage?.targetMessageKey?.id);
    return;
  }
  if (messageType === "reactionMessage" && !data.message?.reactionMessage?.text) return; // reacao removida

  const isFromMe = data.key.fromMe === true;
  const direction = isFromMe ? "outbound" : "inbound";

  // @lid: o numero real vem em key.remoteJidAlt (Evolution 2.3.x) ou key.senderPn
  const phone = normalizeRemoteJid(remoteJid, data.key.remoteJidAlt || data.key.senderPn || data.senderPn);
  if (!phone) {
    console.warn(`[Evolution] Could not normalize remoteJid: ${remoteJid}`);
    return;
  }

  const externalMessageId = data.key.id;
  const { contentType, content } = extractMessageContent(data);
  const messageText = extractMessageText(data); // for last_message_preview only
  // Em mensagem fromMe o pushName e o NOSSO nome (o do chip), nao o do contato.
  // Usar ele como nome do contato batizava leads com "Suporte Comunidade Galera 4.0".
  const pushName = isFromMe ? undefined : data.pushName;
  const timestamp = data.messageTimestamp
    ? new Date(data.messageTimestamp * 1000)
    : new Date();

  // Find existing conversation
  // ARK (vistoria 19/12, rodada 5): a busca era pelo numero exato. O WhatsApp entrega o mesmo
  // celular ora com o nono digito, ora sem; quando vinha no outro formato nascia uma SEGUNDA
  // conversa do mesmo lead no mesmo chip (20 pares assim em 19/12). Agora procura os dois
  // formatos: prefere a conversa do numero exato e, se nao houver, usa a do outro formato.
  const phoneVariants = brMobileVariants(phone);
  const { data: convCandidates, error: convFindErr } = await supabase
    .from("messaging_conversations")
    .select("id, contact_id, external_contact_name, external_contact_id, last_message_at")
    .eq("channel_id", channel.id)
    .in("external_contact_id", phoneVariants)
    .order("last_message_at", { ascending: false, nullsFirst: false })
    .limit(4);

  if (convFindErr) throw convFindErr;
  const existingConv =
    (convCandidates ?? []).find((c) => c.external_contact_id === phone) ?? (convCandidates ?? [])[0] ?? null;

  let conversationId: string;
  let contactId: string | null = null;

  if (existingConv) {
    conversationId = existingConv.id;
    contactId = existingConv.contact_id;
    // Conversa criada a partir de uma mensagem nossa nasce sem nome real; a primeira
    // mensagem do contato corrige (so quando o nome atual e o telefone).
    if (pushName && existingConv.external_contact_name === phone) {
      await supabase
        .from("messaging_conversations")
        .update({ external_contact_name: pushName })
        .eq("id", conversationId);
      // ARK (Onda 2 / 2.2): o contato tambem herda o nome real (so quando ainda e o telefone).
      if (contactId) {
        await supabase
          .from("contacts")
          .update({ name: pushName })
          .eq("id", contactId)
          .eq("name", phone);
      }
    }
  } else {
    // ARK (Onda 2B): porta unica de identidade. Procura por telefone (canonico OU variante
    // sem o 9o digito), completa nome/origem e so cria se nao existir. Registro criado por
    // mensagem nasce 'conversa' (Onda 2A); vira 'contato' quando a pessoa responde a uma
    // abordagem, ganha negocio ou alguem promove (promote_contact).
    const { data: identity, error: identityErr } = await supabase.rpc("upsert_contact_identity", {
      p_organization_id: channel.organization_id,
      p_name: pushName || null,
      p_phone: phone,
      p_source: "whatsapp",
      p_channel: "whatsapp",
      p_lifecycle: "conversa",
    });

    if (identityErr) {
      console.error("[Evolution] upsert_contact_identity:", identityErr);
    } else if (identity && typeof identity === "object" && (identity as { contact_id?: string }).contact_id) {
      const ident = identity as { contact_id: string; created: boolean; matched_by: string | null };
      contactId = ident.contact_id;
      if (ident.created) {
        console.log(`[Evolution] Auto-created contact: ${contactId} for phone ${phone}`);
      } else if (ident.matched_by && ident.matched_by !== "phone") {
        console.log(`[Evolution] Contact ${contactId} reused by ${ident.matched_by}`);
      }
    }

    // Create conversation
    const { data: newConv, error: convCreateErr } = await supabase
      .from("messaging_conversations")
      .insert({
        organization_id: channel.organization_id,
        channel_id: channel.id,
        business_unit_id: channel.business_unit_id,
        external_contact_id: phone,
        external_contact_name: pushName || phone,
        contact_id: contactId,
        status: "open",
        priority: "normal",
      })
      .select("id")
      .single();

    if (convCreateErr) {
      // ARK (19/12/2026): duas mensagens do mesmo numero novo chegando juntas — as duas nao acham
      // a conversa, as duas tentam criar, e a segunda batia no UNIQUE (channel_id,
      // external_contact_id) e a MENSAGEM se perdia (caso real: Chip Raul, 05/12/2026).
      // Agora a segunda usa a conversa que a primeira acabou de criar.
      if ((convCreateErr as { code?: string }).code !== "23505") throw convCreateErr;
      const { data: raced, error: racedErr } = await supabase
        .from("messaging_conversations")
        .select("id, contact_id")
        .eq("channel_id", channel.id)
        .eq("external_contact_id", phone)
        .maybeSingle();
      if (racedErr || !raced) throw convCreateErr;
      conversationId = raced.id;
      contactId = raced.contact_id;
    } else {
      conversationId = newConv.id;
    }
    // ARK (Onda 3 / 3.2): a regra de roteamento NAO roda mais na criacao da conversa — o negocio
    // nasce no banco (trigger trg_route_lead_on_reply) quando o lead responde a uma abordagem.
  }

  // ARK: mensagem enviada PELO CRM tambem gera send.message. A linha dela ja existe (o CRM grava
  // antes de enviar) e pode ainda estar sem external_id: nesse caso adotamos a linha em vez de
  // criar uma segunda bolha.
  if (isFromMe) {
    const since = new Date(Date.now() - 3 * 60 * 1000).toISOString();
    const { data: pending } = await supabase
      .from("messaging_messages")
      .select("id, content, content_type")
      .eq("conversation_id", conversationId)
      .eq("direction", "outbound")
      .is("external_id", null)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(5);
    const sameText = (c: unknown) => ((c as { text?: string } | null)?.text ?? "") === ((content.text as string | undefined) ?? "");
    const match = (pending ?? []).find((p) =>
      contentType === "text" ? p.content_type === "text" && sameText(p.content) : p.content_type === contentType
    );
    if (match) {
      await supabase
        .from("messaging_messages")
        .update({ external_id: externalMessageId })
        .eq("id", match.id)
        .is("external_id", null);
      return;
    }
  }

  // Mensagem que chega atrasada (reposicao, reenvio da Evolution) entra na posicao real do fio,
  // nao no fim: a tela ordena por created_at.
  const isLate = Date.now() - timestamp.getTime() > 2 * 60 * 1000;

  // Insert message (inbound or outbound from WhatsApp app)
  // Preserve real content type instead of always saving as 'text'
  const { data: insertedMsg, error: msgErr } = await supabase
    .from("messaging_messages")
    .insert({
      conversation_id: conversationId,
      external_id: externalMessageId,
      direction,
      content_type: contentType,
      content,
      status: direction === "outbound" ? "sent" : "delivered",
      ...(direction === "outbound"
        ? { sent_at: timestamp.toISOString() }
        : { delivered_at: timestamp.toISOString() }),
      sender_name: isFromMe ? null : pushName,
      // ARK (Onda 3): resposta que saiu pela API sem linha do CRM = agente de IA (n8n). O trigger
      // trg_assign_on_reply atribui a conversa ao perfil marcado como is_ai_agent.
      ...(isFromMe && viaApi ? { sender_type: "ai" } : {}),
      ...(isLate ? { created_at: timestamp.toISOString() } : {}),
      metadata: {
        evolution_message_id: externalMessageId,
        source: isFromMe ? (viaApi ? "api" : "device") : "contact",
        message_type: data.messageType,
        timestamp: data.messageTimestamp,
      },
    })
    .select("id")
    .maybeSingle();

  if (msgErr) {
    if (!msgErr.message.toLowerCase().includes("duplicate")) {
      throw msgErr;
    }
    console.log(`[Evolution] Duplicate message ignored: ${externalMessageId}`);
    return;
  }

  // ARK: midia entra depois da mensagem (a bolha aparece na hora; o arquivo chega em seguida
  // pelo UPDATE, que o realtime/polling da tela ja acompanha)
  if (insertedMsg?.id && MEDIA_CONTENT_TYPES.has(contentType)) {
    try {
      const media = await fetchAndStoreEvolutionMedia(supabase, channel.credentials, channel.organization_id, data);
      if (media) {
        const { error: mediaErr } = await supabase
          .from("messaging_messages")
          .update({ content: { ...content, ...media } })
          .eq("id", insertedMsg.id);
        if (mediaErr) console.warn("[Evolution] Falha ao gravar midia na mensagem:", mediaErr.message);
      }
    } catch (e) {
      console.warn("[Evolution] Erro ao baixar midia:", e instanceof Error ? e.message : e);
    }
  }

  // Reacao nao e mensagem: nao mexe em previa, horario nem status da conversa
  if (contentType === "reaction") return;

  // Mensagem atrasada nao pode virar a "ultima mensagem" da conversa: recalcula pela mais nova
  if (isLate) {
    const { data: newest } = await supabase
      .from("messaging_messages")
      .select("created_at, direction, content, content_type")
      .eq("conversation_id", conversationId)
      .neq("content_type", "reaction")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (newest) {
      const text = (newest.content as { text?: string } | null)?.text;
      await supabase
        .from("messaging_conversations")
        .update({
          last_message_at: newest.created_at,
          last_message_direction: newest.direction,
          last_message_preview: (text ?? `[${newest.content_type}]`).slice(0, 100),
        })
        .eq("id", conversationId);
    }
    return;
  }

  // Update conversation — only reopen (status: open) for inbound messages
  const { error: convUpdateErr } = await supabase
    .from("messaging_conversations")
    .update({
      last_message_at: timestamp.toISOString(),
      last_message_preview: messageText.slice(0, 100),
      last_message_direction: direction,
      ...(isFromMe ? {} : { status: "open" }),
    })
    .eq("id", conversationId);

  if (convUpdateErr) {
    console.error("[Evolution] Failed to update conversation:", convUpdateErr, { conversationId });
  }

  // Only trigger AI for inbound text messages
  // insertedMsg.id is the internal UUID from the insert — never fall back to
  // externalMessageId (an Evolution message key, not a UUID) or the AI endpoint
  // will reject the request silently.
  if (!isFromMe && contentType === "text" && insertedMsg?.id) {
    const textContent = content.text as string | undefined;
    if (textContent) {
      triggerAIProcessing({
        conversationId,
        organizationId: channel.organization_id,
        messageText: textContent,
        messageId: insertedMsg.id,
      }).catch((err) => {
        console.error("[Evolution] AI processing trigger error:", err);
      });
    }
  }
}

async function handleMessagesUpdate(
  supabase: ReturnType<typeof createClient>,
  channel: { id: string },
  payload: EvolutionUpdatePayload
) {
  // ARK (19/12/2026): aceita a lista antiga e o objeto achatado da Evolution 2.3.x.
  const updates = normalizeUpdates(payload.data);
  // O status so anda para frente: um DELIVERY_ACK atrasado nao pode apagar um "lido".
  const ORDER: Record<string, number> = { failed: 0, pending: 0, queued: 1, sent: 2, delivered: 3, read: 4 };

  for (const update of updates) {
    // Only process outbound message status updates
    if (!update.fromMe) continue;
    if (update.remoteJid.includes("@g.us") || update.remoteJid === "status@broadcast") continue;

    const externalId = update.externalId;
    if (update.status === undefined) continue;

    const newStatus = mapUpdateStatus(update.status);
    if (!newStatus) {
      console.log(`[Evolution] Unmapped status: ${update.status} for ${externalId}`);
      continue;
    }

    // Scope update to this channel (tenant isolation — defense-in-depth beyond RLS)
    const findRow = () =>
      supabase
        .from("messaging_messages")
        .select("id, status, delivered_at, messaging_conversations!inner(channel_id)")
        .eq("external_id", externalId)
        .eq("messaging_conversations.channel_id", channel.id)
        .maybeSingle();

    let { data: msgRow } = await findRow();

    // O "entregue" costuma chegar ~1 s depois do envio e pode passar na frente do send.message
    // que cria a linha. Uma segunda tentativa curta cobre essa corrida.
    if (!msgRow && newStatus !== "sent") {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      ({ data: msgRow } = await findRow());
    }

    if (!msgRow) {
      console.log(`[Evolution] Status update ignored: message ${externalId} not found in channel ${channel.id}`);
      continue;
    }

    const row = msgRow as { id: string; status: string | null; delivered_at: string | null };
    if ((ORDER[newStatus] ?? -1) <= (ORDER[row.status ?? ""] ?? -1)) continue;

    const now = new Date().toISOString();
    const { error } = await supabase
      .from("messaging_messages")
      .update({
        status: newStatus,
        // "lido" sem "entregue" antes (evento perdido): preenche os dois horarios.
        ...(newStatus !== "sent" && !row.delivered_at ? { delivered_at: now } : {}),
        ...(newStatus === "read" ? { read_at: now } : {}),
      })
      .eq("id", row.id);

    if (error) {
      console.error(`[Evolution] Error updating status for ${externalId}:`, error);
    } else {
      console.log(`[Evolution] Status updated: ${externalId} → ${newStatus}`);
    }
  }
}

async function handleConnectionUpdate(
  supabase: ReturnType<typeof createClient>,
  channel: { id: string; credentials: Record<string, string> },
  payload: EvolutionConnectionUpdatePayload
) {
  // "connecting" is intentionally omitted — writing it would break the channel
  // lookup (which only accepts "connected"/"active"), silently dropping all
  // subsequent webhooks until the status is manually fixed.
  const stateMap: Record<string, string> = {
    open: "connected",
    close: "disconnected",
  };

  const state = payload.data?.state;
  if (!state) return;

  const newStatus = stateMap[state];
  if (!newStatus) return;

  // When connecting, try to fetch the phone number from Evolution API and save
  // it as settings.displayPhone so the UI can show it like Z-API does.
  const updatePayload: Record<string, unknown> = { status: newStatus };

  if (newStatus === "connected") {
    const phone = await fetchEvolutionPhone(channel.credentials);
    if (phone) {
      // Merge displayPhone into existing settings to avoid overwriting other fields
      const { data: current } = await supabase
        .from("messaging_channels")
        .select("settings")
        .eq("id", channel.id)
        .maybeSingle();
      updatePayload.settings = { ...(current?.settings ?? {}), displayPhone: phone };
      console.log(`[Evolution] Fetched phone for channel ${channel.id}: ${phone}`);
    }
  }

  const { error } = await supabase
    .from("messaging_channels")
    .update(updatePayload)
    .eq("id", channel.id);

  if (error) {
    console.error("[Evolution] Failed to update channel status:", error, { state, channelId: channel.id });
  } else {
    console.log(`[Evolution] Channel ${channel.id} status → ${newStatus}`);
  }
}

/**
 * Fetch the WhatsApp phone number connected to an Evolution instance.
 * Returns "+5521982219966" style string, or null on failure.
 */
async function fetchEvolutionPhone(
  credentials: Record<string, string>
): Promise<string | null> {
  const { serverUrl, apiKey, instanceName } = credentials;
  if (!serverUrl || !apiKey || !instanceName) return null;

  try {
    const res = await fetch(
      `${serverUrl}/instance/fetchInstances?instanceName=${encodeURIComponent(instanceName)}`,
      { headers: { apikey: apiKey } }
    );
    if (!res.ok) return null;

    const data = await res.json() as Array<{ ownerJid?: string; instance?: { owner?: string } }>;
    // Evolution v2 uses ownerJid at root level; older versions use instance.owner
    const owner = data[0]?.ownerJid ?? data[0]?.instance?.owner; // e.g. "5521982219966@s.whatsapp.net"
    if (!owner) return null;

    const digits = owner.split("@")[0].replace(/\D/g, "");
    return digits ? `+${digits}` : null;
  } catch {
    return null;
  }
}

// =============================================================================
// HELPERS
// =============================================================================
