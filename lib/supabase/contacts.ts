/**
 * @fileoverview Serviço Supabase para gerenciamento de contatos e empresas CRM.
 * 
 * Este módulo fornece operações CRUD para contatos e empresas (crm_companies),
 * com transformação automática entre o formato do banco e o formato da aplicação.
 * 
 * ## Conceitos Multi-Tenant
 * 
 * - Contatos são isolados por `organization_id` (tenant)
 * - `client_company_id` vincula o contato a uma empresa cadastrada no CRM
 * 
 * @module lib/supabase/contacts
 */

import { supabase } from './client';
import { Contact, CRMCompany, OrganizationId, PaginationState, PaginatedResponse, ContactsServerFilters } from '@/types';
import { sanitizeUUID, sanitizeText, sanitizeNumber } from './utils';
import { normalizePhoneE164, normalizeSocialUsername } from '@/lib/phone';
import { sanitizePostgrestValue } from '@/lib/utils/sanitize';
import { inicioDoDiaLocal, fimDoDiaLocal } from '@/lib/utils/dataLocal';

async function getCurrentOrganizationId(): Promise<string | null> {
  if (!supabase) return null;
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const { data: profile } = await supabase
    .from('profiles')
    .select('organization_id')
    .eq('id', user.id)
    .maybeSingle();
  return (profile as any)?.organization_id ?? null;
}

// ============================================
// CONTACTS SERVICE
// ============================================

/**
 * Representação de contato no banco de dados.
 * 
 * @interface DbContact
 */
export interface DbContact {
  /** ID único do contato (UUID). */
  id: string;
  /** ID da organização/tenant (para RLS). */
  organization_id: string;
  /** Nome completo do contato. */
  name: string;
  /** Email do contato. */
  email: string | null;
  /** Telefone do contato. */
  phone: string | null;
  /** Cargo/função do contato. */
  role: string | null;
  /** Nome da empresa (texto livre, deprecado). */
  company_name: string | null;
  /** ID da empresa CRM vinculada. */
  client_company_id: string | null;
  /** URL do avatar. */
  avatar: string | null;
  /** Observações sobre o contato. */
  notes: string | null;
  /** Status do contato (ACTIVE, INACTIVE). */
  status: string;
  /** Estágio no funil (LEAD, MQL, etc). */
  stage: string;
  /** Fonte de origem do contato. */
  source: string | null;
  /** Data de aniversário. */
  birth_date: string | null;
  /** Data da última interação. */
  last_interaction: string | null;
  /** Data da última compra. */
  last_purchase_date: string | null;
  /** Valor total de compras. */
  total_value: number;
  /** Data de criação. */
  created_at: string;
  /** Data de atualização. */
  updated_at: string;
  /** ID do dono/responsável. */
  owner_id: string | null;
  /** Quando true, o agente de IA não responde a este contato. */
  ai_paused: boolean;
  /** Tags acumulativas do lead (rastro de funis/processos). */
  tags: string[] | null;
  /** ARK (Onda 2): 'conversa' | 'contato'. */
  lifecycle?: string | null;
  /** ARK (Onda 2B): @ do Instagram (sem arroba, minusculo). */
  instagram_username?: string | null;
  /** ARK (Onda 2B): @ do TikTok (sem arroba, minusculo). */
  tiktok_username?: string | null;
}

/**
 * Representação de empresa CRM no banco de dados.
 * 
 * @interface DbCRMCompany
 */
export interface DbCRMCompany {
  /** ID único da empresa (UUID). */
  id: string;
  /** ID da organização/tenant. */
  organization_id: string;
  /** Nome da empresa. */
  name: string;
  /** Setor/indústria. */
  industry: string | null;
  /** Website da empresa. */
  website: string | null;
  /** Data de criação. */
  created_at: string;
  /** Data de atualização. */
  updated_at: string;
  /** ID do dono/responsável. */
  owner_id: string | null;
}

/**
 * Transforma contato do formato DB para o formato da aplicação.
 * 
 * @param db - Contato no formato do banco.
 * @returns Contato no formato da aplicação.
 */
const transformContact = (db: DbContact): Contact => ({
  id: db.id,
  organizationId: db.organization_id,
  name: db.name,
  email: db.email || '',
  phone: normalizePhoneE164(db.phone),
  role: db.role || '',
  clientCompanyId: db.client_company_id || undefined,
  companyId: db.client_company_id || '', // @deprecated - backwards compatibility
  avatar: db.avatar || '',
  notes: db.notes || '',
  status: db.status as Contact['status'],
  stage: db.stage,
  source: db.source as Contact['source'] || undefined,
  birthDate: db.birth_date || undefined,
  lastInteraction: db.last_interaction || undefined,
  lastPurchaseDate: db.last_purchase_date || undefined,
  totalValue: db.total_value || 0,
  createdAt: db.created_at,
  updatedAt: db.updated_at,
  aiPaused: db.ai_paused ?? false,
  tags: db.tags ?? [],
  lifecycle: (db.lifecycle === 'conversa' ? 'conversa' : 'contato'),
  instagramUsername: db.instagram_username || undefined,
  tiktokUsername: db.tiktok_username || undefined,
});

/**
 * Transforma empresa CRM do formato DB para o formato da aplicação.
 * 
 * @param db - Empresa no formato do banco.
 * @returns Empresa no formato da aplicação.
 */
const transformCRMCompany = (db: DbCRMCompany): CRMCompany => ({
  id: db.id,
  organizationId: db.organization_id,
  name: db.name,
  industry: db.industry || undefined,
  website: db.website || undefined,
  createdAt: db.created_at,
  updatedAt: db.updated_at,
});

/**
 * Transforma contato do formato da aplicação para o formato DB.
 * 
 * @param contact - Contato parcial no formato da aplicação.
 * @returns Contato parcial no formato do banco.
 */
const transformContactToDb = (contact: Partial<Contact>): Partial<DbContact> => {
  const db: Partial<DbContact> = {};

  if (contact.name !== undefined) db.name = contact.name;
  if (contact.email !== undefined) db.email = contact.email || null;
  if (contact.phone !== undefined) {
    const e164 = normalizePhoneE164(contact.phone);
    db.phone = e164 ? e164 : null;
  }
  if (contact.role !== undefined) db.role = contact.role || null;
  // Support both new clientCompanyId and deprecated companyId
  if (contact.clientCompanyId !== undefined) db.client_company_id = contact.clientCompanyId || null;
  else if (contact.companyId !== undefined) db.client_company_id = contact.companyId || null;
  if (contact.avatar !== undefined) db.avatar = contact.avatar || null;
  if (contact.notes !== undefined) db.notes = contact.notes || null;
  if (contact.status !== undefined) db.status = contact.status;
  if (contact.stage !== undefined) db.stage = contact.stage;
  if (contact.source !== undefined) db.source = contact.source || null;
  if (contact.birthDate !== undefined) db.birth_date = contact.birthDate || null;
  if (contact.lastInteraction !== undefined) db.last_interaction = contact.lastInteraction || null;
  if (contact.lastPurchaseDate !== undefined) db.last_purchase_date = contact.lastPurchaseDate || null;
  if (contact.totalValue !== undefined) db.total_value = contact.totalValue;
  if (contact.aiPaused !== undefined) db.ai_paused = contact.aiPaused;
  if (contact.tags !== undefined) db.tags = contact.tags;
  if (contact.instagramUsername !== undefined) db.instagram_username = normalizeSocialUsername(contact.instagramUsername);
  if (contact.tiktokUsername !== undefined) db.tiktok_username = normalizeSocialUsername(contact.tiktokUsername);

  return db;
};

/**
 * Serviço de contatos do Supabase.
 * 
 * Fornece operações CRUD para a tabela `contacts`.
 * Todos os dados são filtrados por RLS baseado no `organization_id`.
 * 
 * @example
 * ```typescript
 * // Buscar todos os contatos
 * const { data, error } = await contactsService.getAll();
 * 
 * // Criar um novo contato
 * const { data, error } = await contactsService.create(
 *   { name: 'João', email: 'joao@email.com', status: 'ACTIVE', stage: 'LEAD' },
 *   organizationId
 * );
 * ```
 */
export const contactsService = {
  /**
   * Busca contagens de contatos por estágio do funil.
   * Usa RPC para query eficiente no servidor.
   * 
   * @returns Promise com objeto de contagens por estágio.
   * 
   * @example
   * ```typescript
   * const { data } = await contactsService.getStageCounts();
   * // data = { LEAD: 1500, MQL: 2041, PROSPECT: 800, ... }
   * ```
   */
  async getStageCounts(): Promise<{ data: Record<string, number> | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      const { data, error } = await supabase.rpc('get_contact_stage_counts');

      if (error) return { data: null, error };

      // Transform array to object
      const counts: Record<string, number> = {};
      if (data) {
        for (const row of data as Array<{ stage: string; count: number }>) {
          counts[row.stage] = row.count;
        }
      }

      return { data: counts, error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Busca contatos por uma lista de IDs.
   * Otimizado para buscar apenas os contatos necessários.
   *
   * @param ids - Array de IDs de contatos a buscar.
   * @param options - Opções adicionais, incluindo AbortSignal para cancelar a request.
   * @returns Promise com array de contatos ou erro.
   */
  async getByIds(ids: string[], options?: { signal?: AbortSignal }): Promise<{ data: Contact[] | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      // Se não há IDs, retorna array vazio (evita query inválida)
      if (!ids || ids.length === 0) {
        return { data: [], error: null };
      }
      // Remove duplicatas e valores vazios
      const uniqueIds = [...new Set(ids.filter(Boolean))];
      if (uniqueIds.length === 0) {
        return { data: [], error: null };
      }

      // ARK (vistoria 19/12, rodada 2): os ids vao na URL (37 caracteres cada). Com 389 negocios a
      // Visao Geral ja montava uma URL de ~14 KB; mais algumas dezenas e o pedido estoura o limite do
      // servidor e a tela cai. Lotes de 100, em paralelo.
      const LOTE = 100;
      const lotes: string[][] = [];
      for (let i = 0; i < uniqueIds.length; i += LOTE) lotes.push(uniqueIds.slice(i, i + LOTE));
      const respostas = await Promise.all(
        lotes.map((lote) => {
          let contactsQuery = supabase
            .from('contacts')
            .select('*')
            .is('deleted_at', null);
          if (options?.signal) contactsQuery = contactsQuery.abortSignal(options.signal);
          return contactsQuery.in('id', lote);
        }),
      );
      const falha = respostas.find((r) => r.error);
      if (falha?.error) return { data: null, error: falha.error };
      const data = respostas.flatMap((r) => r.data || []);

      return { data: data.map(c => transformContact(c as DbContact)), error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * ARK (Onda 0 / 0.5): busca UM contato pelo id, direto no banco.
   * Antes, `useContact(id)` baixava os 1.000 contatos (604 KB) para achar um.
   *
   * @param id - ID do contato.
   * @returns Promise com o contato (ou null se não existir) ou erro.
   */
  async getById(id: string): Promise<{ data: Contact | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      const safeId = sanitizeUUID(id);
      if (!safeId) return { data: null, error: null };

      const { data, error } = await supabase
        .from('contacts')
        .select('*')
        .eq('id', safeId)
        .is('deleted_at', null)
        .maybeSingle();

      if (error) return { data: null, error };
      return { data: data ? transformContact(data as DbContact) : null, error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Busca todos os contatos da organização.
   *
   * @returns Promise com array de contatos ou erro.
   */
  async getAll(): Promise<{ data: Contact[] | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      // Safety limit: cap at 1000 for non-paginated access.
      // For full datasets, use getAllPaginated() with cursor pagination.
      // ARK (Onda 2): so contatos de verdade (lifecycle = 'contato').
      const { data, error } = await supabase
        .from('contacts')
        .select('*')
        .is('deleted_at', null)
        .eq('lifecycle', 'contato')
        .order('created_at', { ascending: false })
        .limit(1000);

      if (error) return { data: null, error };
      return { data: (data || []).map(c => transformContact(c as DbContact)), error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Busca contatos com paginação e filtros server-side.
   * 
   * @param pagination - Estado de paginação { pageIndex, pageSize }.
   * @param filters - Filtros opcionais (search, stage, status, dateRange).
   * @returns Promise com resposta paginada ou erro.
   * 
   * @example
   * ```typescript
   * const { data, error } = await contactsService.getAllPaginated(
   *   { pageIndex: 0, pageSize: 50 },
   *   { search: 'João', stage: 'LEAD' }
   * );
   * // data.data = Contact[]
   * // data.totalCount = 10000
   * // data.hasMore = true
   * ```
   */
  async getAllPaginated(
    pagination: PaginationState,
    filters?: ContactsServerFilters,
    options?: { signal?: AbortSignal }
  ): Promise<{ data: PaginatedResponse<Contact> | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      const { pageIndex, pageSize } = pagination;
      const from = pageIndex * pageSize;
      const to = from + pageSize - 1;

      // Build query with count (exclude soft-deleted/merged contacts)
      // ARK (Onda 1 / 1.6): 'estimated' = exato ate max_rows (1.000), estimativa do planner acima.
      // ARK (Onda 2): so contatos de verdade (lifecycle = 'contato').
      let query = supabase
        .from('contacts')
        .select('*', { count: 'estimated' })
        .is('deleted_at', null)
        .eq('lifecycle', 'contato');
      if (options?.signal) query = query.abortSignal(options.signal);

      // Apply filters
      if (filters) {
        // T007: Search filter (name OR email)
        if (filters.search && filters.search.trim()) {
          // ARK (19/12/2026): o termo entrava cru no .or() — "Silva, Ana" ou "(16) 9" quebravam
          // o filtro do PostgREST e a lista voltava com erro. E a busca nao olhava telefone nem @.
          const searchTerm = sanitizePostgrestValue(filters.search.trim());
          const digits = searchTerm.replace(/\D/g, '');
          const handle = searchTerm.replace(/^@/, '');
          const conditions = [
            `name.ilike.%${searchTerm}%`,
            `email.ilike.%${searchTerm}%`,
          ];
          if (handle) {
            conditions.push(`instagram_username.ilike.%${handle}%`, `tiktok_username.ilike.%${handle}%`);
          }
          // telefone: so quando o termo e essencialmente numero (>= 4 digitos), como na busca de conversas
          if (digits.length >= 4 && /^[\d\s+\-.]+$/.test(searchTerm)) {
            conditions.push(`phone.ilike.%${digits}%`);
            if (digits.length >= 10) conditions.push(`phone.ilike.%${digits.slice(-8)}%`);
          }
          if (searchTerm) query = query.or(conditions.join(','));
        }

        // T008: Stage filter
        if (filters.stage && filters.stage !== 'ALL') {
          query = query.eq('stage', filters.stage);
        }

        // T009 & T010: Status filter (including RISK logic)
        if (filters.status && filters.status !== 'ALL') {
          if (filters.status === 'RISK') {
            // T010: RISK = ACTIVE + lastPurchaseDate > 30 days ago
            const thirtyDaysAgo = new Date();
            thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
            query = query
              .eq('status', 'ACTIVE')
              .lt('last_purchase_date', thirtyDaysAgo.toISOString());
          } else {
            query = query.eq('status', filters.status);
          }
        }

        // T011: Date range filters
        // ARK (vistoria 19/12, rodada 3): a data ia crua ("2026-12-19" = meia-noite UTC = 18/12 as
        // 21h daqui). "Ate 19/12" deixava de fora todo mundo que entrou no dia 19.
        if (filters.dateStart) {
          query = query.gte('created_at', inicioDoDiaLocal(filters.dateStart).toISOString());
        }
        if (filters.dateEnd) {
          query = query.lte('created_at', fimDoDiaLocal(filters.dateEnd).toISOString());
        }

        // Client company filter
        if (filters.clientCompanyId) {
          query = query.eq('client_company_id', filters.clientCompanyId);
        }
      }

      // Apply pagination and ordering
      const sortColumn = filters?.sortBy || 'created_at';
      const sortAscending = filters?.sortOrder === 'asc';

      const { data, count, error } = await query
        .order(sortColumn, { ascending: sortAscending })
        // ARK (19/12/2026): desempate por id (lotes importados tem o mesmo created_at; sem isso
        // um contato podia aparecer em duas paginas e outro em nenhuma).
        .order('id', { ascending: true })
        .range(from, to);

      if (error) return { data: null, error };

      const totalCount = count ?? 0;
      const contacts = (data || []).map(c => transformContact(c as DbContact));
      const hasMore = (pageIndex + 1) * pageSize < totalCount;

      return {
        data: {
          data: contacts,
          totalCount,
          pageIndex,
          pageSize,
          hasMore,
        },
        error: null,
      };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Cria um novo contato.
   * 
   * @param contact - Dados do contato (sem id e createdAt).
   * @returns Promise com contato criado ou erro.
   */
  async create(contact: Omit<Contact, 'id' | 'createdAt'>): Promise<{ data: Contact | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      const organizationId = await getCurrentOrganizationId();
      if (!organizationId) {
        return { data: null, error: new Error('Organização não encontrada') };
      }

      // ARK (Onda 2B): porta unica de identidade. Normaliza o telefone (E.164 + 9o digito),
      // reaproveita contato existente (telefone com/sem 9, e-mail, @) em vez de duplicar, soma
      // tags e carimba origem:manual. Os demais campos do formulario entram no update abaixo.
      const { data: identity, error: identityError } = await supabase.rpc('upsert_contact_identity', {
        p_organization_id: organizationId,
        p_name: contact.name,
        p_phone: sanitizeText(contact.phone),
        p_email: sanitizeText(contact.email),
        p_instagram_username: sanitizeText(contact.instagramUsername),
        p_tiktok_username: sanitizeText(contact.tiktokUsername),
        p_source: sanitizeText(contact.source),
        p_channel: 'manual',
        p_tags: contact.tags && contact.tags.length > 0 ? contact.tags : null,
        p_lifecycle: 'contato',
        p_avatar: sanitizeText(contact.avatar),
      });
      if (identityError) return { data: null, error: identityError };
      const contactId = (identity as { contact_id?: string } | null)?.contact_id;
      if (!contactId) return { data: null, error: new Error('Contato não criado') };
      // ARK (vistoria 19/12, rodada 3): quando a porta de identidade REAPROVEITA um contato
      // (mesmo telefone ou e-mail), o padrao LEAD/ACTIVE do formulario rebaixava quem ja era
      // cliente. Etapa e status padrao so valem para contato criado agora.
      const foiCriado = (identity as { created?: boolean } | null)?.created !== false;

      const extras: Record<string, unknown> = {
        role: sanitizeText(contact.role),
        client_company_id: sanitizeUUID(contact.clientCompanyId || contact.companyId),
        notes: sanitizeText(contact.notes),
        status: foiCriado ? (contact.status || 'ACTIVE') : undefined,
        stage: foiCriado ? (contact.stage || 'LEAD') : undefined,
        birth_date: sanitizeText(contact.birthDate),
        last_interaction: sanitizeText(contact.lastInteraction),
        last_purchase_date: sanitizeText(contact.lastPurchaseDate),
        updated_at: new Date().toISOString(),
      };
      if (contact.totalValue !== undefined) extras.total_value = sanitizeNumber(contact.totalValue, 0);
      // nao apaga o que o contato ja tinha quando o formulario veio vazio
      for (const k of Object.keys(extras)) if (extras[k] === null || extras[k] === undefined) delete extras[k];

      const { data, error } = await supabase
        .from('contacts')
        .update(extras)
        .eq('id', contactId)
        .select()
        .single();

      if (error) return { data: null, error };

      return { data: transformContact(data as DbContact), error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Atualiza um contato existente.
   * 
   * @param id - ID do contato a ser atualizado.
   * @param updates - Campos a serem atualizados.
   * @returns Promise com erro, se houver.
   */
  async update(id: string, updates: Partial<Contact>): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      const dbUpdates = transformContactToDb(updates);
      dbUpdates.updated_at = new Date().toISOString();

      const { error } = await supabase
        .from('contacts')
        .update(dbUpdates)
        .eq('id', id);

      return { error };
    } catch (e) {
      return { error: e as Error };
    }
  },

  /**
   * Exclui um contato.
   * 
   * @param id - ID do contato a ser excluído.
   * @returns Promise com erro, se houver.
   */
  async delete(id: string): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      const travaFusao = await motivoQueImpedeExcluir(id);
      if (travaFusao) return { error: new Error(travaFusao) };
      // UX: ao excluir contato, também removemos atividades "contact-only"
      // (FK em activities.contact_id é SET NULL, então deletamos explicitamente
      // para evitar tarefas órfãs aparecerem no Inbox/Focus.)
      const { error: activitiesError } = await supabase
        .from('activities')
        .delete()
        .eq('contact_id', id);
      if (activitiesError) return { error: activitiesError };

      const { error } = await supabase
        .from('contacts')
        .delete()
        .eq('id', id);

      return { error };
    } catch (e) {
      return { error: e as Error };
    }
  },

  /**
   * Verifica se o contato tem deals associados.
   * 
   * @param contactId - ID do contato.
   * @returns Promise com informações sobre os deals associados.
   */
  async hasDeals(contactId: string): Promise<{ hasDeals: boolean; dealCount: number; deals: Array<{ id: string; title: string }>; error: Error | null }> {
    try {
      if (!supabase) {
        return {
          hasDeals: false,
          dealCount: 0,
          deals: [],
          error: new Error('Supabase não configurado'),
        };
      }
      const { data, count, error } = await supabase
        .from('deals')
        .select('id, title', { count: 'exact' })
        .eq('contact_id', contactId);

      if (error) return { hasDeals: false, dealCount: 0, deals: [], error };
      const deals = (data || []).map(d => ({ id: d.id, title: d.title }));
      return { hasDeals: (count || 0) > 0, dealCount: count || 0, deals, error: null };
    } catch (e) {
      return { hasDeals: false, dealCount: 0, deals: [], error: e as Error };
    }
  },

  /**
   * Exclui contato e todos os deals associados (cascade).
   * 
   * @param contactId - ID do contato.
   * @returns Promise com erro, se houver.
   */
  async deleteWithDeals(contactId: string): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      const travaFusao = await motivoQueImpedeExcluir(contactId);
      if (travaFusao) return { error: new Error(travaFusao) };
      // First delete all deals for this contact
      const { error: dealsError } = await supabase
        .from('deals')
        .delete()
        .eq('contact_id', contactId);

      if (dealsError) return { error: dealsError };

      // Then delete the contact
      const { error: contactError } = await supabase
        .from('contacts')
        .delete()
        .eq('id', contactId);

      return { error: contactError };
    } catch (e) {
      return { error: e as Error };
    }
  },
};

/**
 * Serviço de empresas CRM do Supabase.
 * 
 * Fornece operações CRUD para a tabela `crm_companies`.
 * Empresas CRM são as empresas dos clientes, não o tenant.
 * 
 * @example
 * ```typescript
 * const { data, error } = await companiesService.getAll();
 * ```
 */
export const companiesService = {
  /**
   * Busca empresas por uma lista de IDs.
   * Otimizado para buscar apenas as empresas necessárias.
   *
   * @param ids - Array de IDs de empresas a buscar.
   * @param options - Opções adicionais, incluindo AbortSignal para cancelar a request.
   * @returns Promise com array de empresas ou erro.
   */
  async getByIds(ids: string[], options?: { signal?: AbortSignal }): Promise<{ data: CRMCompany[] | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      // Se não há IDs, retorna array vazio
      if (!ids || ids.length === 0) {
        return { data: [], error: null };
      }
      // Remove duplicatas e valores vazios
      const uniqueIds = [...new Set(ids.filter(Boolean))];
      if (uniqueIds.length === 0) {
        return { data: [], error: null };
      }

      let companiesQuery = supabase
        .from('crm_companies')
        .select('*');
      if (options?.signal) companiesQuery = companiesQuery.abortSignal(options.signal);
      const { data, error } = await companiesQuery.in('id', uniqueIds);

      if (error) return { data: null, error };
      return { data: (data || []).map(c => transformCRMCompany(c as DbCRMCompany)), error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Busca todas as empresas CRM da organização.
   *
   * @returns Promise com array de empresas ou erro.
   */
  async getAll(): Promise<{ data: CRMCompany[] | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      // Safety limit: cap at 1000 for non-paginated access
      const { data, error } = await supabase
        .from('crm_companies')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(1000);

      if (error) return { data: null, error };
      return { data: (data || []).map(c => transformCRMCompany(c as DbCRMCompany)), error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Cria uma nova empresa CRM.
   * 
   * @param company - Dados da empresa.
   * @returns Promise com empresa criada ou erro.
   */
  async create(company: Omit<CRMCompany, 'id' | 'createdAt' | 'updatedAt'>): Promise<{ data: CRMCompany | null; error: Error | null }> {
    try {
      if (!supabase) {
        return { data: null, error: new Error('Supabase não configurado') };
      }
      const organizationId = await getCurrentOrganizationId();
      const insertData = {
        name: company.name,
        industry: sanitizeText(company.industry),
        website: sanitizeText(company.website),
        ...(organizationId ? { organization_id: organizationId } : {}),
      };

      const { data, error } = await supabase
        .from('crm_companies')
        .insert(insertData)
        .select()
        .single();

      if (error) return { data: null, error };
      return { data: transformCRMCompany(data as DbCRMCompany), error: null };
    } catch (e) {
      return { data: null, error: e as Error };
    }
  },

  /**
   * Atualiza uma empresa CRM existente.
   * 
   * @param id - ID da empresa.
   * @param updates - Campos a serem atualizados.
   * @returns Promise com erro, se houver.
   */
  async update(id: string, updates: Partial<CRMCompany>): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }
      const dbUpdates: Partial<DbCRMCompany> = {};
      if (updates.name !== undefined) dbUpdates.name = updates.name;
      if (updates.industry !== undefined) dbUpdates.industry = updates.industry || null;
      if (updates.website !== undefined) dbUpdates.website = updates.website || null;
      dbUpdates.updated_at = new Date().toISOString();

      const { error } = await supabase
        .from('crm_companies')
        .update(dbUpdates)
        .eq('id', id);

      return { error };
    } catch (e) {
      return { error: e as Error };
    }
  },

  /**
   * Exclui uma empresa CRM.
   * 
   * @param id - ID da empresa.
   * @returns Promise com erro, se houver.
   */
  async delete(id: string): Promise<{ error: Error | null }> {
    try {
      if (!supabase) {
        return { error: new Error('Supabase não configurado') };
      }

      // Primeiro, remove vínculo para evitar erro de FK.
      const { error: contactsUpdateError } = await supabase
        .from('contacts')
        .update({ client_company_id: null })
        .eq('client_company_id', id);
      if (contactsUpdateError) return { error: contactsUpdateError };

      const { error: dealsUpdateError } = await supabase
        .from('deals')
        .update({ client_company_id: null })
        .eq('client_company_id', id);
      if (dealsUpdateError) return { error: dealsUpdateError };

      const { error } = await supabase
        .from('crm_companies')
        .delete()
        .eq('id', id);

      return { error };
    } catch (e) {
      return { error: e as Error };
    }
  },
};

/**
 * ARK (vistoria 19/12, rodada 3): contato que ja recebeu uma FUSAO nao pode ser apagado — o banco
 * recusa (o historico da fusao aponta para ele). O problema: a exclusao apagava ANTES os negocios
 * (ou as atividades) e so depois falhava no contato, entao os negocios sumiam e o contato ficava.
 * Esta conferencia roda antes de apagar qualquer coisa.
 */
async function motivoQueImpedeExcluir(idRecebido: string): Promise<string | null> {
  if (!supabase) return null;
  const contactId = sanitizeUUID(idRecebido);
  if (!contactId) return null;
  const aviso =
    'Este contato já recebeu a fusão de outro contato e não pode ser excluído por aqui. ' +
    'Nada foi apagado. Se precisar mesmo remover, fale com o administrador.';
  const { data: origens } = await supabase
    .from('contacts')
    .select('id')
    .eq('merged_into_id', contactId)
    .limit(1);
  if (origens && origens.length > 0) return aviso;
  const { data: registros } = await supabase
    .from('contact_merge_log')
    .select('id')
    .or(`target_contact_id.eq.${contactId},source_contact_id.eq.${contactId}`)
    .limit(1);
  if (registros && registros.length > 0) return aviso;
  return null;
}
