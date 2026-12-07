import { eligibleProfessionalSql } from './serviceRequestAccess.js';
import { sendNotification } from './notifications.js';
import { enqueueEmailDelivery, processNotificationOutbox } from './notificationOutbox.js';
import { serviceRequestRegionDepartments, artisanServiceRequestDepartmentSql } from './serviceRequestGeography.js';
import { getFirebaseAdmin } from './push.js';

const TRADE_LABELS = {
  plumber: { label: 'Plomberie', emoji: '🔧' },
  locksmith: { label: 'Serrurerie', emoji: '🔑' },
  electrician: { label: 'Électricité', emoji: '⚡️' },
  painter: { label: 'Peinture', emoji: '🎨' },
  hvac: { label: 'Climatisation & Chauffage', emoji: '❄️' },
  glazier: { label: 'Vitrerie', emoji: '🪟' },
  carpenter: { label: 'Menuiserie', emoji: '🪵' },
  mason: { label: 'Maçonnerie', emoji: '🧱' },
  roofer: { label: 'Couverture / Toiture', emoji: '🏠' },
  landscaper: { label: 'Espaces verts / Paysagisme', emoji: '🌿' },
  handyman: { label: 'Bricolage & Multi-services', emoji: '🔨' },
};

function extractCityOrDept(address) {
  if (!address || typeof address !== 'string') return '';
  const cpMatch = address.match(/\b([0-9]{5})\s+([A-Za-zÀ-ÿ\-]+)/);
  if (cpMatch) {
    return `${cpMatch[2]} (${cpMatch[1]})`;
  }
  return '';
}

function formatTimingNotification(timing) {
  switch (String(timing || '').toLowerCase()) {
    case 'urgent':
    case 'emergency':
      return '⚡ Urgent (<24h)';
    case 'soon':
      return '⏱️ Sous 48h - 72h';
    case 'scheduled':
      return '📅 Sur rendez-vous';
    case 'flexible':
      return '🌱 Flexible';
    default:
      return '⚡ Urgent (<24h)';
  }
}

/**
 * Notifie les artisans du métier concerné (ciblés par région) et les administrateurs
 * lors de la publication d'une nouvelle intervention (service_request).
 */
export async function notifyNewServiceRequest(dbClient, {
  id,
  trade,
  specialty = null,
  need = '',
  address = '',
  contact_name = '',
  creator_user_id = null,
  contact_email = null,
  timing = null,
}) {
  try {
    if (!trade) return { success: true, count: 0 };
    const state = await dbClient.query(`SELECT 1 FROM service_requests WHERE id=$1 AND trade=$2 AND assigned_artisan_id IS NULL AND status IN ('open','visit_proposed','works_proposed')`, [id,trade]);
    if (!state.rowCount) return { success: true, count: 0 };
    const meta = TRADE_LABELS[trade] || { label: trade || 'Services', emoji: '🛠️' };
    const shortCode = `NHS-2610-${1000 + Number(id)}`;
    const locationStr = extractCityOrDept(address);
    const timingBadge = formatTimingNotification(timing);
    const notificationTitle = locationStr
      ? `${meta.emoji} ${meta.label} · ${locationStr}`
      : `${meta.emoji} Nouvelle demande ${meta.label}`;
    const notificationMessage = `${timingBadge} — Nouvelle opportunité disponible sur votre Radar. Ouvrez pour vous positionner.`;

    // 1. Artisans éligibles vérifiés dans ce corps de métier, ciblés par région
    const regionDepts = serviceRequestRegionDepartments(address);
    // No national fallback: unresolved requests still notify supervising admins.
    let artisansRes = { rows: [] };
    if (regionDepts.length > 0) {
      const artisanParams = [trade];
      let paramIdx = 2;
      let creatorFilter = '';
      if (creator_user_id) {
        creatorFilter = `AND d.user_id != $${paramIdx}::uuid`;
        artisanParams.push(creator_user_id);
        paramIdx++;
      }
      const deptFilter = `AND ${artisanServiceRequestDepartmentSql('d')} = ANY($${paramIdx}::text[])`;
      artisanParams.push(regionDepts);
      paramIdx++;

      let emailFilter = '';
      if (contact_email && typeof contact_email === 'string' && contact_email.trim()) {
        emailFilter = `AND LOWER(u.email) != LOWER($${paramIdx})`;
        artisanParams.push(contact_email.trim());
        paramIdx++;
      }

      const artisanQuery = `
        SELECT d.user_id, u.email
        FROM artisans d
        JOIN auth.users u ON u.id = d.user_id
        WHERE ${eligibleProfessionalSql('d', '$1')}
          ${creatorFilter}
          ${deptFilter}
          ${emailFilter}
      `;
      artisansRes = await dbClient.query(artisanQuery, artisanParams);
    }

    // 2. Administrateurs superviseurs de la plateforme
    const adminQuery = `
      SELECT id as user_id, email
      FROM public.users
      WHERE role = 'admin'
    `;
    const adminRes = await dbClient.query(adminQuery);

    // Rassembler tous les destinataires uniques
    const recipients = new Map();
    for (const row of artisansRes.rows) {
      recipients.set(row.user_id, { userId: row.user_id, email: row.email, isAdmin: false });
    }
    for (const row of adminRes.rows) {
      recipients.set(row.user_id, { userId: row.user_id, email: row.email, isAdmin: true });
    }

    console.log(`[notifyNewServiceRequest] Dispatching notifications for #${id} (${meta.label}) to ${recipients.size} recipient(s)...`);

    for (const [userId, rec] of recipients.entries()) {
      try {
        await sendNotification(userId, {
          type: 'INTERVENTION_AVAILABLE',
          interventionId: null,
          shortCode,
          message: notificationMessage,
          metadata: {
            title: notificationTitle,
            serviceRequestId: id,
            shortCode,
            trade,
            specialty,
            timing,
            location: locationStr,
            targetType: 'service_request',
            isAdmin: rec.isAdmin
          },
          eventKey: `sr-avail:${id}:${userId}`,
          deferDelivery: true,
        });
      } catch (err) {
        console.warn(`[notifyNewServiceRequest] Failed to send notification to user ${userId}:`, err.message);
      }
    }

    // Traiter l'outbox immédiatement pour déclencher les push FCM / APNS sans attendre un cron
    try {
      await processNotificationOutbox({ limit: 30 });
    } catch (outboxErr) {
      console.warn('[notifyNewServiceRequest] Outbox immediate processing warning:', outboxErr.message);
    }

    return { success: true, count: recipients.size };
  } catch (error) {
    console.error('[notifyNewServiceRequest] Global error:', error.message);
    return { success: false, error: error.message };
  }
}

// Private activity notifications contain only a target, never message text, photos,
// price, address or contact details. Public-only requesters follow their private link.
export async function notifyServiceRequestActivity(dbClient, {
  requestId,
  conversationId = null,
  candidateUserId = null,
  senderUserId = null,
  senderRole = null,
  trackUrl: customTrackUrl = null,
  eventKey,
  type = 'SERVICE_REQUEST_UPDATED',
  title = null,
  message = null,
}) {
  const row = (await dbClient.query(`SELECT r.id, r.creator_user_id, r.assigned_artisan_id, r.need, r.trade, r.address,
    r.contact_email, r.contact_name, r.public_token, r.public_token_hash,
    COALESCE(c.candidate_user_id,$3::uuid) AS candidate_user_id,
    c.id AS resolved_conversation_id
    FROM service_requests r LEFT JOIN service_request_conversations c ON c.request_id=r.id AND (c.id=$2 OR ($2 IS NULL AND c.candidate_user_id=COALESCE($3::uuid, r.assigned_artisan_id)))
    WHERE r.id=$1`,[requestId,conversationId,candidateUserId])).rows[0];
  if (!row) return;

  const tradeMap = {
    plumber: 'Plomberie',
    electrician: 'Électricité',
    locksmith: 'Serrurerie',
    painter: 'Peinture',
    glazier: 'Vitrerie',
    handyman: 'Dépannage & Bricolage',
    mason: 'Maçonnerie',
    carpenter: 'Menuiserie',
    roofer: 'Couverture',
    hvac: 'Climatisation',
  };
  const humanTrade = tradeMap[row.trade] || row.trade || 'Intervention';
  const shortCode = `#${requestId}`;
  const city = row.address ? (row.address.includes(',') ? row.address.split(',').pop().trim() : row.address.trim()) : '';

  const recipients = new Set([row.creator_user_id,row.candidate_user_id || row.assigned_artisan_id]);
  recipients.delete(null); recipients.delete(senderUserId);

  const rawNotificationMessage = message || 'Votre demande de services a été mise à jour. Ouvrez le dossier pour consulter les échanges.';
  const enrichedTitle = title ? `${title} · ${shortCode}` : `Intervention ${shortCode} (${humanTrade})`;
  const enrichedMessage = `[${shortCode} · ${humanTrade}${city ? ` · ${city}` : ''}] ${rawNotificationMessage}`;

  const effectiveConversationId = conversationId || row.resolved_conversation_id;
  await Promise.allSettled([...recipients].map(userId => sendNotification(userId, {
    type,
    interventionId: null,
    message: enrichedMessage,
    metadata: {
      targetType: 'service_request',
      serviceRequestId: requestId,
      service_request_id: requestId,
      shortCode,
      trade: row.trade,
      title: enrichedTitle,
      ...(effectiveConversationId ? { conversationId: effectiveConversationId, conversation_id: effectiveConversationId } : {}),
    },
    eventKey: `sr-activity:${eventKey}:${userId}`,
  })));

  // Alerte email client : UNIQUEMENT si l'activité provient d'un artisan ou d'un administrateur.
  // Ne JAMAIS notifier le client par email pour ses propres actions / messages sortants.
  const isSenderRequester = senderRole === 'requester'
    || Boolean(row.creator_user_id && senderUserId && senderUserId === row.creator_user_id)
    || (!senderUserId && senderRole !== 'artisan' && senderRole !== 'admin');

  const isFromArtisanOrAdmin = !isSenderRequester && (
    senderRole === 'artisan' || senderRole === 'admin' ||
    Boolean(senderUserId && (!row.creator_user_id || senderUserId !== row.creator_user_id))
  );

  const isTargetingClient = isFromArtisanOrAdmin && !isSenderRequester;
  const isClientActivity = ['SERVICE_REQUEST_MESSAGE', 'SERVICE_REQUEST_VISIT_PROPOSED', 'SERVICE_REQUEST_WORKS_PROPOSED'].includes(type);

  // Check if registered user has silenced email notifications
  let isEmailsMuted = false;
  if (row.creator_user_id) {
    try {
      const uRes = await dbClient.query(
        `SELECT COALESCE((raw_user_meta_data->>'emails_muted')::boolean, false) AS emails_muted
         FROM auth.users WHERE id = $1`,
        [row.creator_user_id]
      );
      isEmailsMuted = Boolean(uRes.rows[0]?.emails_muted);
    } catch (_) {}
  }

  // In-app registered users (artisans & registered clients) already receive push notifications & realtime in-app messages.
  // Chat messages ('SERVICE_REQUEST_MESSAGE') must NOT trigger emails to registered users (only public guest requesters without an account).
  const shouldSendActivityEmail = isTargetingClient && isClientActivity && !isEmailsMuted && (
    type !== 'SERVICE_REQUEST_MESSAGE' || !row.creator_user_id
  );

  if (shouldSendActivityEmail && row.contact_email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.contact_email)) {
    try {
      let artisanName = 'Votre artisan';
      if (senderRole === 'admin') {
        artisanName = 'Support NiceHub Services';
      } else if (senderUserId) {
        const artisanRes = await dbClient.query(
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
          [senderUserId]
        );
        artisanName = artisanRes.rows[0]?.company_name || artisanRes.rows[0]?.artisan_name || 'Votre artisan';
      }

      const clientFirstName = (row.contact_name || '').trim().split(/\s+/)[0] || 'Bonjour';
      const frontendUrl = (process.env.FRONTEND_URL || 'https://services.nicehub.app').replace(/\/$/, '');
      const trackUrl = customTrackUrl
        || (row.public_token ? `${frontendUrl}/demande/${row.public_token}` : `${frontendUrl}/intervention/${requestId}`);

      let activityType = 'message';
      if (type === 'SERVICE_REQUEST_VISIT_PROPOSED') activityType = 'visit_proposed';
      if (type === 'SERVICE_REQUEST_WORKS_PROPOSED') activityType = 'works_proposed';

      await enqueueEmailDelivery(dbClient, {
        to: row.contact_email,
        template: 'client-activity-notification',
        eventKey: `sr-client-activity:${eventKey}:${row.contact_email}`,
        data: {
          clientFirstName,
          artisanName,
          activityType,
          previewText: message || null,
          pickup: row.address,
          trade: row.trade,
          trackUrl,
          shortCode,
        },
      });
      processNotificationOutbox({ limit: 10 }).catch(() => {});
    } catch (mailErr) {
      console.warn('[notifyServiceRequestActivity] Client email alert warning:', mailErr.message);
    }
  }

  // Synchronisation temps réel dans user_inboxes (onglet Messages de l'app mobile)
  try {
    const candidateId = row.candidate_user_id || row.assigned_artisan_id;
    if (candidateId) {
      const admin = await getFirebaseAdmin();
      if (admin?.firestore) {
        const firestore = admin.firestore();
        const entryId = `SR-${requestId}_${candidateId}`;

        const tradeMap = {
          plumber: 'Plomberie',
          electrician: 'Électricité',
          locksmith: 'Serrurerie',
          painter: 'Peinture',
          glazier: 'Vitrerie',
          handyman: 'Dépannage & Bricolage',
          mason: 'Maçonnerie',
          carpenter: 'Menuiserie',
          roofer: 'Couverture',
          hvac: 'Climatisation',
        };
        const humanTrade = tradeMap[row.trade] || row.trade;
        const city = row.address ? (row.address.includes(',') ? row.address.split(',').pop().trim() : row.address.trim()) : '';
        const displayTitle = humanTrade ? (city ? `${humanTrade} • ${city}` : humanTrade) : (row.need || 'Demande d’intervention');

        let artisanName = 'Artisan';
        try {
          const artisanRes = await dbClient.query(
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
            [candidateId]
          );
          artisanName = artisanRes.rows[0]?.company_name || artisanRes.rows[0]?.artisan_name || 'Artisan';
        } catch (_) {}

        const clientName = row.contact_name || row.creator_company_name || 'Client';
        const shortRef = `#${1000 + Number(requestId)}`;

        const activeConversationId = conversationId || row.resolved_conversation_id;
        const entryBase = {
          intervention_id: `SR-${requestId}`,
          service_request_id: requestId,
          thread_id: candidateId,
          ...(activeConversationId ? { conversation_id: String(activeConversationId) } : {}),
          creator_id: row.creator_user_id || 'guest',
          artisan_id: candidateId,
          artisan_name: artisanName,
          client_name: clientName,
          short_ref: shortRef,
          intervention_title: displayTitle,
          intervention_category: row.trade || 'service',
          last_message_preview: (message || notificationMessage).slice(0, 140),
          last_sender_id: senderUserId || null,
          is_service_request: true,
          updated_at: admin.firestore.FieldValue.serverTimestamp(),
        };

        const batch = firestore.batch();
        const isFromCreator = Boolean(senderUserId && row.creator_user_id && senderUserId === row.creator_user_id);
        const isFromArtisan = Boolean(senderUserId && candidateId && senderUserId === candidateId);

        if (row.creator_user_id) {
          batch.set(
            firestore.collection('user_inboxes').doc(row.creator_user_id).collection('entries').doc(entryId),
            {
              ...entryBase,
              role_context: 'partner',
              ...(!isFromCreator
                ? { unread_count: admin.firestore.FieldValue.increment(1) }
                : {}),
            },
            { merge: true }
          );
        }
        batch.set(
          firestore.collection('user_inboxes').doc(candidateId).collection('entries').doc(entryId),
          {
            ...entryBase,
            role_context: 'artisan',
            ...(!isFromArtisan
              ? { unread_count: admin.firestore.FieldValue.increment(1) }
              : {}),
          },
          { merge: true }
        );
        await batch.commit();
      }
    }
  } catch (inboxErr) {
    // Non-blocking inbox sync
  }

  try {
    await processNotificationOutbox({ limit: 10 });
  } catch (outboxErr) {
    // Non-blocking outbox sweep
  }
}

/**
 * Notifie uniquement l'auteur d'une proposition refusée.
 * Zéro montant, zéro information sur les autres offres ou candidats.
 */
export async function notifyProposalRefused(dbClient, {
  requestId,
  proposalId,
  authorUserId,
  senderUserId = null,
}) {
  if (!authorUserId || authorUserId === senderUserId) return;
  const eventKey = `sr-refuse:${proposalId}:${authorUserId}`;
  await sendNotification(authorUserId, {
    type: 'SERVICE_REQUEST_REFUSED',
    interventionId: null,
    message: 'Votre proposition a été déclinée par le demandeur.',
    metadata: {
      targetType: 'service_request',
      serviceRequestId: requestId,
      proposalId,
      title: 'Proposition déclinée',
    },
    eventKey,
  }, dbClient);
}

/**
 * Notifie l'artisan retenu (accord) et informe individuellement chaque candidat écarté (superseded).
 * Zéro fuite de prix, de nom ou d'offre concurrente vers les perdants.
 */
export async function notifyAgreementAndSuperseded(dbClient, {
  requestId,
  acceptedProposalId,
  kind,
  selectedArtisanId,
  senderUserId = null,
}) {
  // 1. Notification de l'artisan sélectionné
  const isVisit = kind === 'visit';
  const selectedEventKey = `sr-agreement:${acceptedProposalId}:${selectedArtisanId}`;
  if (selectedArtisanId && selectedArtisanId !== senderUserId) {
    await sendNotification(selectedArtisanId, {
      type: 'SERVICE_REQUEST_AGREEMENT',
      interventionId: null,
      message: isVisit
        ? 'L’accord pour la visite technique a été validé. Le créneau peut être fixé.'
        : 'L’accord pour la réalisation des travaux a été validé.',
      metadata: {
        targetType: 'service_request',
        serviceRequestId: requestId,
        proposalId: acceptedProposalId,
        title: isVisit ? 'Accord pour visite technique' : 'Accord pour travaux validé',
      },
      eventKey: selectedEventKey,
    }, dbClient);
  }

  // Mettre à jour l'inbox temps réel de l'artisan retenu dans Firestore
  try {
    const admin = await getFirebaseAdmin();
    if (admin?.firestore && selectedArtisanId) {
      const firestore = admin.firestore();
      const entryId = `SR-${requestId}_${selectedArtisanId}`;
      const srRow = (await dbClient.query(`SELECT need, trade, creator_user_id FROM service_requests WHERE id = $1`, [requestId])).rows[0];
      await firestore.collection('user_inboxes').doc(selectedArtisanId).collection('entries').doc(entryId).set({
        intervention_id: `SR-${requestId}`,
        service_request_id: requestId,
        thread_id: selectedArtisanId,
        creator_id: srRow?.creator_user_id || 'guest',
        artisan_id: selectedArtisanId,
        intervention_title: srRow?.need || 'Demande d’intervention',
        intervention_category: srRow?.trade || 'service',
        last_message_preview: isVisit ? '✓ Accord visite technique validé' : '✓ Accord travaux validé',
        last_sender_id: senderUserId || null,
        is_service_request: true,
        role_context: 'artisan',
        updated_at: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }
  } catch (_) {
    // Non-blocking inbox sync
  }

  // 2. Recherche de tous les autres candidats ayant ouvert une conversation ou déposé une offre
  const otherCandidatesRes = await dbClient.query(`
    SELECT DISTINCT candidate_user_id
    FROM (
      SELECT candidate_user_id FROM service_request_conversations WHERE request_id = $1
      UNION
      SELECT author_user_id AS candidate_user_id FROM service_request_proposals WHERE request_id = $1
    ) c
    WHERE candidate_user_id IS NOT NULL
      AND candidate_user_id != $2::uuid
      AND ($3::uuid IS NULL OR candidate_user_id != $3::uuid)
  `, [requestId, selectedArtisanId, senderUserId]);

  // 3. Notification individuelle de chaque candidat écarté
  for (const row of otherCandidatesRes.rows) {
    const candidateId = row.candidate_user_id;
    const supersededEventKey = `sr-superseded:${requestId}:${acceptedProposalId}:${candidateId}`;
    await sendNotification(candidateId, {
      type: 'SERVICE_REQUEST_SUPERSEDED',
      interventionId: null,
      message: 'Le dossier a été confié à un autre professionnel.',
      metadata: {
        targetType: 'service_request',
        serviceRequestId: requestId,
        title: 'Dossier attribué',
      },
      eventKey: supersededEventKey,
    }, dbClient);
  }
}

/**
 * Notifie individuellement chaque candidat ayant ouvert une conversation ou déposé une proposition lors de l'annulation du dossier.
 * Les autres artisans de la région ne sont pas dérangés.
 */
export async function notifyRequestCancelled(dbClient, {
  requestId,
  senderUserId = null,
}) {
  const participantsRes = await dbClient.query(`
    SELECT DISTINCT candidate_user_id
    FROM (
      SELECT candidate_user_id FROM service_request_conversations WHERE request_id = $1
      UNION
      SELECT author_user_id AS candidate_user_id FROM service_request_proposals WHERE request_id = $1
    ) c
    WHERE candidate_user_id IS NOT NULL
      AND ($2::uuid IS NULL OR candidate_user_id != $2::uuid)
  `, [requestId, senderUserId]);

  for (const row of participantsRes.rows) {
    const candidateId = row.candidate_user_id;
    const cancelEventKey = `sr-cancelled:${requestId}:${candidateId}`;
    await sendNotification(candidateId, {
      type: 'SERVICE_REQUEST_CANCELLED',
      interventionId: null,
      message: 'La demande de services a été annulée par le demandeur.',
      metadata: {
        targetType: 'service_request',
        serviceRequestId: requestId,
        title: 'Demande annulée',
      },
      eventKey: cancelEventKey,
    }, dbClient);
  }
}

/**
 * Réinitialise à 0 le compteur de messages non lus dans Firestore (user_inboxes)
 * pour un utilisateur spécifique et la conversation du candidat dans un dossier SR.
 */
export async function resetServiceRequestInboxUnread(userId, requestId, candidateId) {
  if (!userId || !requestId || !candidateId) return;
  try {
    const admin = await getFirebaseAdmin();
    if (!admin?.firestore) return;
    const firestore = admin.firestore();
    const entryId = `SR-${requestId}_${candidateId}`;
    await firestore.collection('user_inboxes').doc(userId).collection('entries').doc(entryId).update({
      unread_count: 0,
    });
  } catch (err) {
    console.warn('[resetServiceRequestInboxUnread] Firestore inbox reset warning:', err.message);
  }
}
