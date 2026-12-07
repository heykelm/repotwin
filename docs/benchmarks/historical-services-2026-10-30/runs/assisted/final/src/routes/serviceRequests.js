import { randomBytes, createHash } from 'node:crypto';
import pg from 'pg';
import { db } from '../config/database.js';
import { authenticate, requireRole, resolveUserRoleForAuth } from '../middleware/auth.js';
import { getDbClient, releaseDbClient } from '../utils/db.js';
import { validateNewRequest, TradeMismatchError, assertProposalAllowed, agreementStatus, canAcceptProposal, canProposeWorks } from '../services/serviceRequestRules.js';
import { normalizeServiceTrade, TRADE_SPECIALTIES } from '../constants/serviceTrades.js';
import sharp from 'sharp';
import { eligibleProfessionalSql, beforeAgreement, canReadConversation, canWriteConversation } from '../services/serviceRequestAccess.js';
import { enqueueEmailDelivery, processNotificationOutbox } from '../services/notificationOutbox.js';
import {
  notifyNewServiceRequest,
  notifyServiceRequestActivity,
  notifyProposalRefused,
  notifyAgreementAndSuperseded,
  notifyRequestCancelled,
  resetServiceRequestInboxUnread,
} from '../services/serviceRequestNotifications.js';
import { artisanServiceRequestDepartment, serviceRequestDepartment, serviceRequestRegionDepartments, serviceRequestDepartmentSql } from '../services/serviceRequestGeography.js';
import { normalizeFlashQuote } from '../services/flashQuote.js';
import { getArtisanReputation } from '../services/artisanReputation.service.js';
import { recordQuotaWindowObservation, checkQuotaUsage } from '../services/quotaTelemetry.service.js';
import { summarizeClientNeed } from '../services/aiNeedSummarizer.service.js';

async function checkIsAdmin(user, log) {
  if (!user) return false;
  const userRole = (await resolveUserRoleForAuth(user, log))?.toLowerCase();
  return userRole === 'admin';
}

const hash = token => createHash('sha256').update(token).digest('hex');
const fail = (reply, code, message) => reply.code(code).send({ error: message });
const validId = value => /^\d+$/.test(String(value || ''));
const quoteDetailFields = {
  client: ['name', 'phone', 'address', 'company_name', 'siret', 'email'],
  issuer: ['company_name', 'siret', 'phone', 'email', 'address'],
};
function quoteDetails(value, kind) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(quoteDetailFields[kind].map(key => [key, String(value[key] || '').trim().slice(0, 300)]));
}
function quoteDraftInput(body) {
  if (!body || typeof body !== 'object') throw new RequestError(400, 'Brouillon invalide.');
  let document;
  try {
    const pricedByArtisan = body.document?.source === 'artisan_unit_price' &&
      body.document?.items?.some(item => item?.category === 'service');
    const incomingSource = body.document?.source;
    const resolvedSource = pricedByArtisan
      ? 'artisan_unit_price'
      : (incomingSource === 'vocalia_call' || incomingSource === 'heuristic_fallback')
        ? incomingSource
        : 'artisan';
    document = normalizeFlashQuote(body.document, {
      source: resolvedSource,
      sourceCallId: body.document?.source_call_id,
    });
  }
  catch (error) { throw new RequestError(400, error.message); }
  return { document, client: quoteDetails(body.client, 'client'), issuer: quoteDetails(body.issuer, 'issuer') };
}
async function assertQuoteReady(quote, request = null, client = db, options = {}) {
  const issuer = quote.issuer_details;
  if (!issuer.company_name?.trim() || !issuer.address?.trim() || !/^\d{14}$/.test(String(issuer.siret || '').replace(/\s/g, '')) ||
      !quote.document.items?.length) {
    throw new RequestError(400, 'Complétez entreprise, SIRET et adresse avant envoi.');
  }
  if (Math.round(Number(quote.document.total_ttc) * 100) > 2147483647) {
    throw new RequestError(400, 'Montant du devis trop élevé.');
  }
  if (Array.isArray(quote.document?.uncertainty_flags) && quote.document.uncertainty_flags.length > 0) {
    if (options.acknowledgedUncertainties !== true) {
      throw new RequestError(400, 'Acquittez ou corrigez les points de vigilance signalés avant envoi.');
    }
  }
  if (request?.creator_kind === 'artisan') {
    if (!request.creator_user_id) {
      throw new RequestError(400, 'Donneur d’ordre introuvable.');
    }
    const creatorRes = await client.query(`
      SELECT a.company_name, a.siret, a.phone, u.email,
             a.location->>'address' AS address
      FROM artisans a
      LEFT JOIN auth.users u ON u.id = a.user_id
      WHERE a.user_id = $1 LIMIT 1
    `, [request.creator_user_id]);

    const creatorArtisan = creatorRes.rows[0];
    const expectedCompany = creatorArtisan?.company_name?.trim();
    const expectedSiret = String(creatorArtisan?.siret || '').replace(/\s/g, '');

    // Le devis est une proposition commerciale d'alignement, non bloquante sur le SIRET du donneur d'ordre
    const resolvedCompany = expectedCompany || quote.client_details?.company_name || request.contact_name || 'Client Pro';
    const resolvedSiret = (/^\d{14}$/.test(expectedSiret)) ? expectedSiret : (quote.client_details?.siret || null);

    return {
      company_name: resolvedCompany,
      siret: resolvedSiret,
      email: creatorArtisan?.email || quote.client_details?.email || request.contact_email || null,
      phone: creatorArtisan?.phone || quote.client_details?.phone || request.contact_phone || null,
      address: creatorArtisan?.address || quote.client_details?.address || request.address || null,
    };
  }
  return null;
}
class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const run = handler => async (req, reply) => {
  try { return await handler(req, reply); }
  catch (error) {
    if (error instanceof RequestError) return fail(reply, error.status, error.message);
    req.log.error(error); return fail(reply, 500, 'Action impossible.');
  }
};
// The legacy DB helper returns a shared Client outside serverless mode. A dedicated
// pool keeps each agreement/proposal transaction isolated under concurrent requests.
const txDb = db instanceof pg.Client ? new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 }) : db;

async function transaction(work) {
  const client = await getDbClient(txDb);
  try {
    await client.query('BEGIN');
    const value = await work(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    releaseDbClient(txDb, client);
  }
}

async function professional(userId, trade, client = db) {
  if (!userId || !trade) return false;
  const found = await client.query(`SELECT 1 FROM artisans d WHERE d.user_id=$1 AND ${eligibleProfessionalSql('d', '$2')} LIMIT 1`, [userId, trade]);
  return found.rowCount > 0;
}

async function canDiscoverRequest(userId, request, client = db) {
  if (!userId || !beforeAgreement(request) || !request.trade || request.creator_user_id === userId) return false;
  if (request.contact_email) {
    const userEmailRes = await client.query('SELECT email FROM auth.users WHERE id=$1', [userId]);
    if (userEmailRes.rowCount && userEmailRes.rows[0].email && userEmailRes.rows[0].email.toLowerCase() === request.contact_email.toLowerCase()) {
      return false;
    }
  }
  const department = serviceRequestDepartment(request.address);
  if (!department) return false;
  const found = await client.query(`SELECT location FROM artisans d WHERE d.user_id=$1 AND ${eligibleProfessionalSql('d', '$2')} LIMIT 1`,
    [userId, request.trade]);
  if (!found.rowCount) return false;
  const artisanDepartment = artisanServiceRequestDepartment(found.rows[0].location);
  return serviceRequestRegionDepartments(artisanDepartment).includes(department);
}

async function canPrepareQuote(userId, request, client = db) {
  if (request.creator_user_id === userId) return false;
  const isAdmin = await checkIsAdmin({ id: userId });
  const isAssigned = request.assigned_artisan_id === userId;
  if (!canProposeWorks(request) || (!isAdmin && !isAssigned && !await professional(userId, request.trade, client))) return false;
  if (request.contact_email) {
    const userEmailRes = await client.query('SELECT email FROM auth.users WHERE id=$1', [userId]);
    if (userEmailRes.rowCount && userEmailRes.rows[0].email && userEmailRes.rows[0].email.toLowerCase() === request.contact_email.toLowerCase()) {
      return false;
    }
  }
  if (isAdmin || isAssigned) return true;
  if (await canDiscoverRequest(userId, request, client)) return true;
  const participant = await client.query('SELECT 1 FROM service_request_conversations WHERE request_id=$1 AND candidate_user_id=$2',
    [request.id, userId]);
  return participant.rowCount > 0 && beforeAgreement(request);
}

async function loadRequest(id, client = db, lock = false) {
  if (!validId(id)) return null;
  const result = await client.query(`SELECT * FROM service_requests WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  return result.rows[0] || null;
}

async function actorFor(request, actor, client = db) {
  let isRequester = Boolean(
    (actor.token && hash(actor.token) === request.public_token_hash && request.creator_kind !== 'artisan') ||
    (actor.userId && request.creator_user_id === actor.userId)
  );
  if (!isRequester && actor.userId && !request.creator_user_id && request.contact_email && request.creator_kind !== 'artisan') {
    try {
      const emailRes = await client.query('SELECT email FROM auth.users WHERE id=$1', [actor.userId]);
      if (emailRes.rowCount && emailRes.rows[0].email && emailRes.rows[0].email.toLowerCase() === request.contact_email.toLowerCase()) {
        isRequester = true;
      }
    } catch (_) {}
  }
  return { ...actor, requester: isRequester };
}

async function ensureConversation(request, candidateId, client, isAdmin = false) {
  const isAssigned = request.assigned_artisan_id === candidateId;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(candidateId || '')) || candidateId === request.creator_user_id ||
      (!beforeAgreement(request) && !isAssigned) ||
      (!isAdmin && !isAssigned && !await professional(candidateId, request.trade, client))) throw new RequestError(403, 'Candidat non autorisé.');
  const existing = await client.query('SELECT id FROM service_request_conversations WHERE request_id=$1 AND candidate_user_id=$2',
    [request.id, candidateId]);
  if (!existing.rowCount && !isAdmin && !isAssigned && !await canDiscoverRequest(candidateId, request, client)) throw new RequestError(403, 'Candidat hors secteur.');
  const conversation = (await client.query(`INSERT INTO service_request_conversations(request_id,candidate_user_id)
    VALUES($1,$2) ON CONFLICT(request_id,candidate_user_id) DO UPDATE SET candidate_user_id=EXCLUDED.candidate_user_id
    RETURNING *`, [request.id, candidateId])).rows[0];
  if (!existing.rowCount) {
    await client.query('UPDATE service_requests SET updated_at=now() WHERE id=$1', [request.id]);
  }
  return conversation;
}

async function conversationAccess(request, conversationId, actor, client = db, write = false) {
  if (!validId(conversationId)) throw new RequestError(400, 'Choisissez une conversation privée (conversation_id requis).');
  const conversation = (await client.query('SELECT * FROM service_request_conversations WHERE id=$1 AND request_id=$2',
    [conversationId, request.id])).rows[0];
  const normalized = await actorFor(request, actor, client);
  if (!canReadConversation(request, conversation, normalized)) throw new RequestError(404, 'Conversation introuvable.');
  if (write && !canWriteConversation(request, conversation, normalized)) throw new RequestError(409, 'Conversation en lecture seule.');
  const isParticipant = Boolean(actor.userId && (conversation.candidate_user_id === actor.userId || request.assigned_artisan_id === actor.userId));
  if (write && !normalized.requester && !normalized.admin && !isParticipant && !await professional(actor.userId, request.trade, client)) {
    throw new RequestError(403, 'Professionnel non autorisé.');
  }
  return { conversation, actor: normalized };
}

async function dossier(id, rawActor, client = db) {
  const request = await loadRequest(id, client);
  if (!request) return null;
  const actor = await actorFor(request, rawActor, client);
  const conversations = (await client.query(`SELECT c.*, 
    COALESCE(
      NULLIF(trim(a.company_name),''),
      NULLIF(trim(concat_ws(' ', u.raw_user_meta_data->>'first_name', u.raw_user_meta_data->>'last_name')), ''),
      u.raw_user_meta_data->>'full_name',
      u.raw_user_meta_data->>'name',
      'Artisan'
    ) AS candidate_label,
    NULLIF(trim(a.company_name),'') AS candidate_company_name,
    COALESCE(
      NULLIF(trim(concat_ws(' ', u.raw_user_meta_data->>'first_name', u.raw_user_meta_data->>'last_name')), ''),
      u.raw_user_meta_data->>'full_name',
      u.raw_user_meta_data->>'name'
    ) AS candidate_name,
    a.service_trade AS candidate_trade,
    a.siret AS candidate_siret,
    a.verification_status AS candidate_verification_status,
    a.location->>'city' AS candidate_city
    FROM service_request_conversations c 
    LEFT JOIN artisans a ON a.user_id=c.candidate_user_id
    LEFT JOIN auth.users u ON u.id=c.candidate_user_id
    WHERE c.request_id=$1
    AND ($2::boolean OR c.candidate_user_id=$3) ORDER BY c.id`, [id, actor.requester || Boolean(actor.admin), actor.userId || null])).rows;
  const eligible = await canDiscoverRequest(actor.userId, request, client);
  const selected = Boolean(actor.userId && request.assigned_artisan_id === actor.userId);
  const existingParticipant = Boolean(actor.userId && conversations.length > 0);
  if (!actor.requester && !actor.admin && !eligible && !selected && !existingParticipant) return null;
  const full = actor.requester || Boolean(actor.admin);
  const ids = conversations.map(c => c.id);
  const proposals = await client.query(`SELECT p.id,p.kind,p.version,p.scope,p.amount_cents,p.state,p.author_user_id,p.created_at,p.accepted_at,p.quote_snapshot,c.id AS conversation_id,
    COALESCE(
      NULLIF(trim(a.company_name),''),
      NULLIF(trim(concat_ws(' ', u.raw_user_meta_data->>'first_name', u.raw_user_meta_data->>'last_name')), ''),
      u.raw_user_meta_data->>'full_name',
      u.raw_user_meta_data->>'name',
      'Artisan'
    ) AS author_label,
    NULLIF(trim(a.company_name),'') AS author_company_name,
    COALESCE(
      NULLIF(trim(concat_ws(' ', u.raw_user_meta_data->>'first_name', u.raw_user_meta_data->>'last_name')), ''),
      u.raw_user_meta_data->>'full_name',
      u.raw_user_meta_data->>'name'
    ) AS author_name,
    a.service_trade AS author_trade,
    a.siret AS author_siret,
    a.verification_status AS author_verification_status,
    a.location->>'city' AS author_city,
    a.insurance_notice AS author_insurance_notice
    FROM service_request_proposals p
    LEFT JOIN service_request_conversations c ON c.request_id=p.request_id AND c.candidate_user_id=p.author_user_id
    LEFT JOIN artisans a ON a.user_id=p.author_user_id
    LEFT JOIN auth.users u ON u.id=p.author_user_id
    WHERE p.request_id=$1 AND ($2::boolean OR p.author_user_id=$3) ORDER BY p.id`, [id, full, actor.userId || null]);
  const messages = await client.query(`SELECT id,conversation_id,sender_role,sender_user_id,body,created_at,read_at
    FROM service_request_messages WHERE request_id=$1 AND conversation_id=ANY($2::bigint[]) ORDER BY id`, [id, ids]);
  const legacy = full ? await client.query(`SELECT id,sender_role,sender_user_id,body,created_at FROM service_request_messages
    WHERE request_id=$1 AND conversation_id IS NULL ORDER BY id`, [id]) : { rows: [] };
  const photos = await client.query(`SELECT p.id,p.conversation_id,p.mime_type,p.sender_role,p.sender_user_id,p.created_at,
    ARRAY(SELECT s.conversation_id FROM service_request_photo_shares s WHERE s.photo_id=p.id AND s.conversation_id=ANY($3::bigint[])) AS shared_conversation_ids
    FROM service_request_photos p WHERE p.request_id=$1 AND ($2::boolean OR p.conversation_id=ANY($3::bigint[])
      OR EXISTS(SELECT 1 FROM service_request_photo_shares s WHERE s.photo_id=p.id AND s.conversation_id=ANY($3::bigint[]))) ORDER BY p.id`, [id, full, ids]);
  const mine = item => ({ ...item, is_mine: item.sender_role === 'requester' ? actor.requester :
    Boolean(actor.userId && item.sender_user_id === actor.userId) });
  const { public_token, public_token_hash, claimed_token_hash, ...safe } = request;
  if (!full && !selected) {
    safe.location_hint = String(request.address).includes(',') ? String(request.address).split(',').pop()?.trim() || null : null;
    for (const key of ['address','contact_name','contact_phone','contact_email','access_details','diagnosis','visit_at','works_at','visit_proposed_at','works_proposed_at']) delete safe[key];
  }
  if (request.creator_kind === 'artisan' && request.creator_user_id) {
    const creatorArtisan = await client.query(`
      SELECT a.company_name, a.siret, a.phone, u.email
      FROM artisans a
      LEFT JOIN auth.users u ON u.id = a.user_id
      WHERE a.user_id = $1 LIMIT 1
    `, [request.creator_user_id]);
    if (creatorArtisan.rowCount) {
      safe.creator_company_name = creatorArtisan.rows[0].company_name || null;
      safe.creator_siret = creatorArtisan.rows[0].siret || null;
      if (full || selected) {
        safe.creator_email = creatorArtisan.rows[0].email || null;
        safe.creator_phone = creatorArtisan.rows[0].phone || null;
      }
    }
  }

  // Informations de contact direct et réassurance de l'artisan assigné (pour le client et admin)
  if (request.assigned_artisan_id) {
    const assignedArtisanRes = await client.query(`
      SELECT a.company_name, a.phone, a.siret, a.verification_status, a.insurance_notice,
             a.location->>'city' as city, a.completed_interventions
      FROM artisans a
      WHERE a.user_id = $1 LIMIT 1
    `, [request.assigned_artisan_id]);
    if (assignedArtisanRes.rowCount) {
      const art = assignedArtisanRes.rows[0];
      let reputation = null;
      try {
        reputation = await getArtisanReputation(request.assigned_artisan_id);
      } catch (_) {}
      safe.assigned_artisan = {
        company_name: art.company_name || 'Artisan Partenaire',
        phone: art.phone || null,
        siret: art.siret || null,
        city: art.city || null,
        is_verified: art.verification_status === 'verified' || Boolean(art.siret),
        has_insurance: Boolean(art.insurance_notice || art.verification_status === 'verified'),
        reputation,
      };
    }
  }

  // Synthese IA persistee (lecture strictement passive, aucun appel externe lors d'un GET)
  safe.ai_summary = safe.ai_summary || null;

  // Enrichir les propositions avec la réputation et badges de l'artisan
  const enrichedProposals = await Promise.all(
    proposals.rows.map(async (p) => {
      let reputation = null;
      if (p.author_user_id) {
        try {
          reputation = await getArtisanReputation(p.author_user_id);
        } catch (_) {}
      }
      return {
        ...p,
        amount: p.amount_cents != null ? Number((p.amount_cents / 100).toFixed(2)) : null,
        author_company: p.author_label,
        author_city: p.author_city || null,
        is_verified: p.author_verification_status === 'verified' || Boolean(p.author_siret),
        has_insurance: Boolean(p.author_insurance_notice || p.author_verification_status === 'verified'),
        artisan_reputation: reputation,
      };
    })
  );

  // Vérifier si un avis a déjà été laissé
  const reviewRes = await client.query(
    `SELECT id, rating, quality_rating, punctuality_rating, cleanliness_rating, comment, created_at
     FROM service_request_reviews WHERE request_id = $1 LIMIT 1`,
    [id]
  );

  // Enrichir les conversations avec la réputation du candidat
  const enrichedConversations = await Promise.all(
    conversations.map(async (c) => {
      let reputation = null;
      if (c.candidate_user_id) {
        try {
          reputation = await getArtisanReputation(c.candidate_user_id);
        } catch (_) {}
      }
      return {
        ...c,
        candidate_city: c.candidate_city || null,
        is_verified: c.candidate_verification_status === 'verified' || Boolean(c.candidate_siret),
        artisan_reputation: reputation,
        read_only: !canWriteConversation(request, c, actor) || (!full && !eligible && !selected && !existingParticipant)
      };
    })
  );

  // Vérifier si une facture a déjà été émise pour cette intervention
  let issuedInvoice = null;
  try {
    const invRes = await client.query(`
      SELECT i.id, i.invoice_number, i.issued_at, i.snapshot, i.source_proposal_id
      FROM artisan_invoices i
      LEFT JOIN service_request_proposals p ON p.id = i.source_proposal_id
      WHERE (p.request_id = $1 
             OR i.snapshot->>'service_request_id' = $1::text 
             OR i.snapshot->'document'->>'title' LIKE '%#' || $1 || ' %' 
             OR i.snapshot->'document'->>'title' LIKE '%#' || $1
             OR i.snapshot->'document'->>'title' LIKE '%#' || (1000 + $1::int)::text || ' %'
             OR i.snapshot->'document'->>'title' LIKE '%#' || (1000 + $1::int)::text)
        AND ($2::uuid IS NULL OR i.artisan_user_id = $2 OR $3::boolean)
      ORDER BY i.issued_at DESC LIMIT 1
    `, [id, actor.userId || null, Boolean(actor.requester || actor.admin)]);
    if (invRes.rowCount) {
      const row = invRes.rows[0];
      issuedInvoice = {
        id: row.id,
        invoice_number: row.invoice_number,
        issued_at: row.issued_at,
        snapshot: row.snapshot,
        total_ttc: row.snapshot?.document?.total_ttc ?? null,
        total_ht: row.snapshot?.document?.total_ht ?? null,
      };
    }
  } catch (_) {}

  return {
    request: safe,
    conversations: enrichedConversations,
    proposals: enrichedProposals,
    messages: messages.rows.map(mine),
    photos: photos.rows.map(mine),
    legacy_messages: legacy.rows.map(m => ({ ...m, is_mine: false, author_label: 'Historique — auteur non vérifié' })),
    review: reviewRes.rows[0] || null,
    issued_invoice: issuedInvoice,
  };
}

function checkProClientIdentification(req, reply) {
  const platform = req.headers['x-app-platform'];
  const version = req.headers['x-app-version'];
  if (platform === 'web') {
    return true;
  }
  if (platform === 'flutter') {
    if (!version) {
      return fail(reply, 426, 'Mise à jour requise : version 1.1.5 ou supérieure nécessaire.');
    }
    const [major, minor, patch] = String(version).split('.').map(n => parseInt(n, 10) || 0);
    if (major < 1 || (major === 1 && minor < 1) || (major === 1 && minor === 1 && patch < 5)) {
      return fail(reply, 426, 'Mise à jour requise : veuillez installer la version 1.1.5 ou supérieure pour publier un chantier pro.');
    }
    return true;
  }
  return fail(reply, 426, 'Mise à jour requise : application non identifiée ou obsolète. Version mobile 1.1.5 ou accès web requis pour publier un chantier pro.');
}

async function create(body, creatorUserId, creatorKind, reply) {
  let data;
  try { data = validateNewRequest(body); } catch (error) {
    if (error instanceof TradeMismatchError) {
      return reply.code(422).send({ error: error.message, code: error.code,
        candidate_trades: error.candidateTrades, suggested_trade: error.candidateTrades.length === 1 ? error.candidateTrades[0] : null });
    }
    return fail(reply, 400, error.message);
  }

  // Si le créateur est un compte connecté et fait une demande pour lui-même (ou n'a pas spécifié d'email)
  // on rattache systématiquement l'email authentifié du compte pour éviter tout conflit ou doublon
  if (creatorUserId && (!data.contact_email || data.beneficiary_kind === 'self')) {
    try {
      const userRes = await db.query('SELECT email FROM users WHERE id = $1', [creatorUserId]);
      if (userRes.rows.length && userRes.rows[0].email) {
        data.contact_email = userRes.rows[0].email.trim();
      }
    } catch (e) {
      console.warn('[serviceRequests:create] Could not retrieve creator user email:', e?.message);
    }
  }

  const isArtisan = creatorKind === 'artisan';
  const token = isArtisan ? null : randomBytes(32).toString('base64url');
  const tokenHash = token ? hash(token) : null;
  const mandate = data.beneficiary_kind === 'other' && body.creator_has_mandate === true;
  const result = await db.query(`INSERT INTO service_requests
    (public_token, public_token_hash, creator_user_id, creator_kind, beneficiary_kind, creator_has_mandate, need,
     trade, specialty, timing, availability, address, access_details, contact_name, contact_phone,
     contact_email, status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
    RETURNING id, status`, [token, tokenHash, creatorUserId, creatorKind, data.beneficiary_kind, mandate,
    data.need, data.trade, data.specialty, data.timing, data.availability, data.address,
    data.access_details, data.contact_name, data.contact_phone, data.contact_email, data.status]);
  const createdId = result.rows[0].id;
  const createdStatus = result.rows[0].status;

  if (data.contact_email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.contact_email)) {
    const frontendUrl = (process.env.FRONTEND_URL || 'https://services.nicehub.app').replace(/\/$/, '');
    const trackUrl = token ? `${frontendUrl}/demande/${token}` : `${frontendUrl}/intervention/${createdId}`;
    try {
      const nameParts = (data.contact_name || '').trim().split(/\s+/);
      const clientFirstName = nameParts[0] || 'Client';
      const clientLastName = nameParts.slice(1).join(' ') || null;

      await enqueueEmailDelivery(db, {
        to: data.contact_email,
        template: 'client-request-confirmed',
        eventKey: `service-request-created:${createdId}`,
        data: {
          clientFirstName,
          clientLastName,
          pickup: data.address,
          symptomLabel: data.need,
          trade: data.trade,
          urgencyType: data.timing,
          datetime: new Date().toISOString(),
          trackUrl,
          shortCode: `#${createdId}`,
        },
      });
      console.log(`[serviceRequests:create] ✅ Confirmation email queued for request #${createdId} to ${data.contact_email}`);
      processNotificationOutbox({ limit: 10 }).catch(err => {
        console.warn('[serviceRequests:create] Outbox processing warning:', err.message);
      });
    } catch (err) {
      console.warn(`[serviceRequests:create] ⚠️ Failed to enqueue confirmation email for request #${createdId}:`, err.message);
    }
  }

  // Generation asynchrone et persistance de la synthese IA lors de la creation
  if (data.need) {
    summarizeClientNeed(data.need, data.trade || '', data.address || '')
      .then(summary => {
        if (summary) {
          db.query('UPDATE service_requests SET ai_summary = $1 WHERE id = $2', [JSON.stringify(summary), createdId])
            .catch(err => console.warn('[serviceRequests:create] Failed to persist ai_summary:', err.message));
        }
      })
      .catch(err => console.warn('[serviceRequests:create] ai_summary generation warning:', err.message));
  }

  // Si le statut est open (immédiat ou après création), notifier artisans du métier & admins
  if (createdStatus === 'open') {
    notifyNewServiceRequest(db, {
      id: createdId,
      trade: data.trade,
      specialty: data.specialty,
      need: data.need,
      address: data.address,
      contact_name: data.contact_name,
      creator_user_id: creatorUserId,
      contact_email: data.contact_email,
      timing: data.timing,
    }).catch(err => {
      console.warn('[serviceRequests:create] Notification dispatch error:', err.message);
    });
  }

  const responsePayload = {
    id: createdId,
    status: createdStatus,
  };
  if (token) {
    responsePayload.tracking_token = token;
  }
  return reply.code(201).send(responsePayload);
}

export async function serviceRequestRoutes(fastify) {
  fastify.addHook('onRequest', async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Referrer-Policy', 'no-referrer');
  });
  fastify.post('/public/service-requests', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (req, reply) => create(req.body || {}, null, 'client', reply));

  fastify.post('/service-requests', { preHandler: authenticate }, async (req, reply) => {
    const artisan = await db.query("SELECT 1 FROM artisans WHERE user_id = $1 AND COALESCE(actor_type,'artisan') = 'artisan' LIMIT 1", [req.user.id]);
    const context = req.body?.context;
    if (context && !['client', 'professional'].includes(context)) return fail(reply, 400, 'Contexte invalide.');
    if (context === 'professional' && !artisan.rowCount) return fail(reply, 403, 'Profil professionnel requis.');
    const creatorKind = context === 'client' ? 'client' : artisan.rowCount ? 'artisan' : 'client';
    if (creatorKind === 'artisan') {
      const versionOk = checkProClientIdentification(req, reply);
      if (versionOk !== true) return;
    }
    return create(req.body || {}, req.user.id, creatorKind, reply);
  });

  fastify.post('/public/service-requests/:token/claim', {
    preHandler: authenticate,
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    try {
      const tokenHash = hash(req.params.token);
      const result = await transaction(async client => {
        const found = await client.query('SELECT id, creator_user_id, assigned_artisan_id, public_token_hash, claimed_token_hash FROM service_requests WHERE public_token_hash=$1 OR claimed_token_hash=$1 FOR UPDATE',
          [tokenHash]);
        const request = found.rows[0];
        if (!request) throw new RequestError(404, 'Demande introuvable.');
        if (request.claimed_token_hash === tokenHash) {
          if (request.creator_user_id !== req.user.id) throw new RequestError(404, 'Demande introuvable.');
          return { id: request.id, claimed: true };
        }
        if (request.creator_user_id === req.user.id) {
          await client.query('UPDATE service_requests SET claimed_token_hash=public_token_hash, public_token_hash=NULL, public_token=NULL, updated_at=now() WHERE id=$1', [request.id]);
          return { id: request.id, claimed: true };
        }
        if (request.creator_user_id) throw new RequestError(409, 'Demande déjà rattachée à un autre compte.');
        const conflict = await client.query(`SELECT 1 FROM service_request_conversations WHERE request_id=$1 AND candidate_user_id=$2`,
          [request.id, req.user.id]);
        if (request.assigned_artisan_id === req.user.id || conflict.rowCount) {
          throw new RequestError(409, 'Un intervenant ne peut pas devenir demandeur du même dossier.');
        }
        await client.query('UPDATE service_requests SET creator_user_id=$2, claimed_token_hash=public_token_hash, public_token_hash=NULL, public_token=NULL, updated_at=now() WHERE id=$1',
          [request.id, req.user.id]);
        return { id: request.id, claimed: true };
      });
      req.log.info({ requestId: result.id, userId: req.user.id }, 'Service request claimed');
      return result;
    } catch (error) {
      if (error instanceof RequestError) return fail(reply, error.status, error.message);
      req.log.error(error); return fail(reply, 500, 'Rattachement impossible.');
    }
  });

  fastify.get('/public/service-requests/:token', async (req, reply) => {
    const match = await db.query('SELECT id, creator_kind FROM service_requests WHERE public_token_hash = $1', [hash(req.params.token)]);
    if (!match.rowCount || match.rows[0].creator_kind === 'artisan') return fail(reply, 404, 'Demande introuvable.');
    const result = await dossier(match.rows[0].id, { token: req.params.token });
    if (!result) return fail(reply, 404, 'Demande introuvable.');
    return result;
  });

  fastify.get('/service-requests/mine', { preHandler: authenticate }, async (req, reply) => {
    const context = req.query?.context;
    if (context && !['client', 'professional'].includes(context)) return fail(reply, 400, 'Contexte invalide.');
    const publishedOnly = req.query?.published_only === 'true' || req.query?.scope === 'published' || req.query?.filter === 'published';

    // Auto-claim any unclaimed orphan requests matching authenticated user's verified email
    // Strictly limited to client context; never executed in professional context or published_only
    if (req.user?.email && context === 'client' && !publishedOnly) {
      try {
        await db.query(`
          UPDATE service_requests
          SET creator_user_id = $1,
              claimed_token_hash = public_token_hash,
              public_token_hash = NULL,
              public_token = NULL,
              updated_at = now()
          WHERE creator_user_id IS NULL
            AND LOWER(contact_email) = LOWER($2)
            AND NOT EXISTS (
              SELECT 1 FROM service_request_conversations
              WHERE request_id = service_requests.id AND candidate_user_id = $1
            )
        `, [req.user.id, req.user.email]);
      } catch (e) {
        req.log.warn({ err: e.message }, '[service-requests/mine] Auto-claim orphan requests warning');
      }
    }

    if (publishedOnly) {
      const creatorKind = context === 'client' ? 'client' : 'artisan';
      const result = await db.query(`SELECT r.id, r.need, r.trade, r.status, r.address, r.created_at,
        true AS is_creator,
        false AS is_assigned,
        (SELECT COUNT(*)::int FROM service_request_proposals p WHERE p.request_id = r.id AND p.state = 'active') AS received_proposals_count
        FROM service_requests r WHERE r.creator_user_id=$1 AND r.creator_kind=$2
        ORDER BY r.created_at DESC LIMIT 100`, [req.user.id, creatorKind]);
      return result.rows;
    }

    if (context === 'client') {
      const result = await db.query(`SELECT r.id, r.need, r.trade, r.status, r.address, r.created_at,
        true AS is_creator,
        false AS is_assigned,
        (SELECT COUNT(*)::int FROM service_request_proposals p WHERE p.request_id = r.id AND p.state = 'active') AS received_proposals_count
        FROM service_requests r WHERE r.creator_user_id=$1 AND r.creator_kind='client'
        ORDER BY r.created_at DESC LIMIT 100`, [req.user.id]);
      return result.rows;
    }
    if (context === 'professional') {
      const result = await db.query(`SELECT r.id, r.need, r.trade, r.status, r.created_at,
        (r.creator_user_id = $1) AS is_creator,
        (r.assigned_artisan_id = $1) AS is_assigned,
        CASE WHEN r.creator_user_id = $1 THEN (
          SELECT COUNT(*)::int FROM service_request_proposals p
          WHERE p.request_id = r.id AND p.state = 'active'
        ) ELSE 0 END AS received_proposals_count
        FROM service_requests r WHERE (r.creator_user_id=$1 AND r.creator_kind='artisan')
          OR r.assigned_artisan_id=$1
          OR EXISTS (SELECT 1 FROM service_request_conversations c WHERE c.request_id=r.id AND c.candidate_user_id=$1)
        ORDER BY r.created_at DESC LIMIT 100`, [req.user.id]);
      return result.rows;
    }
    const isAdmin = await checkIsAdmin(req.user, req.log);
    if (isAdmin) {
      const result = await db.query(`SELECT r.id, r.need, r.trade, r.status, r.address, r.contact_name, r.contact_phone, r.contact_email, r.created_at,
        false AS is_creator,
        false AS is_assigned,
        0 AS received_proposals_count
        FROM service_requests r
        ORDER BY r.created_at DESC LIMIT 100`);
      return result.rows;
    }
    const result = await db.query(`SELECT r.id, r.need, r.trade, r.status,
      CASE WHEN r.creator_user_id=$1 OR r.assigned_artisan_id=$1 THEN r.address ELSE NULL END AS address,
      r.created_at,
      (r.creator_user_id = $1) AS is_creator,
      (r.assigned_artisan_id = $1) AS is_assigned,
      CASE WHEN r.creator_user_id = $1 THEN (
        SELECT COUNT(*)::int FROM service_request_proposals p
        WHERE p.request_id = r.id AND p.state = 'active'
      ) ELSE 0 END AS received_proposals_count
      FROM service_requests r
      WHERE r.creator_user_id = $1 OR r.assigned_artisan_id = $1
        OR EXISTS (SELECT 1 FROM service_request_conversations c WHERE c.request_id=r.id AND c.candidate_user_id=$1)
      ORDER BY r.created_at DESC LIMIT 100`, [req.user.id]);
    return result.rows;
  });

  fastify.get('/service-requests/available', { preHandler: authenticate }, async req => {
    const countOnly = req.query?.count_only === 'true' || req.query?.count_only === true;
    const isAdmin = await checkIsAdmin(req.user, req.log);
    if (isAdmin) {
      if (countOnly) {
        const countRes = await db.query(`SELECT count(*)::int AS n FROM service_requests r
          WHERE r.status IN ('open', 'visit_proposed', 'works_proposed') AND r.trade IS NOT NULL`);
        return { total: countRes.rows[0]?.n || 0 };
      }
      const result = await db.query(`SELECT r.id, r.need, r.trade, r.specialty, r.timing,
        CASE
          WHEN r.address ~ '[0-9]{5}'
            THEN trim(substring(r.address from '[0-9]{5}\\s+[A-Za-zÀ-ÿ\\-]+'))
          WHEN strpos(r.address, ',') > 0
            THEN trim(split_part(r.address, ',', array_length(string_to_array(r.address, ','), 1) - CASE WHEN lower(r.address) LIKE '%france%' AND array_length(string_to_array(r.address, ','), 1) > 1 THEN 1 ELSE 0 END))
          ELSE NULL
        END AS location_hint,
        r.status, r.created_at
        FROM service_requests r
        WHERE r.status IN ('open', 'visit_proposed', 'works_proposed') AND r.trade IS NOT NULL
        ORDER BY r.created_at DESC LIMIT 100`);
      return result.rows;
    }
    // Obtenir le département et la région de l'artisan pour restreindre son flux
    const artisanLocRes = await db.query(
      `SELECT location FROM artisans WHERE user_id = $1 LIMIT 1`,
      [req.user.id]
    );
    const artisanDept = artisanServiceRequestDepartment(artisanLocRes.rows[0]?.location);
    const regionDepts = serviceRequestRegionDepartments(artisanDept);
    // Incomplete location stays visible to admins and dossier participants only.
    if (!regionDepts.length) return countOnly ? { total: 0 } : [];
    const requestDepartment = serviceRequestDepartmentSql('r.address');
    const queryParams = [req.user.id, regionDepts, artisanDept];
    let emailFilter = '';
    if (req.user?.email) {
      queryParams.push(req.user.email);
      emailFilter = `AND (r.contact_email IS NULL OR LOWER(r.contact_email) != LOWER($${queryParams.length}))`;
    }
    if (countOnly) {
      const countQuery = `SELECT count(*)::int AS n
        FROM service_requests r JOIN artisans a ON a.user_id = $1
        WHERE r.status IN ('open', 'visit_proposed', 'works_proposed') AND r.trade IS NOT NULL
        AND r.assigned_artisan_id IS NULL
        AND ${eligibleProfessionalSql('a', 'r.trade')}
        AND (r.creator_user_id IS DISTINCT FROM $1)
        ${emailFilter}
        AND ${requestDepartment} = ANY($2::text[])`;
      const countRes = await db.query(countQuery, queryParams);
      return { total: countRes.rows[0]?.n || 0 };
    }
    const query = `SELECT r.id, r.need, r.trade, r.specialty, r.timing,
        CASE
          WHEN r.address ~ '[0-9]{5}'
            THEN trim(substring(r.address from '[0-9]{5}\\s+[A-Za-zÀ-ÿ\\-]+'))
          WHEN strpos(r.address, ',') > 0
            THEN trim(split_part(r.address, ',', array_length(string_to_array(r.address, ','), 1) - CASE WHEN lower(r.address) LIKE '%france%' AND array_length(string_to_array(r.address, ','), 1) > 1 THEN 1 ELSE 0 END))
          ELSE NULL
        END AS location_hint,
        r.status, r.created_at
        FROM service_requests r JOIN artisans a ON a.user_id = $1
        WHERE r.status IN ('open', 'visit_proposed', 'works_proposed') AND r.trade IS NOT NULL
        AND r.assigned_artisan_id IS NULL
        AND ${eligibleProfessionalSql('a', 'r.trade')}
        AND (r.creator_user_id IS DISTINCT FROM $1)
        ${emailFilter}
        AND ${requestDepartment} = ANY($2::text[])
        ORDER BY CASE WHEN ${requestDepartment} = $3 THEN 0 ELSE 1 END, r.created_at DESC
        LIMIT 100`;
    const result = await db.query(query, queryParams);
    return result.rows;
  });

  fastify.get('/admin/service-requests/qualification', { preHandler: requireRole('admin') }, async (req, reply) => {
    const requestedId = req.query?.id == null ? null : Number(req.query.id);
    if (requestedId !== null && (!Number.isSafeInteger(requestedId) || requestedId <= 0)) {
      return fail(reply, 400, 'Référence de demande invalide.');
    }
    const result = await db.query(`SELECT r.id, r.need, r.address, r.timing, r.contact_name, r.trade, r.status, r.created_at
      FROM service_requests r
      WHERE (r.status = 'needs_qualification' AND ($1::bigint IS NULL OR r.id=$1))
        OR ($1::bigint IS NOT NULL AND r.id=$1 AND r.status = 'open'
          AND r.assigned_artisan_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM service_request_conversations c WHERE c.request_id=r.id)
          AND NOT EXISTS (SELECT 1 FROM service_request_proposals p WHERE p.request_id=r.id))
      ORDER BY r.created_at LIMIT 100`, [requestedId]);
    return result.rows;
  });

  fastify.patch('/admin/service-requests/:id/qualify', { preHandler: requireRole('admin') }, async (req, reply) => {
    const trade = normalizeServiceTrade(req.body?.trade);
    const specialty = req.body?.specialty || null;
    if (!trade || (specialty && !TRADE_SPECIALTIES[trade]?.some(s => s.id === specialty))) {
      return fail(reply, 400, 'Métier ou spécialité invalide.');
    }
    const result = await db.query(`UPDATE service_requests r SET trade=$2, specialty=$3, status='open', updated_at=now()
      WHERE r.id=$1 AND (r.status='needs_qualification'
        OR (r.status='open' AND (r.trade IS DISTINCT FROM $2 OR r.specialty IS DISTINCT FROM $3)
          AND r.assigned_artisan_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM service_request_conversations c WHERE c.request_id=r.id)
          AND NOT EXISTS (SELECT 1 FROM service_request_proposals p WHERE p.request_id=r.id)))
      RETURNING r.id, r.need, r.address, r.contact_name, r.creator_user_id, r.status, r.timing`,
      [req.params.id, trade, specialty]);
    if (!result.rowCount) return fail(reply, 409, 'Demande déjà engagée, qualifiée ou introuvable.');

    const row = result.rows[0];
    notifyNewServiceRequest(db, {
      id: row.id,
      trade,
      specialty,
      need: row.need,
      address: row.address,
      contact_name: row.contact_name,
      creator_user_id: row.creator_user_id,
      timing: row.timing,
    }).catch(err => {
      console.warn('[serviceRequests:qualify] Notification dispatch error:', err.message);
    });

    return { id: row.id, status: row.status };
  });

  fastify.get('/service-requests/:id', { preHandler: authenticate }, async (req, reply) => {
    const isAdmin = await checkIsAdmin(req.user, req.log);
    const result = await dossier(req.params.id, { userId: req.user.id, admin: isAdmin });
    return result || fail(reply, 404, 'Demande introuvable.');
  });

  fastify.patch('/service-requests/:id', { preHandler: authenticate }, async (req, reply) => {
    if (!validId(req.params.id)) return fail(reply, 400, 'Identifiant invalide.');
    const isAdmin = await checkIsAdmin(req.user, req.log);
    const existing = await db.query('SELECT * FROM service_requests WHERE id = $1', [req.params.id]);
    if (!existing.rowCount) return fail(reply, 404, 'Demande introuvable.');
    const request = existing.rows[0];

    if (!isAdmin && request.creator_user_id !== req.user.id) {
      return fail(reply, 403, 'Seul le créateur du dossier peut le modifier.');
    }
    if (['closed', 'cancelled'].includes(request.status)) {
      return fail(reply, 409, 'Impossible de modifier un dossier clôturé ou annulé.');
    }

    const isAgreedOrLocked = ['visit_agreed', 'diagnosed', 'works_agreed', 'completed'].includes(request.status);
    if (!isAdmin && isAgreedOrLocked) {
      if (req.body?.need != null && String(req.body.need).trim() !== String(request.need || '').trim()) {
        return fail(reply, 409, 'Périmètre verrouillé : la description de l’intervention ne peut plus être modifiée une fois l’accord conclu.');
      }
      if (req.body?.address != null && String(req.body.address).trim() !== String(request.address || '').trim()) {
        return fail(reply, 409, 'L’adresse du chantier ne peut plus être modifiée une fois l’accord conclu.');
      }
    }

    const body = req.body || {};
    let newNeed = body.need != null ? String(body.need).trim() : null;
    if (newNeed != null) {
      if (newNeed.length < 5 || newNeed.length > 4000) {
        return fail(reply, 400, 'La description doit comporter entre 5 et 4000 caractères.');
      }
      if (request.creator_kind === 'artisan' && !newNeed.startsWith('[Chantier Pro]')) {
        newNeed = `[Chantier Pro] ${newNeed}`;
      }
    }

    const newAddress = body.address != null ? String(body.address).trim() : null;
    if (newAddress != null && (newAddress.length < 3 || newAddress.length > 500)) {
      return fail(reply, 400, 'Adresse invalide.');
    }

    const newAccess = body.access_details != null ? String(body.access_details).trim() : null;
    const newTiming = body.timing != null ? String(body.timing).trim() : null;
    if (newTiming != null && !['urgent', 'soon', 'scheduled', 'flexible'].includes(newTiming)) {
      return fail(reply, 400, 'Délai souhaité invalide.');
    }
    const newAvailability = body.availability != null ? String(body.availability).trim() : null;
    const newContactName = body.contact_name != null ? String(body.contact_name).trim() : null;
    const newContactPhone = body.contact_phone != null ? String(body.contact_phone).trim() : null;
    const newContactEmail = body.contact_email != null ? String(body.contact_email).trim() : null;
    const newSpecialty = body.specialty != null ? String(body.specialty).trim() : null;

    await db.query(`UPDATE service_requests SET
      need = COALESCE($1, need),
      address = COALESCE($2, address),
      access_details = COALESCE($3, access_details),
      timing = COALESCE($4, timing),
      availability = COALESCE($5, availability),
      contact_name = COALESCE($6, contact_name),
      contact_phone = COALESCE($7, contact_phone),
      contact_email = COALESCE($8, contact_email),
      specialty = COALESCE($9, specialty),
      updated_at = now()
      WHERE id = $10`, [
        newNeed,
        newAddress,
        newAccess,
        newTiming,
        newAvailability,
        newContactName,
        newContactPhone,
        newContactEmail,
        newSpecialty,
        req.params.id,
      ]);

    const result = await dossier(req.params.id, { userId: req.user.id, admin: isAdmin });
    return result;
  });

  fastify.patch('/public/service-requests/:token', run(async (req, reply) => {
    const found = await db.query('SELECT * FROM service_requests WHERE public_token_hash = $1', [hash(req.params.token)]);
    if (!found.rowCount) throw new RequestError(404, 'Demande introuvable.');
    const request = found.rows[0];

    if (['closed', 'cancelled'].includes(request.status)) {
      throw new RequestError(409, 'Impossible de modifier un dossier clôturé ou annulé.');
    }

    const body = req.body || {};
    let newNeed = body.need != null ? String(body.need).trim() : null;
    if (newNeed != null && (newNeed.length < 5 || newNeed.length > 4000)) {
      throw new RequestError(400, 'La description doit comporter entre 5 et 4000 caractères.');
    }

    const newAddress = body.address != null ? String(body.address).trim() : null;
    if (newAddress != null && (newAddress.length < 3 || newAddress.length > 500)) {
      throw new RequestError(400, 'Adresse invalide.');
    }

    const newAccess = body.access_details != null ? String(body.access_details).trim() : null;
    const newTiming = body.timing != null ? String(body.timing).trim() : null;
    if (newTiming != null && !['urgent', 'soon', 'scheduled', 'flexible'].includes(newTiming)) {
      throw new RequestError(400, 'Délai souhaité invalide.');
    }
    const newAvailability = body.availability != null ? String(body.availability).trim() : null;
    const newContactName = body.contact_name != null ? String(body.contact_name).trim() : null;
    const newContactPhone = body.contact_phone != null ? String(body.contact_phone).trim() : null;
    const newContactEmail = body.contact_email != null ? String(body.contact_email).trim() : null;

    await db.query(`UPDATE service_requests SET
      need = COALESCE($1, need),
      address = COALESCE($2, address),
      access_details = COALESCE($3, access_details),
      timing = COALESCE($4, timing),
      availability = COALESCE($5, availability),
      contact_name = COALESCE($6, contact_name),
      contact_phone = COALESCE($7, contact_phone),
      contact_email = COALESCE($8, contact_email),
      updated_at = now()
      WHERE id = $9`, [
        newNeed,
        newAddress,
        newAccess,
        newTiming,
        newAvailability,
        newContactName,
        newContactPhone,
        newContactEmail,
        request.id,
      ]);

    const addressChanged = newAddress && newAddress !== request.address;
    const accessChanged = newAccess !== null && newAccess !== request.access_details;

    if (addressChanged || accessChanged) {
      try {
        const convs = await db.query('SELECT id FROM service_request_conversations WHERE request_id = $1', [request.id]);
        const finalAddr = newAddress || request.address || '';
        const finalAcc = newAccess !== null ? newAccess : (request.access_details || '');
        const note = `📍 Coordonnées mises à jour par le client :\nAdresse : ${finalAddr}${finalAcc ? `\nAccès : ${finalAcc}` : ''}`;
        for (const conv of convs.rows) {
          const msg = await db.query(
            `INSERT INTO service_request_messages(request_id, conversation_id, sender_role, body)
             VALUES ($1, $2, 'requester', $3) RETURNING id`,
            [request.id, conv.id, note]
          );
          notifyServiceRequestActivity(db, {
            requestId: request.id,
            conversationId: conv.id,
            senderRole: 'requester',
            type: 'SERVICE_REQUEST_MESSAGE',
            title: 'Adresse d\'intervention mise à jour',
            message: note,
            eventKey: `addr_upd:${request.id}:${msg.rows[0]?.id || Date.now()}`
          }).catch(err => req.log?.warn?.(err));
        }
      } catch (e) {
        req.log?.warn?.(e);
      }
    }

    const result = await dossier(request.id, { token: req.params.token });
    return result;
  }));

  // Drafts belong to the artisan. A sent draft cannot be overwritten; the proposal stores the exact snapshot accepted by the client.
  fastify.get('/flash-quotes', { preHandler: authenticate }, async (req, reply) => {
    const requestId = req.query?.request_id;
    if (requestId != null && !validId(requestId)) return fail(reply, 400, 'Demande invalide.');
    
    let query = `SELECT q.id, q.request_id, q.status, q.revision, q.created_at, q.updated_at, q.sent_at,
      q.document->>'title' AS title, q.document->>'total_ttc' AS total_ttc,
      p.state AS proposal_state,
      'issued' AS origin,
      NULL AS author_label
      FROM flash_quote_drafts q
      LEFT JOIN service_request_proposals p ON p.id=q.proposal_id
      WHERE q.artisan_user_id=$1`;
    const params = [req.user.id];

    if (requestId != null) {
      params.push(requestId);
      query += ` AND q.request_id = $${params.length}::bigint`;
    }

    query += ` ORDER BY q.updated_at DESC LIMIT 50`;

    const myDrafts = await db.query(query, params);
    return myDrafts.rows;
  });

  fastify.post('/flash-quotes', {
    preHandler: authenticate,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    try {
      const { document, client, issuer } = quoteDraftInput(req.body);
      const profile = await db.query(`SELECT id FROM artisans WHERE user_id=$1 AND COALESCE(actor_type,'artisan')='artisan'
        AND verification_status <> 'SUSPENDED' AND (suspended_until IS NULL OR suspended_until<=now()) LIMIT 1`, [req.user.id]);
      if (!profile.rowCount) throw new RequestError(403, 'Profil artisan requis.');
      const artisanId = profile.rows[0].id;

      if (document.source === 'vocalia_call') {
        const callOwner = await db.query(
          `SELECT 1 FROM artisan_voice_call_logs WHERE id = $1 AND artisan_id = $2`,
          [document.source_call_id, artisanId]
        );
        if (!callOwner.rowCount) throw new RequestError(403, 'Appel VocalIA non autorisé.');
      }

      let requestId = null;
      if (req.body.request_id != null) {
        if (!validId(req.body.request_id)) throw new RequestError(400, 'Demande invalide.');
        const request = await loadRequest(req.body.request_id);
        if (!await canPrepareQuote(req.user.id, request)) throw new RequestError(403, 'Demande inaccessible.');
        requestId = request.id;
      }
      const result = await db.query(`INSERT INTO flash_quote_drafts
        (artisan_user_id,request_id,document,client_details,issuer_details)
        VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb) RETURNING *`,
      [req.user.id, requestId, JSON.stringify(document), JSON.stringify(client), JSON.stringify(issuer)]);
      return reply.code(201).send(result.rows[0]);
    } catch (error) {
      if (error instanceof RequestError) return fail(reply, error.status, error.message);
      req.log.error(error); return fail(reply, 500, 'Enregistrement du devis impossible.');
    }
  });

  fastify.get('/flash-quotes/:quoteId', { preHandler: authenticate }, async (req, reply) => {
    if (!validId(req.params.quoteId)) return fail(reply, 400, 'Devis invalide.');
    const result = await db.query('SELECT * FROM flash_quote_drafts WHERE id=$1 AND artisan_user_id=$2',
      [req.params.quoteId, req.user.id]);
    return result.rows[0] || fail(reply, 404, 'Devis introuvable.');
  });

  fastify.put('/flash-quotes/:quoteId', { preHandler: authenticate }, async (req, reply) => {
    try {
      if (!validId(req.params.quoteId) || !Number.isSafeInteger(req.body?.revision)) throw new RequestError(400, 'Devis ou révision invalide.');
      const { document, client, issuer } = quoteDraftInput(req.body);

      if (document.source === 'vocalia_call') {
        const callOwner = await db.query(
          `SELECT 1 FROM artisan_voice_call_logs l
           JOIN artisans a ON a.id = l.artisan_id
           WHERE l.id = $1 AND a.user_id = $2`,
          [document.source_call_id, req.user.id]
        );
        if (!callOwner.rowCount) throw new RequestError(403, 'Appel VocalIA non autorisé.');
      }

      const result = await db.query(`UPDATE flash_quote_drafts SET document=$4::jsonb,client_details=$5::jsonb,
        issuer_details=$6::jsonb,revision=revision+1,updated_at=now()
        WHERE id=$1 AND artisan_user_id=$2 AND revision=$3 AND status='draft' RETURNING *`,
      [req.params.quoteId, req.user.id, req.body.revision, JSON.stringify(document), JSON.stringify(client), JSON.stringify(issuer)]);
      return result.rows[0] || fail(reply, 409, 'Brouillon modifié ailleurs ou déjà envoyé. Rechargez-le.');
    } catch (error) {
      if (error instanceof RequestError) return fail(reply, error.status, error.message);
      req.log.error(error); return fail(reply, 500, 'Mise à jour du devis impossible.');
    }
  });

  fastify.delete('/flash-quotes/:quoteId', { preHandler: authenticate }, async (req, reply) => {
    if (!validId(req.params.quoteId)) return fail(reply, 400, 'Devis invalide.');
    const found = await db.query(
      'SELECT id, status, proposal_id FROM flash_quote_drafts WHERE id=$1 AND artisan_user_id=$2',
      [req.params.quoteId, req.user.id]
    );
    const quote = found.rows[0];
    if (!quote) return fail(reply, 404, 'Devis introuvable.');
    if (quote.status !== 'draft' || quote.proposal_id !== null) {
      return fail(reply, 409, 'Impossible de supprimer un devis déjà transmis au client.');
    }
    await db.query(
      'DELETE FROM flash_quote_drafts WHERE id=$1 AND artisan_user_id=$2 AND status=\'draft\'',
      [quote.id, req.user.id]
    );
    return { success: true, deleted_id: quote.id };
  });

  fastify.post('/flash-quotes/:quoteId/send', { preHandler: authenticate }, async (req, reply) => {
    if (!validId(req.params.quoteId)) return fail(reply, 400, 'Devis invalide.');
    if (req.body?.review_confirmed !== true) return fail(reply, 400, 'Confirmez la vérification du devis avant envoi.');
    try {
      const sent = await transaction(async client => {
        const found = await client.query(`SELECT * FROM flash_quote_drafts WHERE id=$1 AND artisan_user_id=$2 FOR UPDATE`,
          [req.params.quoteId, req.user.id]);
        const quote = found.rows[0];
        if (!quote) throw new RequestError(404, 'Devis introuvable.');
        if (quote.status !== 'draft') throw new RequestError(409, 'Devis déjà envoyé.');
        if (!quote.request_id) throw new RequestError(400, 'Associez le devis à une demande avant l’envoi dans NiceHub.');
        if (req.body?.revision !== quote.revision) throw new RequestError(409, 'Brouillon modifié ailleurs. Rechargez-le.');
        const request = await loadRequest(quote.request_id, client, true);
        if (!request) throw new RequestError(404, 'Demande introuvable.');
        const verifiedBuyer = await assertQuoteReady(quote, request, client, {
          acknowledgedUncertainties: req.body?.acknowledged_uncertainties === true
        });
        if (!await canPrepareQuote(req.user.id, request, client)) throw new RequestError(403, 'Demande inaccessible.');
        await ensureConversation(request, req.user.id, client);
        try { assertProposalAllowed(request, 'works'); } catch (error) { throw new RequestError(409, error.message); }
        await client.query('SELECT user_id FROM artisans WHERE user_id=$1 FOR UPDATE', [req.user.id]);
        const quota = await checkQuotaUsage(client, req.user.id, 'quotes_monthly', { requestId: request.id });
        if (!quota.allowed) throw new RequestError(403, quota.error);
        await client.query(`UPDATE service_request_proposals SET state='superseded'
          WHERE request_id=$1 AND kind='works' AND author_user_id=$2 AND state='active'`, [request.id, req.user.id]);
        const clientSnapshot = verifiedBuyer ? {
          company_name: verifiedBuyer.company_name,
          siret: verifiedBuyer.siret,
          email: verifiedBuyer.email || null,
          phone: verifiedBuyer.phone || null,
          address: verifiedBuyer.address || null,
          declared_contact: {
            name: quote.client_details?.name || null,
            email: quote.client_details?.email || null,
            phone: quote.client_details?.phone || null,
            address: quote.client_details?.address || null,
          },
          intervention_address: request.address || null,
          verification_scope: 'siret_and_company_strictly_verified_no_fallback',
        } : quote.client_details;
        const snapshot = { document: { ...quote.document, needs_review: false, legal_notes: '' }, client: clientSnapshot,
          issuer: quote.issuer_details, reviewed_by_user_id: req.user.id, reviewed_at: new Date().toISOString() };
        const amountCents = Math.round(Number(quote.document.total_ttc) * 100);
        const created = await client.query(`INSERT INTO service_request_proposals
          (request_id,author_user_id,kind,version,scope,amount_cents,quote_snapshot)
          VALUES($1,$2,'works',(SELECT COALESCE(MAX(version),0)+1 FROM service_request_proposals
            WHERE request_id=$1 AND kind='works' AND author_user_id=$2),$3,$4,$5::jsonb)
          RETURNING id,version,state`,
        [request.id, req.user.id, quote.document.title, amountCents, JSON.stringify(snapshot)]);
        await client.query(`UPDATE service_requests SET status=$2,updated_at=now() WHERE id=$1`,
          [request.id, request.assigned_artisan_id ? 'works_proposed' : 'open']);
        await client.query(`UPDATE flash_quote_drafts SET status='sent',proposal_id=$2,sent_at=now(),updated_at=now()
          WHERE id=$1`, [quote.id, created.rows[0].id]);
        const createdRow = created.rows[0];
        return {
          request_id: request.id,
          proposal: {
            ...createdRow,
            amount: createdRow.amount_cents != null ? Number((createdRow.amount_cents / 100).toFixed(2)) : null,
          }
        };
      });
      notifyServiceRequestActivity(db, {
        requestId: sent.request_id,
        candidateUserId: req.user.id,
        senderUserId: req.user.id,
        senderRole: 'artisan',
        type: 'SERVICE_REQUEST_WORKS_PROPOSED',
        title: 'Devis reçu',
        message: 'Un devis a été déposé pour votre intervention. Vous pouvez le consulter et le valider.',
        eventKey: `proposal:${sent.proposal.id}`
      }).catch(error => req.log.warn(error));

      // Enregistrement d'observation de quota pour l'envoi de devis
      recordQuotaWindowObservation(db, {
        artisanUserId: req.user.id,
        capability: 'quote_send',
      }).catch(() => {});

      return reply.code(201).send(sent);
    } catch (error) {
      if (error instanceof RequestError) return fail(reply, error.status, error.message);
      req.log.error(error); return fail(reply, 500, 'Envoi du devis impossible.');
    }
  });

  fastify.post('/service-requests/:id/proposals', { preHandler: authenticate }, async (req, reply) => {
    const { kind, scope, amount_cents: amount } = req.body || {};
    if (!['visit', 'works'].includes(kind) || typeof scope !== 'string' || scope.trim().length < 5 || scope.trim().length > 4000 ||
      !Number.isSafeInteger(amount) || amount < 0 || amount > 2147483647) return fail(reply, 400, 'Proposition invalide.');
    try {
      const isAdmin = await checkIsAdmin(req.user, req.log);
      const proposal = await transaction(async client => {
        const request = await loadRequest(req.params.id, client, true);
        if (!request) throw new RequestError(404, 'Demande introuvable.');
        if (request.creator_kind === 'artisan' && kind === 'works') {
          throw new RequestError(400, 'Un devis chiffré détaillé est requis pour proposer des travaux en sous-traitance.');
        }
        const isAssigned = request.assigned_artisan_id === req.user.id;
        if ((!isAdmin && !isAssigned && !await professional(req.user.id, request.trade, client)) || req.user.id === request.creator_user_id ||
          (request.assigned_artisan_id && request.assigned_artisan_id !== req.user.id)) {
          throw new RequestError(403, 'Professionnel non autorisé.');
        }
        await ensureConversation(request, req.user.id, client, isAdmin);
        try { assertProposalAllowed(request, kind); } catch (e) { throw new RequestError(409, e.message); }
        if (kind === 'works' && !isAdmin) {
          await client.query('SELECT user_id FROM artisans WHERE user_id=$1 FOR UPDATE', [req.user.id]);
          const quota = await checkQuotaUsage(client, req.user.id, 'quotes_monthly', { requestId: request.id });
          if (!quota.allowed) throw new RequestError(403, quota.error);
        }
        await client.query(`UPDATE service_request_proposals SET state='superseded'
          WHERE request_id=$1 AND kind=$2 AND author_user_id=$3 AND state='active'`, [request.id, kind, req.user.id]);
        const result = await client.query(`INSERT INTO service_request_proposals
          (request_id, author_user_id, kind, version, scope, amount_cents)
          VALUES ($1,$2,$3,(SELECT COALESCE(MAX(version),0)+1 FROM service_request_proposals WHERE request_id=$1 AND kind=$3 AND author_user_id=$2),$4,$5)
          RETURNING id, kind, version, scope, amount_cents, state`, [request.id, req.user.id, kind, scope.trim(), amount]);
        await client.query('UPDATE service_requests SET status=$2, updated_at=now() WHERE id=$1',
          [request.id, request.assigned_artisan_id ? 'works_proposed' : 'open']);
        const row = result.rows[0];
        return {
          ...row,
          amount: row.amount_cents != null ? Number((row.amount_cents / 100).toFixed(2)) : null,
        };
      });
      const isVisit = proposal.kind === 'visit';
      const notificationMsg = isVisit
        ? 'Un artisan vous propose une visite technique d’évaluation.'
        : (proposal.scope ? `${proposal.scope.slice(0, 100)} (${(proposal.amount_cents / 100).toFixed(0)} €)` : 'Un artisan vous propose une offre pour vos travaux.');
      notifyServiceRequestActivity(db, {
        requestId: req.params.id,
        candidateUserId: req.user.id,
        senderUserId: req.user.id,
        senderRole: 'artisan',
        type: isVisit ? 'SERVICE_REQUEST_VISIT_PROPOSED' : 'SERVICE_REQUEST_WORKS_PROPOSED',
        title: isVisit ? 'Visite technique proposée' : 'Proposition de travaux reçue',
        message: notificationMsg,
        eventKey: `proposal:${proposal.id}`
      }).catch(error => req.log.warn(error));
      return reply.code(201).send(proposal);
    } catch (error) {
      if (error instanceof RequestError) return fail(reply, error.status, error.message);
      req.log.error(error); return fail(reply, 500, 'Création de proposition impossible.');
    }
  });

  async function accept(req, reply, token = null) {
    const { proposal_id: proposalId, version } = req.body || {};
    if (!validId(proposalId) || !Number.isSafeInteger(version)) return fail(reply, 400, 'Identifiant et version requis.');
    try {
      const agreement = await transaction(async client => {
      const request = await loadRequest(req.params.id, client, true);
      if (!request) throw new RequestError(404, 'Demande introuvable.');
      const authorized = token ? (hash(token) === request.public_token_hash && request.creator_kind !== 'artisan') : req.user?.id === request.creator_user_id;
      if (!authorized || (request.beneficiary_kind === 'other' && !request.creator_has_mandate)) {
        throw new RequestError(403, 'Accord réservé au demandeur ou à son mandataire déclaré.');
      }
      const result = await client.query(`SELECT * FROM service_request_proposals WHERE id=$1 AND request_id=$2 FOR UPDATE`, [proposalId, request.id]);
      const p = result.rows[0];
      if (!canAcceptProposal(request, p, version)) {
        throw new RequestError(409, 'Proposition périmée ou incompatible.');
      }
      const isAuthorAdmin = await checkIsAdmin({ id: p.author_user_id });
      const isAssigned = request.assigned_artisan_id === p.author_user_id;
      if ((!isAuthorAdmin && !isAssigned && !await professional(p.author_user_id, request.trade, client)) || p.author_user_id === request.creator_user_id) {
        throw new RequestError(409, 'Le professionnel n’est plus habilité à intervenir.');
      }
      await client.query(`UPDATE service_request_proposals SET state='superseded'
        WHERE request_id=$1 AND state='active' AND id<>$2`, [request.id, p.id]);
      await client.query(`UPDATE service_request_proposals SET state='accepted', accepted_at=now(),
        accepted_by_user_id=$2, accepted_via_public_token=$3 WHERE id=$1`, [p.id, req.user?.id || null, Boolean(token)]);
      const propColumn = p.kind === 'visit' ? 'accepted_visit_proposal_id' : 'accepted_works_proposal_id';
      await client.query(`UPDATE service_requests SET status=$2, assigned_artisan_id=$3, ${propColumn}=$4, updated_at=now()
        WHERE id=$1`, [request.id, agreementStatus(p.kind), p.author_user_id, p.id]);

        await notifyAgreementAndSuperseded(client, {
          requestId: request.id,
          acceptedProposalId: p.id,
          kind: p.kind,
          selectedArtisanId: p.author_user_id,
          senderUserId: req.user?.id || null,
        });

        return {
          id: request.id,
          status: agreementStatus(p.kind),
          accepted_proposal_id: p.id,
          accepted_visit_proposal_id: p.kind === 'visit' ? p.id : request.accepted_visit_proposal_id,
          accepted_works_proposal_id: p.kind === 'works' ? p.id : request.accepted_works_proposal_id,
          kind: p.kind,
        };
      });
      processNotificationOutbox({ limit: 20 }).catch(() => {});
      return {
        id: agreement.id,
        status: agreement.status,
        accepted_proposal_id: agreement.accepted_proposal_id,
        accepted_visit_proposal_id: agreement.accepted_visit_proposal_id,
        accepted_works_proposal_id: agreement.accepted_works_proposal_id,
      };
    } catch (error) {
      if (error instanceof RequestError) return fail(reply, error.status, error.message);
      req.log.error(error); return fail(reply, 500, 'Accord impossible.');
    }
  }

  fastify.post('/service-requests/:id/accept', { preHandler: authenticate }, (req, reply) => accept(req, reply));
  fastify.post('/public/service-requests/:token/accept', async (req, reply) => {
    const found = await db.query('SELECT id FROM service_requests WHERE public_token_hash=$1', [hash(req.params.token)]);
    if (!found.rowCount) return fail(reply, 404, 'Demande introuvable.');
    req.params.id = found.rows[0].id;
    return accept(req, reply, req.params.token);
  });

  fastify.post('/service-requests/:id/diagnosis', { preHandler: authenticate }, async (req, reply) => {
    const diagnosis = String(req.body?.diagnosis || '').trim();
    if (diagnosis.length < 10 || diagnosis.length > 4000) return fail(reply, 400, 'Diagnostic invalide.');
    const request = await loadRequest(req.params.id);
    const isAdmin = await checkIsAdmin(req.user, req.log);
    const isAssigned = request && request.assigned_artisan_id === req.user.id;
    if (!request || (!isAdmin && !isAssigned && !await professional(req.user.id, request.trade))) return fail(reply, 403, 'Professionnel non autorisé.');
    const result = await db.query(`UPDATE service_requests SET diagnosis=$2, status='diagnosed', updated_at=now()
      WHERE id=$1 AND status='visit_agreed' AND assigned_artisan_id=$3
        AND visit_at IS NOT NULL AND visit_at <= now() RETURNING id, status`,
      [req.params.id, diagnosis, req.user.id]);
    if (!result.rowCount) return fail(reply, 409, 'La visite confirmée doit avoir eu lieu avant le diagnostic.');
    notifyServiceRequestActivity(db, {
      requestId: req.params.id,
      candidateUserId: req.user.id,
      senderUserId: req.user.id,
      senderRole: 'artisan',
      type: 'SERVICE_REQUEST_DIAGNOSIS',
      title: 'Compte-rendu de visite disponible',
      message: 'L’artisan a rédigé le compte-rendu suite à la visite technique.',
      eventKey: `diagnosis:${req.params.id}`
    }).catch(error => req.log.warn(error));
    return result.rows[0];
  });

  fastify.post('/service-requests/:id/cancel', { preHandler: authenticate }, async (req, reply) => {
    try {
      const cancelled = await transaction(async client => {
        const result = await client.query(`UPDATE service_requests SET status='cancelled', updated_at=now()
          WHERE id=$1 AND creator_user_id=$2 AND assigned_artisan_id IS NULL AND status IN ('needs_qualification','open','visit_proposed','works_proposed')
          RETURNING id, status`, [req.params.id, req.user.id]);
        if (!result.rowCount) throw new RequestError(409, 'Une proposition acceptée nécessite un traitement manuel pour annuler.');
        await notifyRequestCancelled(client, {
          requestId: req.params.id,
          senderUserId: req.user.id,
        });
        return result.rows[0];
      });
      processNotificationOutbox({ limit: 20 }).catch(() => {});
      return cancelled;
    } catch (error) {
      if (error instanceof RequestError) return fail(reply, error.status, error.message);
      req.log.error(error); return fail(reply, 500, 'Action impossible.');
    }
  });

  fastify.post('/public/service-requests/:token/cancel', async (req, reply) => {
    try {
      const cancelled = await transaction(async client => {
        const result = await client.query(`UPDATE service_requests SET status='cancelled', updated_at=now()
          WHERE public_token_hash=$1 AND creator_kind != 'artisan' AND assigned_artisan_id IS NULL AND status IN ('needs_qualification','open','visit_proposed','works_proposed')
          RETURNING id, status`, [hash(req.params.token)]);
        if (!result.rowCount) throw new RequestError(409, 'Une proposition acceptée nécessite un traitement manuel pour annuler.');
        await notifyRequestCancelled(client, {
          requestId: result.rows[0].id,
          senderUserId: null,
        });
        return result.rows[0];
      });
      processNotificationOutbox({ limit: 20 }).catch(() => {});
      return cancelled;
    } catch (error) {
      if (error instanceof RequestError) return fail(reply, error.status, error.message);
      req.log.error(error); return fail(reply, 500, 'Action impossible.');
    }
  });

  // All following operations use the same authenticated/public actor contract.
  function dual(method, suffix, handler) {
    fastify[method](`/service-requests/:id${suffix}`, { preHandler: authenticate }, run(async (req, reply) =>
      handler(req, reply, { userId: req.user.id, admin: await checkIsAdmin(req.user, req.log) })));
    fastify[method](`/public/service-requests/:token${suffix}`, run(async (req, reply) => {
      const found = await db.query('SELECT id, creator_kind FROM service_requests WHERE public_token_hash=$1', [hash(req.params.token)]);
      if (!found.rowCount) throw new RequestError(404, 'Demande introuvable.');
      if (found.rows[0].creator_kind === 'artisan') throw new RequestError(404, 'Demande introuvable.');
      req.params.id = found.rows[0].id;
      return handler(req, reply, { token: req.params.token });
    }));
  }

  dual('post', '/appointment', async (req,reply,actor) => {
    const at = new Date(req.body?.at);
    const kind = req.body?.kind;
    if (!['visit','works'].includes(kind) || Number.isNaN(at.getTime()) || at <= new Date()) throw new RequestError(400,'Créneau invalide.');
    if (!actor.userId) throw new RequestError(403,'Seul le professionnel retenu propose un créneau.');
    const request = await loadRequest(req.params.id);
    const isAdmin = await checkIsAdmin({ id: actor.userId });
    const isAssigned = request && request.assigned_artisan_id === actor.userId;
    if (!request || (!isAdmin && !isAssigned && !await professional(actor.userId, request.trade))) throw new RequestError(403, 'Seul le professionnel retenu propose un créneau.');
    const column = kind === 'visit' ? 'visit_proposed_at' : 'works_proposed_at';
    const result = await db.query(`UPDATE service_requests SET ${column}=$2,updated_at=now()
      WHERE id=$1 AND status=$3 AND assigned_artisan_id=$4 RETURNING id,status,${column}`,
      [req.params.id,at.toISOString(),agreementStatus(kind),actor.userId]);
    if (!result.rowCount) throw new RequestError(409,'Accord préalable et intervenant retenu requis.');
    const isVisit = kind === 'visit';
    notifyServiceRequestActivity(db, {
      requestId: req.params.id,
      senderUserId: actor.userId,
      senderRole: 'artisan',
      type: 'SERVICE_REQUEST_APPOINTMENT_PROPOSED',
      title: isVisit ? 'Créneau de visite proposé' : 'Créneau de travaux proposé',
      message: isVisit
        ? 'L’artisan vous propose un créneau pour la visite technique. Confirmez votre disponibilité.'
        : 'L’artisan vous propose une date pour vos travaux. Confirmez votre disponibilité.',
      eventKey: `appointment_prop:${kind}:${req.params.id}`
    }).catch(error => req.log.warn(error));
    return result.rows[0];
  });

  dual('post', '/appointment/confirm', async (req,reply,actor) => {
    const updated = await transaction(async client => {
      const request = await loadRequest(req.params.id,client,true);
      if (!request || !(await actorFor(request,actor)).requester || (request.beneficiary_kind === 'other' && !request.creator_has_mandate)) {
        throw new RequestError(403,'Confirmation réservée au demandeur ou à son mandataire.');
      }
      const kind = req.body?.kind;
      const at = new Date(req.body?.at);
      if (!['visit','works'].includes(kind) || Number.isNaN(at.getTime())) throw new RequestError(400,'Créneau invalide.');
      const proposed = kind === 'visit' ? 'visit_proposed_at' : 'works_proposed_at';
      const confirmed = kind === 'visit' ? 'visit_at' : 'works_at';
      if (request.status !== agreementStatus(kind) || !request[proposed] || new Date(request[proposed]).getTime() !== at.getTime() || at <= new Date()) {
        throw new RequestError(409,'Créneau périmé : vérifiez la nouvelle proposition.');
      }
      return (await client.query(`UPDATE service_requests SET ${confirmed}=$2,${proposed}=NULL,updated_at=now() WHERE id=$1 RETURNING id,status,${confirmed}`,
        [request.id,at.toISOString()])).rows[0];
    });
    const kind = req.body?.kind;
    const isVisit = kind === 'visit';
    notifyServiceRequestActivity(db, {
      requestId: req.params.id,
      senderUserId: actor.userId || null,
      senderRole: 'requester',
      type: 'SERVICE_REQUEST_APPOINTMENT_CONFIRMED',
      title: isVisit ? 'Visite technique confirmée' : 'Date de travaux confirmée',
      message: isVisit
        ? 'Le rendez-vous pour la visite technique est confirmé.'
        : 'Le rendez-vous pour vos travaux est confirmé.',
      eventKey: `appointment_conf:${kind}:${req.params.id}`
    }).catch(error => req.log.warn(error));
    return updated;
  });

  // ── SIGNALER TRAVAUX TERMINÉS (PAR L'ARTISAN) ──
  dual('post', '/completion-request', async (req, reply, actor) => {
    let resolvedConversationId = null;
    let clientEmail = null;
    let clientFirstName = 'Client';
    let artisanName = 'Votre artisan';
    let trackUrl = null;

    const updated = await transaction(async client => {
      const request = await loadRequest(req.params.id, client, true);
      if (!request) throw new RequestError(404, 'Demande introuvable.');
      const isAssigned = actor.userId && request.assigned_artisan_id === actor.userId;
      if (!isAssigned && !actor.admin) {
        throw new RequestError(403, 'Seul le professionnel assigné peut déclarer la fin des travaux.');
      }
      if (request.status !== 'works_agreed') {
        throw new RequestError(409, 'Les travaux doivent être en cours pour déclarer leur achèvement.');
      }
      const res = await client.query(
        `UPDATE service_requests 
         SET completion_requested_at = NOW(), 
             completion_requested_by = $2, 
             updated_at = NOW() 
         WHERE id = $1 
         RETURNING id, status, completion_requested_at, completion_requested_by`,
        [request.id, actor.userId || null]
      );

      // Résoudre la conversation associée à l'artisan
      const convRes = await client.query(
        `SELECT id FROM service_request_conversations 
         WHERE request_id = $1 AND candidate_user_id = $2 
         LIMIT 1`,
        [request.id, actor.userId || request.assigned_artisan_id]
      );
      resolvedConversationId = convRes.rows[0]?.id || null;
      if (!resolvedConversationId) {
        const fallbackConv = await client.query(
          `SELECT id FROM service_request_conversations WHERE request_id = $1 ORDER BY id ASC LIMIT 1`,
          [request.id]
        );
        resolvedConversationId = fallbackConv.rows[0]?.id || null;
      }

      // Insérer le message système dans le fil de discussion
      if (resolvedConversationId) {
        await client.query(
          `INSERT INTO service_request_messages(request_id, conversation_id, sender_role, sender_user_id, body, created_at)
           VALUES ($1, $2, 'artisan', $3, $4, NOW())`,
          [
            request.id,
            resolvedConversationId,
            actor.userId || null,
            '🏁 Travaux déclarés terminés par l\'artisan. En attente de vérification et validation par le client.',
          ]
        );
      }

      // Préparation de l'email pour le client
      clientEmail = request.contact_email;
      if (!clientEmail && request.creator_user_id) {
        const u = await client.query('SELECT email FROM auth.users WHERE id = $1', [request.creator_user_id]);
        clientEmail = u.rows[0]?.email;
      }

      const frontendUrl = (process.env.FRONTEND_URL || 'https://services.nicehub.app').replace(/\/$/, '');
      if (!request.creator_user_id || request.public_token_hash || request.public_token) {
        const freshToken = request.public_token || randomBytes(32).toString('base64url');
        if (!request.public_token) {
          await client.query('UPDATE service_requests SET public_token = $1, public_token_hash = $2 WHERE id = $3', [freshToken, hash(freshToken), request.id]);
        }
        trackUrl = `${frontendUrl}/demande/${freshToken}`;
      } else {
        trackUrl = `${frontendUrl}/intervention/${request.id}`;
      }

      const artisanRes = await client.query(
        `SELECT a.company_name,
                COALESCE(
                  u.raw_user_meta_data->>'full_name',
                  u.raw_user_meta_data->>'name',
                  NULLIF(TRIM(CONCAT_WS(' ', u.raw_user_meta_data->>'first_name', u.raw_user_meta_data->>'last_name')), ''),
                  a.company_name
                ) AS artisan_name
         FROM artisans a
         LEFT JOIN auth.users u ON u.id = a.user_id
         WHERE a.user_id = $1 LIMIT 1`,
        [request.assigned_artisan_id || actor.userId]
      );
      artisanName = artisanRes.rows[0]?.company_name || artisanRes.rows[0]?.artisan_name || 'Votre artisan';

      clientFirstName = (request.contact_name || '').trim().split(/\s+/)[0] || 'Client';

      return {
        ...res.rows[0],
        address: request.address,
        trade: request.trade,
      };
    });

    notifyServiceRequestActivity(db, {
      requestId: req.params.id,
      conversationId: resolvedConversationId,
      senderUserId: actor.userId || null,
      senderRole: 'artisan',
      type: 'SERVICE_REQUEST_COMPLETION_REQUESTED',
      title: 'Travaux déclarés terminés 🏁',
      message: '🏁 Travaux déclarés terminés par l\'artisan. En attente de vérification et validation par le client.',
      eventKey: `completion_req:${req.params.id}`
    }).catch(error => req.log.warn(error));

    // Envoi de l'email de notification au client avec lien direct d'accès
    if (clientEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
      try {
        await enqueueEmailDelivery(db, {
          to: clientEmail,
          template: 'client-completion-requested',
          eventKey: `sr-completion-req:${req.params.id}:${Date.now()}`,
          data: {
            clientFirstName,
            artisanName,
            pickup: updated.address,
            trade: updated.trade,
            trackUrl,
            shortCode: `#${req.params.id}`,
          },
        });
        processNotificationOutbox({ limit: 10 }).catch(err => {
          req.log.warn?.('[completion-request] Outbox warning:', err.message);
        });
      } catch (emailErr) {
        req.log.warn?.('[completion-request] Email enqueue error:', emailErr.message);
      }
    }

    return updated;
  });

  // ── CLÔTURE & VALIDATION FINALE (STYLE VINTED / BILATÉRALE) ──
  dual('post', '/close', async (req, reply, actor) => {
    let resolvedConversationId = null;
    const closure = await transaction(async client => {
      const request = await loadRequest(req.params.id, client, true);
      if (!request) throw new RequestError(404, 'Demande introuvable.');
      const actorInfo = await actorFor(request, actor);
      const isRequester = actorInfo.requester && (request.beneficiary_kind !== 'other' || request.creator_has_mandate);
      const isAssigned = actor.userId && request.assigned_artisan_id === actor.userId;
      const isAdmin = Boolean(actor.admin);

      const reason = req.body?.reason || 'works_completed';

      if (reason === 'works_completed') {
        if (request.status !== 'works_agreed') {
          throw new RequestError(409, 'Les travaux doivent être conclus pour être marqués comme terminés.');
        }
        if (!request.works_at || new Date(request.works_at).getTime() > Date.now()) {
          throw new RequestError(409, 'La date des travaux doit être confirmée et échue avant la clôture.');
        }

        // Après le créneau confirmé, le demandeur ou un admin peut valider.
        // L'artisan peut valider si le délai de grâce anti-silence de 48h est dépassé après sa demande d'achèvement.
        const graceExpired = request.completion_requested_at && 
          (new Date(request.completion_requested_at).getTime() + (48 * 3600 * 1000) <= Date.now());

        if (!isRequester && !isAdmin && (!isAssigned || !graceExpired)) {
          throw new RequestError(
            403,
            isAssigned 
              ? 'Validation en attente du client. Si le client ne réagit pas, la clôture automatique interviendra 48h après votre signalement.'
              : 'Clôture réservée au demandeur ou à l\'administrateur.'
          );
        }

        // Incrémenter les interventions réussies pour l'artisan
        if (request.assigned_artisan_id) {
          await client.query(
            `UPDATE artisans 
             SET completed_interventions = COALESCE(completed_interventions, 0) + 1 
             WHERE user_id = $1`,
            [request.assigned_artisan_id]
          );
        }

        // Trouver la conversation associée et insérer le message de validation dans le chat
        const convRes = await client.query(
          `SELECT id FROM service_request_conversations 
           WHERE request_id = $1 AND candidate_user_id = $2 
           LIMIT 1`,
          [request.id, request.assigned_artisan_id]
        );
        resolvedConversationId = convRes.rows[0]?.id || null;
        if (!resolvedConversationId) {
          const fallbackConv = await client.query(
            `SELECT id FROM service_request_conversations WHERE request_id = $1 ORDER BY id ASC LIMIT 1`,
            [request.id]
          );
          resolvedConversationId = fallbackConv.rows[0]?.id || null;
        }

        if (resolvedConversationId) {
          const closureNote = '✅ Intervention validée : les travaux ont été acceptés et le chantier est officiellement clôturé.';
          await client.query(
            `INSERT INTO service_request_messages(request_id, conversation_id, sender_role, sender_user_id, body, created_at)
             VALUES ($1, $2, $3, $4, $5, NOW())`,
            [
              request.id,
              resolvedConversationId,
              isRequester ? 'requester' : (isAdmin ? 'admin' : 'artisan'),
              actor.userId || null,
              closureNote,
            ]
          );
        }
      } else if (reason === 'no_works') {
        const allowedNoWorks = isRequester && ['diagnosed', 'works_proposed'].includes(request.status) && request.diagnosis;
        if (!allowedNoWorks && !isAdmin) {
          throw new RequestError(409, 'La clôture sans travaux nécessite un diagnostic préalable.');
        }
      } else {
        throw new RequestError(400, 'Motif de clôture invalide.');
      }

      await client.query(`UPDATE service_request_proposals SET state='withdrawn' WHERE request_id=$1 AND state='active'`, [request.id]);
      
      const closedRow = (await client.query(
        `UPDATE service_requests 
         SET status = 'closed', closure_reason = $2, updated_at = NOW() 
         WHERE id = $1 
         RETURNING id, status, closure_reason, assigned_artisan_id`,
        [request.id, reason]
      )).rows[0];

      return {
        ...closedRow,
        notificationSenderRole: isRequester ? 'requester' : (isAdmin ? 'admin' : 'artisan'),
        eligible_for_review: reason === 'works_completed' && Boolean(closedRow.assigned_artisan_id),
        contact_email: request.contact_email,
        contact_name: request.contact_name,
        address: request.address,
        trade: request.trade,
        creator_user_id: request.creator_user_id,
      };
    });
    const { notificationSenderRole, ...updated } = closure;

    notifyServiceRequestActivity(db, {
      requestId: req.params.id,
      conversationId: resolvedConversationId,
      senderUserId: actor.userId || null,
      senderRole: notificationSenderRole,
      type: 'SERVICE_REQUEST_COMPLETED',
      title: 'Intervention validée & clôturée ✅',
      message: updated.closure_reason === 'works_completed'
        ? '✅ Intervention validée : les travaux ont été acceptés et le chantier est officiellement clôturé.'
        : 'La demande a été clôturée suite au diagnostic.',
      eventKey: `close:${req.params.id}`
    }).catch(error => req.log.warn(error));

    // Envoi de l'email officiel de confirmation de clôture au client avec invitation à noter l'artisan
    const clientEmail = (updated.contact_email || '').trim();
    if (updated.closure_reason === 'works_completed' && clientEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail)) {
      try {
        let artisanName = 'Votre artisan';
        if (updated.assigned_artisan_id) {
          const artisanRes = await db.query(
            'SELECT company_name FROM artisans WHERE user_id = $1 LIMIT 1',
            [updated.assigned_artisan_id]
          );
          if (artisanRes.rows[0]?.company_name) {
            artisanName = artisanRes.rows[0].company_name;
          }
        }

        const acceptedProposal = await db.query(
          `SELECT amount_cents FROM service_request_proposals WHERE request_id = $1 AND state = 'accepted' ORDER BY id DESC LIMIT 1`,
          [req.params.id]
        );
        const price = acceptedProposal.rows[0]?.amount_cents != null 
          ? Number((acceptedProposal.rows[0].amount_cents / 100).toFixed(2)) 
          : null;

        const frontendUrl = (process.env.FRONTEND_URL || 'https://services.nicehub.app').replace(/\/$/, '');
        const trackUrl = actor.token 
          ? `${frontendUrl}/demande/${actor.token}` 
          : (updated.public_token
            ? `${frontendUrl}/demande/${updated.public_token}`
            : (updated.creator_user_id ? `${frontendUrl}/intervention/${req.params.id}` : `${frontendUrl}/demande/${actor.token || ''}`));

        const clientFirstName = (updated.contact_name || '').trim().split(/\s+/)[0] || 'Client';

        await enqueueEmailDelivery(db, {
          to: clientEmail,
          template: 'client-intervention-completed',
          eventKey: `sr-completed:${req.params.id}:${Date.now()}`,
          data: {
            clientFirstName,
            artisanName,
            pickup: updated.address,
            trade: updated.trade,
            trackUrl,
            shortCode: `#${req.params.id}`,
            price,
            completedAt: new Date().toISOString(),
          },
        });
        processNotificationOutbox({ limit: 10 }).catch(err => {
          req.log.warn?.('[close] Outbox warning:', err.message);
        });
      } catch (mailErr) {
        req.log.warn?.('[close] Failed to enqueue completion email:', mailErr.message);
      }
    }

    return updated;
  });

  // ── DÉPÔT D'AVIS & NOTATION POST-CLÔTURE (CLIENT) ──
  dual('post', '/review', async (req, reply, actor) => {
    const request = await loadRequest(req.params.id);
    if (!request) throw new RequestError(404, 'Demande introuvable.');
    const actorInfo = await actorFor(request, actor);
    if (!actorInfo.requester && !actor.admin) {
      throw new RequestError(403, 'Seul le demandeur peut laisser un avis sur cette intervention.');
    }
    if (request.status !== 'closed' || !request.assigned_artisan_id) {
      throw new RequestError(409, 'L\'intervention doit être clôturée pour déposer une évaluation.');
    }

    const rating = parseInt(req.body?.rating, 10);
    if (Number.isNaN(rating) || rating < 1 || rating > 5) {
      throw new RequestError(400, 'Une note globale comprise entre 1 et 5 étoiles est requise.');
    }

    const qualityRating = req.body?.quality_rating ? Math.max(1, Math.min(5, parseInt(req.body.quality_rating, 10))) : rating;
    const punctualityRating = req.body?.punctuality_rating ? Math.max(1, Math.min(5, parseInt(req.body.punctuality_rating, 10))) : rating;
    const cleanlinessRating = req.body?.cleanliness_rating ? Math.max(1, Math.min(5, parseInt(req.body.cleanliness_rating, 10))) : rating;
    const comment = req.body?.comment ? String(req.body.comment).trim().slice(0, 1000) : null;
    const reviewerName = request.contact_name ? request.contact_name.trim() : 'Client NiceHub';

    const reviewRes = await db.query(
      `INSERT INTO service_request_reviews
         (request_id, artisan_id, reviewer_user_id, reviewer_name, rating,
          quality_rating, punctuality_rating, cleanliness_rating, comment, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
       ON CONFLICT (request_id, artisan_id) DO UPDATE SET
         rating = EXCLUDED.rating,
         quality_rating = EXCLUDED.quality_rating,
         punctuality_rating = EXCLUDED.punctuality_rating,
         cleanliness_rating = EXCLUDED.cleanliness_rating,
         comment = EXCLUDED.comment,
         created_at = NOW()
       RETURNING *`,
      [
        request.id,
        request.assigned_artisan_id,
        actor.userId || null,
        reviewerName,
        rating,
        qualityRating,
        punctualityRating,
        cleanlinessRating,
        comment,
      ]
    );

    // Trouver la conversation pour insérer le message d'avis dans le fil
    const convRes = await db.query(
      `SELECT id FROM service_request_conversations 
       WHERE request_id = $1 AND candidate_user_id = $2 
       LIMIT 1`,
      [request.id, request.assigned_artisan_id]
    );
    let resolvedConversationId = convRes.rows[0]?.id || null;
    if (!resolvedConversationId) {
      const fallbackConv = await db.query(
        `SELECT id FROM service_request_conversations WHERE request_id = $1 ORDER BY id ASC LIMIT 1`,
        [request.id]
      );
      resolvedConversationId = fallbackConv.rows[0]?.id || null;
    }

    const reviewStars = '★'.repeat(rating) + '☆'.repeat(5 - rating);
    const reviewMessageBody = `⭐ Avis client : ${rating}/5 (${reviewStars})${comment ? `\n« ${comment} »` : ''}`;

    if (resolvedConversationId) {
      await db.query(
        `INSERT INTO service_request_messages(request_id, conversation_id, sender_role, sender_user_id, body, created_at)
         VALUES ($1, $2, 'requester', $3, $4, NOW())`,
        [
          request.id,
          resolvedConversationId,
          actor.userId || null,
          reviewMessageBody,
        ]
      );
    }

    // Notifier l'artisan de la réception de son avis
    notifyServiceRequestActivity(db, {
      requestId: req.params.id,
      conversationId: resolvedConversationId,
      senderUserId: actor.userId || null,
      senderRole: 'requester',
      type: 'SERVICE_REQUEST_REVIEW_SUBMITTED',
      title: `Nouvel avis client : ${'⭐'.repeat(rating)}`,
      message: comment 
        ? `${reviewerName} a noté votre prestation ${rating}/5 : « ${comment} »`
        : `${reviewerName} vous a attribué la note de ${rating}/5 pour cette intervention.`,
      eventKey: `review:${req.params.id}`
    }).catch(error => req.log.warn(error));

    // Recalculer le profil de réputation à jour
    const reputation = await getArtisanReputation(request.assigned_artisan_id);

    return {
      success: true,
      review: reviewRes.rows[0],
      reputation,
    };
  });

  // ── SIGNALER UN LITIGE / PROBLÈME ──
  dual('post', '/dispute', async (req, reply, actor) => {
    const updated = await transaction(async client => {
      const request = await loadRequest(req.params.id, client, true);
      if (!request) throw new RequestError(404, 'Demande introuvable.');
      const actorInfo = await actorFor(request, actor);
      const isAssigned = actor.userId && request.assigned_artisan_id === actor.userId;
      if (!actorInfo.requester && !isAssigned && !actor.admin) {
        throw new RequestError(403, 'Action réservée aux participants du dossier.');
      }
      const reason = req.body?.reason ? String(req.body.reason).trim() : 'Désaccord sur la réalisation des travaux';
      const res = await client.query(
        `UPDATE service_requests 
         SET status = 'disputed', closure_reason = $2, updated_at = NOW() 
         WHERE id = $1 
         RETURNING id, status, closure_reason`,
        [request.id, reason]
      );
      return res.rows[0];
    });

    notifyServiceRequestActivity(db, {
      requestId: req.params.id,
      senderUserId: actor.userId || null,
      senderRole: actorInfo.requester ? 'requester' : (isAssigned ? 'artisan' : 'admin'),
      type: 'SERVICE_REQUEST_DISPUTED',
      title: 'Signalement / Litige ouvert ⚠️',
      message: `Un problème a été signalé sur l'intervention #${req.params.id}. L'équipe NiceHub Services prend en charge la médiation.`,
      eventKey: `dispute:${req.params.id}`
    }).catch(error => req.log.warn(error));

    return updated;
  });

  dual('get', '/invoice-draft', async (req, reply, rawActor) => {
    const request = await loadRequest(req.params.id);
    if (!request) throw new RequestError(404, 'Demande introuvable.');
    const actor = await actorFor(request, rawActor);
    const isAssigned = actor.userId && request.assigned_artisan_id === actor.userId;
    if (!actor.requester && !actor.admin && !isAssigned) {
      throw new RequestError(403, 'Accès réservé aux parties du dossier.');
    }
    if (request.creator_kind !== 'artisan' || !request.accepted_works_proposal_id) {
      throw new RequestError(404, 'Aucun devis de travaux accepté sur ce dossier.');
    }
    const propRes = await db.query(
      `SELECT id, version, amount_cents, quote_snapshot, created_at, accepted_at, author_user_id
       FROM service_request_proposals
       WHERE id = $1 AND request_id = $2 AND kind = 'works' AND state = 'accepted' AND author_user_id = $3`,
      [request.accepted_works_proposal_id, request.id, request.assigned_artisan_id]
    );
    if (!propRes.rowCount) throw new RequestError(404, 'Proposition introuvable.');
    const proposal = propRes.rows[0];
    const snapshot = proposal.quote_snapshot;
    const totalHt = snapshot?.document?.total_ht ?? null;
    const vatRate = snapshot?.document?.vat_rate ?? null;
    const vatAmount = snapshot?.document?.vat_amount ?? null;
    const totalTtc = snapshot?.document?.total_ttc ?? (proposal.amount_cents / 100);
    let issuer = snapshot?.issuer || null;
    let clientProfile = snapshot?.client || null;

    if (!issuer || !issuer.company_name || issuer.company_name === 'Artisan') {
      const issuerRes = await db.query(
        `SELECT a.company_name, a.siret, a.location->>'address' AS address
         FROM artisans a WHERE a.user_id = $1 LIMIT 1`,
        [proposal.author_user_id || request.assigned_artisan_id]
      );
      if (issuerRes.rowCount && issuerRes.rows[0].company_name) {
        issuer = {
          company_name: issuerRes.rows[0].company_name,
          siret: issuerRes.rows[0].siret || null,
          address: issuerRes.rows[0].address || null,
        };
      } else {
        issuer = issuer || {
          company_name: 'Artisan Sous-traitant',
          siret: null,
        };
      }
    }

    if (!clientProfile || !clientProfile.company_name || clientProfile.company_name === 'Client') {
      const clientRes = await db.query(
        `SELECT a.company_name, a.siret, a.location->>'address' AS address
         FROM artisans a WHERE a.user_id = $1 LIMIT 1`,
        [request.creator_user_id]
      );
      if (clientRes.rowCount && clientRes.rows[0].company_name) {
        clientProfile = {
          company_name: clientRes.rows[0].company_name,
          siret: clientRes.rows[0].siret || null,
          address: clientRes.rows[0].address || null,
        };
      } else {
        clientProfile = clientProfile || {
          company_name: 'Client Donneur d Ordre',
          siret: null,
        };
      }
    }

    return {
      invoice_proforma_ref: `PROFORMA-NHS-${request.id}`,
      status: 'draft_unissued',
      legal_notice: 'Synthèse du devis travaux accepté. Document non fiscal : ni exécution ni somme exigible attestées. Régime de TVA à qualifier avant facturation.',
      vat_regime: 'pending_review',
      request: {
        id: request.id,
        status: request.status,
        closure_reason: request.closure_reason,
        works_at: request.works_at,
        visit_at: request.visit_at,
      },
      proposal: {
        id: proposal.id,
        version: proposal.version,
        accepted_at: proposal.accepted_at,
      },
      quote_snapshot: snapshot,
      amounts: {
        basis: 'accepted_quote',
        total_ht: totalHt,
        vat_rate: vatRate,
        vat_amount: vatAmount,
        total_ttc: totalTtc,
        payable_amount: null,
      },
      issuer,
      client: clientProfile,
    };
  });

  dual('post', '/proposals/:proposalId/refuse', async (req,reply,actor) => {
    await transaction(async client => {
      const request = await loadRequest(req.params.id,client,true);
      if (!request || !(await actorFor(request,actor)).requester) throw new RequestError(403,'Refus réservé au demandeur.');
      const result = await client.query(`UPDATE service_request_proposals SET state='withdrawn' WHERE request_id=$1 AND id=$2 AND state='active' RETURNING id, author_user_id`,[request.id,req.params.proposalId]);
      if (!result.rowCount) throw new RequestError(409,'Proposition déjà traitée.');
      await client.query('UPDATE service_requests SET updated_at=now() WHERE id=$1', [request.id]);

      await notifyProposalRefused(client, {
        requestId: request.id,
        proposalId: result.rows[0].id,
        authorUserId: result.rows[0].author_user_id,
        senderUserId: actor.userId || null,
      });
    });
    processNotificationOutbox({ limit: 10 }).catch(() => {});
    return {refused:true};
  });

  dual('post', '/conversations', async (req, reply, rawActor) => {
    const conversation = await transaction(async client => {
      const request = await loadRequest(req.params.id, client, true);
      if (!request) throw new RequestError(404, 'Demande introuvable.');
      const actor = await actorFor(request, rawActor);
      const candidate = actor.requester ? req.body?.candidate_user_id : (req.body?.candidate_user_id || actor.userId);
      return ensureConversation(request, candidate, client, Boolean(actor.admin));
    });
    return reply.code(201).send(conversation);
  });

  dual('get', '/conversations/:conversationId/messages', async (req, reply, actor) => {
    const request = await loadRequest(req.params.id);
    if (!request) throw new RequestError(404, 'Demande introuvable.');
    const { actor: reader } = await conversationAccess(
      request, req.params.conversationId, actor, db, false);
    const result = await db.query(`SELECT id,conversation_id,sender_role,sender_user_id,body,created_at,read_at
      FROM service_request_messages WHERE request_id=$1 AND conversation_id=$2 ORDER BY id`,
      [request.id, req.params.conversationId]);
    const messages = result.rows.map(item => ({ ...item, is_mine: item.sender_role === 'requester'
      ? reader.requester : Boolean(reader.userId && item.sender_user_id === reader.userId) }));
    if (req.query?.include_activity === '1') {
      return { messages, request_updated_at: request.updated_at };
    }
    return messages;
  });

  dual('post', '/messages', async (req, reply, actor) => {
    const body = String(req.body?.body || '').trim();
    if (!body || body.length > 4000) throw new RequestError(400, 'Message invalide.');
    const message = await transaction(async client => {
      const request = await loadRequest(req.params.id, client, true);
      if (!request) throw new RequestError(404, 'Demande introuvable.');
      const access = await conversationAccess(request, req.body?.conversation_id, actor, client, true);
      return (await client.query(`INSERT INTO service_request_messages(request_id,conversation_id,sender_role,sender_user_id,body)
        VALUES($1,$2,$3,$4,$5) RETURNING id,conversation_id,sender_role,sender_user_id,body,created_at`,
        [request.id, access.conversation.id, access.actor.requester ? 'requester' : actor.admin ? 'admin' : 'artisan', actor.userId || null, body])).rows[0];
    });
    notifyServiceRequestActivity(db, {
      requestId: req.params.id,
      conversationId: message.conversation_id,
      senderUserId: actor.userId || null,
      senderRole: message.sender_role,
      type: 'SERVICE_REQUEST_MESSAGE',
      title: 'Nouveau message',
      message: body,
      eventKey: `message:${message.id}`
    }).catch(error => req.log.warn(error));
    return reply.code(201).send({ ...message, is_mine: true });
  });

  dual('post', '/conversations/:conversationId/read', async (req, reply, actor) => {
    const throughId = Number(req.body?.through_id);
    if (!Number.isSafeInteger(throughId) || throughId <= 0) {
      throw new RequestError(400, 'Dernier message affiché requis.');
    }
    const request = await loadRequest(req.params.id);
    if (!request) throw new RequestError(404, 'Demande introuvable.');
    const { conversation, actor: reader } = await conversationAccess(
      request, req.params.conversationId, actor, db, false);
    // Admin access is supervisory; it must never create a receipt on behalf of
    // either participant. The requester's public token is also a valid reader.
    if (reader.admin && !reader.requester && reader.userId !== conversation.candidate_user_id) {
      throw new RequestError(403, 'Accusé de lecture réservé aux participants.');
    }
    const senderRole = reader.requester ? 'artisan' : 'requester';
    const result = await db.query(`UPDATE service_request_messages SET read_at=now()
      WHERE request_id=$1 AND conversation_id=$2 AND sender_role=$3 AND id<=$4 AND read_at IS NULL`,
      [request.id, conversation.id, senderRole, throughId]);
    if (reader.userId) {
      await resetServiceRequestInboxUnread(reader.userId, request.id, conversation.candidate_user_id);
    }
    return { read: true, updated: result.rowCount };
  });

  async function optimizePhoto(bytes) {
    if (bytes.length > 4 * 1024 * 1024) throw new RequestError(400, 'Photo limitée à 4 Mo.');
    const metadata = await sharp(bytes).metadata();
    if (!['jpeg','png','webp','heif','heic'].includes(metadata.format) || !metadata.width || !metadata.height || metadata.width*metadata.height > 25_000_000) {
      throw new RequestError(400, 'Photo trop grande ou format non autorisé.');
    }
    let normalized;
    for (const [size, quality] of [[1600,74],[1400,68],[1200,60],[1000,52],[800,45]]) {
      normalized = await sharp(bytes).rotate().resize({ width:size,height:size,fit:'inside',withoutEnlargement:true }).webp({quality}).toBuffer();
      if (normalized.length <= 500_000) break;
    }
    if (normalized.length > 500_000) throw new RequestError(400, 'Image trop détaillée : choisissez une autre photo.');
    let thumbnail;
    for (const [size, quality] of [[320,65],[280,55],[240,45]]) {
      thumbnail = await sharp(normalized).resize({width:size,height:size,fit:'inside',withoutEnlargement:true}).webp({quality}).toBuffer();
      if (thumbnail.length <= 50_000) break;
    }
    if (thumbnail.length > 50_000) throw new RequestError(400, 'Vignette trop volumineuse.');
    return { normalized, thumbnail };
  }

  dual('post', '/photos', async (req, reply, actor) => {
    const conversationId = req.query?.conversation_id || null;
    let normalizedBytes;
    let thumbnailBytes = null;
    let mimeType = 'image/webp';
    let isPdf = false;
    try {
      const part = await req.file();
      if (!part) throw new RequestError(400, 'Fichier ou photo requis.');
      const rawBytes = await part.toBuffer();
      const filename = (part.filename || '').toLowerCase();
      isPdf = part.mimetype === 'application/pdf' || filename.endsWith('.pdf');
      if (isPdf) {
        if (rawBytes.length > 10 * 1024 * 1024) throw new RequestError(400, 'Document PDF limité à 10 Mo.');
        normalizedBytes = rawBytes;
        thumbnailBytes = null;
        mimeType = 'application/pdf';
      } else {
        const optimized = await optimizePhoto(rawBytes);
        normalizedBytes = optimized.normalized;
        thumbnailBytes = optimized.thumbnail;
        mimeType = 'image/webp';
      }
    } catch (error) { throw new RequestError(400, error instanceof RequestError ? error.message : 'Fichier illisible.'); }
    const photo = await transaction(async client => {
      const request = await loadRequest(req.params.id, client, true);
      if (!request) throw new RequestError(404, 'Demande introuvable.');
      const normalizedActor = await actorFor(request, actor);
      if (['closed','cancelled'].includes(request.status)) throw new RequestError(409, 'Dossier fermé.');
      if (conversationId) await conversationAccess(request, conversationId, actor, client, true);
      else if (!normalizedActor.requester) throw new RequestError(403, 'Photo initiale réservée au demandeur.');
      const count = await client.query(`SELECT count(*)::int AS n FROM service_request_photos
        WHERE request_id=$1 AND conversation_id IS NOT DISTINCT FROM $2::bigint`, [request.id,conversationId]);
      if (count.rows[0].n >= (conversationId ? 10 : 3)) throw new RequestError(400, conversationId ? 'Dix fichiers maximum par conversation.' : 'Trois photos initiales maximum.');
      const photo = (await client.query(`INSERT INTO service_request_photos(request_id,conversation_id,sender_role,sender_user_id,mime_type,bytes,thumbnail_bytes)
        VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,conversation_id,mime_type,sender_role,sender_user_id`,
        [request.id,conversationId,normalizedActor.requester ? 'requester' : actor.admin ? 'admin' : 'artisan',actor.userId || null,mimeType,normalizedBytes,thumbnailBytes])).rows[0];
      await client.query('UPDATE service_requests SET updated_at=now() WHERE id=$1', [request.id]);
      return photo;
    });
    if (photo.conversation_id) {
      notifyServiceRequestActivity(db, {
        requestId: req.params.id,
        conversationId: photo.conversation_id,
        senderUserId: actor.userId || null,
        senderRole: photo.sender_role,
        type: isPdf ? 'SERVICE_REQUEST_DOCUMENT' : 'SERVICE_REQUEST_PHOTO',
        title: isPdf ? 'Nouveau document partagé' : 'Nouvelle photo partagée',
        message: isPdf ? 'Un nouveau document a été ajouté dans votre dossier.' : 'Une nouvelle photo a été ajoutée dans votre dossier.',
        eventKey: `photo:${photo.id}`
      }).catch(error => req.log.warn(error));
    }
    return reply.code(201).send({ ...photo,is_mine:true,shared_conversation_ids:[] });
  });

  async function photoAccess(req, actor) {
    const request = await loadRequest(req.params.id);
    if (!request) throw new RequestError(404, 'Demande introuvable.');
    const normalized = await actorFor(request,actor);
    const result = await db.query(`SELECT p.* FROM service_request_photos p WHERE p.request_id=$1 AND p.id=$2 AND
      ($3::boolean OR EXISTS(SELECT 1 FROM service_request_conversations c WHERE c.request_id=p.request_id AND c.candidate_user_id=$4 AND
        (c.id=p.conversation_id OR EXISTS(SELECT 1 FROM service_request_photo_shares s WHERE s.photo_id=p.id AND s.conversation_id=c.id))))`,
      [request.id,req.params.photoId,normalized.requester || Boolean(actor.admin),actor.userId || null]);
    if (!result.rowCount) throw new RequestError(404, 'Photo introuvable.');
    return {request,actor:normalized,photo:result.rows[0]};
  }

  dual('get', '/photos/:photoId', async (req,reply,actor) => {
    const {photo} = await photoAccess(req,actor);
    const mimeType = photo.mime_type || 'image/webp';
    let bytes = photo.bytes;
    if (req.query?.thumbnail === '1' && mimeType !== 'application/pdf') {
      bytes = photo.thumbnail_bytes;
      if (!bytes) {
        // Historical photos are not re-attributed; generate their thumbnail lazily.
        bytes = await sharp(photo.bytes).resize({width:320,height:320,fit:'inside',withoutEnlargement:true}).webp({quality:60}).toBuffer();
        await db.query('UPDATE service_request_photos SET thumbnail_bytes=$2 WHERE id=$1 AND thumbnail_bytes IS NULL',[photo.id,bytes]);
      }
    }
    return reply.type(mimeType).send(bytes);
  });

  dual('post', '/photos/:photoId/share', async (req,reply,actor) => {
    return transaction(async client => {
      const request = await loadRequest(req.params.id,client,true);
      if (!request || !(await actorFor(request,actor)).requester) throw new RequestError(403, 'Partage réservé au demandeur.');
      await conversationAccess(request,req.body?.conversation_id,actor,client,true);
      const photo = await client.query('SELECT id FROM service_request_photos WHERE id=$1 AND request_id=$2 AND conversation_id IS NULL',[req.params.photoId,request.id]);
      if (!photo.rowCount) throw new RequestError(404,'Photo initiale introuvable.');
      await client.query(`INSERT INTO service_request_photo_shares(photo_id,conversation_id,request_id) VALUES($1,$2,$3)
        ON CONFLICT DO NOTHING`,[req.params.photoId,req.body.conversation_id,request.id]);
      await client.query('UPDATE service_requests SET updated_at=now() WHERE id=$1', [request.id]);
      return {shared:true};
    });
  });

  dual('delete', '/photos/:photoId', async (req,reply,actor) => {
    const access = await photoAccess(req,actor);
    if (!access.actor.requester && (!actor.userId || access.photo.sender_user_id !== actor.userId)) throw new RequestError(403,'Suppression non autorisée.');
    if (access.photo.conversation_id) await conversationAccess(access.request,access.photo.conversation_id,actor,db,true);
    await transaction(async client => {
      await client.query('DELETE FROM service_request_photos WHERE id=$1',[access.photo.id]);
      await client.query('UPDATE service_requests SET updated_at=now() WHERE id=$1',[access.request.id]);
    });
    return {deleted:true};
  });
}
