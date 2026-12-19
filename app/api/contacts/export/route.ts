import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { stringifyCsv, withUtf8Bom, type CsvDelimiter } from '@/lib/utils/csv';
import { sanitizePostgrestValue } from '@/lib/utils/sanitize';

export const maxDuration = 120;

type SortBy = 'name' | 'created_at' | 'updated_at' | 'stage';
type SortOrder = 'asc' | 'desc';
/** ARK Onda 3: 'crm' = planilha completa; 'meta' = Custom Audience do Meta Ads. */
type ExportFormat = 'crm' | 'meta';

function getParam(searchParams: URLSearchParams, key: string): string | undefined {
  const v = searchParams.get(key);
  return v && v.trim() ? v.trim() : undefined;
}

function parseSortBy(v: string | undefined): SortBy {
  if (v === 'name' || v === 'created_at' || v === 'updated_at' || v === 'stage') return v;
  return 'created_at';
}

function parseSortOrder(v: string | undefined): SortOrder {
  return v === 'asc' ? 'asc' : 'desc';
}

function parseFormat(v: string | undefined): ExportFormat {
  return v === 'meta' ? 'meta' : 'crm';
}

/** Tags vindas da URL: "a,b , c" -> ['a','b','c'] (sem vazios, sem caracteres do PostgREST). */
function parseTags(v: string | undefined): string[] {
  if (!v) return [];
  return v
    .split(',')
    .map(t => sanitizePostgrestValue(t.trim()))
    .filter(Boolean)
    .slice(0, 20);
}

const CAMPANHA_PREFIXES = ['funil:', 'edicao:', 'campanha:', 'lista:'];

type DealLite = {
  contact_id: string;
  is_won: boolean | null;
  is_lost: boolean | null;
  value: number | string | null;
  closed_at: string | null;
  created_at: string;
  board: { name: string } | { name: string }[] | null;
};

type DealResumo = {
  status: 'ganho' | 'perdido' | 'aberto';
  board: string;
  value: number;
  closedAt: string;
  jaComprou: boolean;
};

/**
 * Handler HTTP `GET` deste endpoint (Next.js Route Handler).
 *
 * ARK Onda 3 (3.5): exportacao para trafego e lancamento.
 * - Colunas novas: instagram, tiktok, origem (source), campanha (tags funil:/edicao:/campanha:/lista:),
 *   tags, negocio mais recente (status/funil/valor/fechado em) e ja_comprou.
 * - Filtros novos: `tags` (contem TODAS as tags informadas), `origem` (tag origem:<canal>).
 * - `format=meta`: CSV no layout do Custom Audience do Meta (email, phone, fn, ln, country),
 *   sem BOM, telefone so digitos (E.164 sem +).
 *
 * @param {Request} req - Objeto da requisição.
 * @returns {Promise<NextResponse<unknown>>} Retorna um valor do tipo `Promise<NextResponse<unknown>>`.
 */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const sp = url.searchParams;

    const search = getParam(sp, 'search');
    const stage = getParam(sp, 'stage');
    const status = getParam(sp, 'status');
    const dateStart = getParam(sp, 'dateStart');
    const dateEnd = getParam(sp, 'dateEnd');
    const delimiter = (getParam(sp, 'delimiter') as CsvDelimiter | undefined) || undefined;
    const sortBy = parseSortBy(getParam(sp, 'sortBy'));
    const sortOrder = parseSortOrder(getParam(sp, 'sortOrder'));
    const format = parseFormat(getParam(sp, 'format'));
    const tags = parseTags(getParam(sp, 'tags'));
    const origemParam = getParam(sp, 'origem');
    const origem = origemParam ? sanitizePostgrestValue(origemParam).toLowerCase() : undefined;

    const supabase = await createClient();

    // Auth check — must come before any data access
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('organization_id')
      .eq('id', user.id)
      .single();

    if (profileError || !profile?.organization_id) {
      return NextResponse.json({ error: 'Profile not found' }, { status: 404 });
    }

    const orgId = profile.organization_id;

    const chunkSize = 1000;
    let page = 0;
    let allContacts: Array<any> = [];

    // Fetch in chunks; stop when a chunk returns less than chunkSize.
    while (true) {
      const from = page * chunkSize;
      const to = from + chunkSize - 1;

      let q = supabase
        .from('contacts')
        .select(
          'id,name,email,phone,role,notes,status,stage,source,tags,instagram_username,tiktok_username,created_at,updated_at,client_company_id,last_purchase_date'
        )
        .eq('organization_id', orgId)
        .is('deleted_at', null)
        .eq('lifecycle', 'contato'); // ARK (Onda 2)

      if (search) {
        const safeSearch = sanitizePostgrestValue(search);
        q = q.or(`name.ilike.%${safeSearch}%,email.ilike.%${safeSearch}%`);
      }
      if (stage && stage !== 'ALL') {
        q = q.eq('stage', stage);
      }
      if (status && status !== 'ALL') {
        if (status === 'RISK') {
          const thirtyDaysAgo = new Date();
          thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
          q = q.eq('status', 'ACTIVE').lt('last_purchase_date', thirtyDaysAgo.toISOString());
        } else {
          q = q.eq('status', status);
        }
      }
      if (dateStart) q = q.gte('created_at', dateStart);
      if (dateEnd) q = q.lte('created_at', dateEnd);
      // ARK Onda 3: filtros de tag e origem (tags @> [...])
      if (tags.length) q = q.contains('tags', tags);
      if (origem) q = q.contains('tags', [`origem:${origem}`]);

      const { data, error } = await q
        .order(sortBy, { ascending: sortOrder === 'asc' })
        // ARK (19/12/2026): desempate por id. A importacao grava lotes de 200 com o MESMO
        // created_at; sem desempate, na virada de cada pagina de 1.000 um contato podia sair
        // duas vezes no CSV e outro ficar de fora.
        .order('id', { ascending: true })
        .range(from, to);

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }

      const chunk = (data || []) as any[];
      allContacts = allContacts.concat(chunk);
      if (chunk.length < chunkSize) break;
      page += 1;
    }

    const today = new Date().toISOString().slice(0, 10);

    // -------------------------------------------------------------------------
    // Formato Meta Custom Audience: email, phone, fn, ln, country
    // -------------------------------------------------------------------------
    if (format === 'meta') {
      const header = ['email', 'phone', 'fn', 'ln', 'country'];
      const rows: string[][] = [];
      for (const c of allContacts) {
        const email = (c.email || '').trim().toLowerCase();
        const phone = String(c.phone || '').replace(/\D/g, '');
        if (!email && !phone) continue;
        const partes = String(c.name || '').trim().split(/\s+/).filter(Boolean);
        // nome que e so numero/@ nao ajuda o match: deixa vazio
        const temNome = partes.length > 0 && !/^[+\d@]/.test(partes[0]);
        const fn = temNome ? partes[0] : '';
        const ln = temNome ? partes.slice(1).join(' ') : '';
        rows.push([email, phone, fn, ln, 'BR']);
      }
      const csv = stringifyCsv([header, ...rows], ',');
      return new NextResponse(csv, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="publico-meta-${today}.csv"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    // -------------------------------------------------------------------------
    // Formato CRM completo
    // -------------------------------------------------------------------------

    // Company name mapping (optional)
    const companyIds = Array.from(
      new Set(allContacts.map(c => c.client_company_id).filter(Boolean))
    ) as string[];

    const companyNameById = new Map<string, string>();
    if (companyIds.length) {
      const idChunkSize = 500;
      for (let i = 0; i < companyIds.length; i += idChunkSize) {
        const ids = companyIds.slice(i, i + idChunkSize);
        const { data: companies, error: companiesError } = await supabase
          .from('crm_companies')
          .select('id,name')
          .in('id', ids)
          .eq('organization_id', orgId)
          .is('deleted_at', null);

        if (companiesError) {
          return NextResponse.json({ error: companiesError.message }, { status: 400 });
        }
        for (const c of (companies || []) as Array<{ id: string; name: string }>) {
          companyNameById.set(c.id, c.name || '');
        }
      }
    }

    // ARK Onda 3: negocio mais recente + "ja comprou" (algum ganho) por contato
    const dealByContact = new Map<string, DealResumo>();
    const contactIds = allContacts.map(c => c.id as string);
    // ARK (19/12/2026): a consulta de negocios nao paginava — o PostgREST corta em 1.000 linhas
    // e, passando disso, o CSV saia com "ja_comprou = nao" para quem comprou, sem aviso.
    // Agora cada lote de contatos e lido ate o fim, de 1.000 em 1.000.
    const DEALS_PAGE = 1000;
    for (let i = 0; i < contactIds.length; i += 200) {
      const ids = contactIds.slice(i, i + 200);
      const deals: DealLite[] = [];
      for (let from = 0; ; from += DEALS_PAGE) {
        const { data: page, error: dealsError } = await supabase
          .from('deals')
          .select('contact_id,is_won,is_lost,value,closed_at,created_at,board:boards!board_id(name)')
          .in('contact_id', ids)
          .eq('organization_id', orgId)
          .is('deleted_at', null)
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, from + DEALS_PAGE - 1);

        if (dealsError) {
          return NextResponse.json({ error: dealsError.message }, { status: 400 });
        }
        const rows = (page || []) as unknown as DealLite[];
        deals.push(...rows);
        if (rows.length < DEALS_PAGE) break;
      }
      for (const d of deals) {
        const atual = dealByContact.get(d.contact_id);
        const boardName = Array.isArray(d.board) ? d.board[0]?.name : d.board?.name;
        if (!atual) {
          dealByContact.set(d.contact_id, {
            status: d.is_won ? 'ganho' : d.is_lost ? 'perdido' : 'aberto',
            board: boardName || '',
            value: Number(d.value ?? 0),
            closedAt: d.closed_at || '',
            jaComprou: !!d.is_won,
          });
        } else if (d.is_won) {
          atual.jaComprou = true;
        }
      }
    }

    const header = [
      'name',
      'email',
      'phone',
      'instagram',
      'tiktok',
      'origem',
      'campanha',
      'tags',
      'role',
      'company',
      'status',
      'stage',
      'negocio_status',
      'negocio_funil',
      'negocio_valor',
      'negocio_fechado_em',
      'ja_comprou',
      'notes',
      'created_at',
      'updated_at',
    ];

    const dataRows = allContacts.map(c => {
      const ctags: string[] = Array.isArray(c.tags) ? c.tags : [];
      const origemTag = ctags.find(t => t.startsWith('origem:'));
      const campanha = ctags.filter(t => CAMPANHA_PREFIXES.some(p => t.startsWith(p)));
      const deal = dealByContact.get(c.id);
      return [
        c.name || '',
        c.email || '',
        c.phone || '',
        c.instagram_username ? `@${c.instagram_username}` : '',
        c.tiktok_username ? `@${c.tiktok_username}` : '',
        c.source || (origemTag ? origemTag.slice(7) : ''),
        campanha.join('|'),
        ctags.join('|'),
        c.role || '',
        companyNameById.get(c.client_company_id) || '',
        c.status || '',
        c.stage || '',
        deal?.status || '',
        deal?.board || '',
        deal ? String(deal.value) : '',
        deal?.closedAt || '',
        deal?.jaComprou ? 'sim' : 'nao',
        c.notes || '',
        c.created_at || '',
        c.updated_at || '',
      ];
    });

    const d: CsvDelimiter = delimiter === ';' || delimiter === '\t' || delimiter === ',' ? delimiter : ',';
    const csv = withUtf8Bom(stringifyCsv([header, ...dataRows], d));
    const filename = `contatos-${today}.csv`;

    return new NextResponse(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (e) {
    return NextResponse.json(
      { error: (e as Error)?.message || 'Erro inesperado' },
      { status: 500 }
    );
  }
}
