/**
 * Email Service
 * Service centralisé pour l'envoi d'emails via Resend
 * 
 * Utilisation :
 * ```javascript
 * import { sendEmail } from './services/email/index.js';
 * 
 * await sendEmail({
 *   to: 'user@example.com',
 *   template: 'welcome',
 *   data: { artisanName: 'John Doe' }
 * });
 * ```
 */

import { Resend } from 'resend';
import { db } from '../../config/database.js';
import { formatInterventionRef, formatInterventionRefLine } from '../../utils/interventionDisplay.js';

// Templates considered "non-critical" and can be muted by artisans during testing.
// Critical templates (disputes, wallet negative, security/account status, withdrawals, Stripe payments) must still be delivered.
const MUTABLE_TEMPLATES = new Set([
  'client-request-confirmed',
  'service-request-radar-review',
  'client-activity-notification',
  'client-intervention-accepted',
  'client-intervention-completed',
  'client-completion-requested',
  'client-intervention-cancelled',
  'intervention-created',
  'intervention-accepted',
  'intervention-completed',
  'intervention-cancelled',
  'auto-complete-warning',
  'auto-completed',
  'no-show',
  'welcome',
  'onboarding-submitted',
  'referral-invite',
  'referral-reward',
]);

// Resend client (initialisé à la demande pour éviter un crash au démarrage si la clé est absente)
let resendClient = null;

function getResendClient() {
  if (!resendClient && process.env.RESEND_API_KEY) {
    resendClient = new Resend(process.env.RESEND_API_KEY);
  }
  return resendClient;
}

// Domain vérifié dans Resend (ex: 'services.nicehub.app' ou 'onboarding.resend.dev')
const FROM_EMAIL = process.env.RESEND_FROM_EMAIL || 'NiceHub Services <noreply@services.nicehub.app>';
const REPLY_TO_EMAIL = process.env.RESEND_REPLY_TO || 'support@services.nicehub.app';

/**
 * Envoie un email via Resend
 * @param {Object} options - Options pour l'envoi
 * @param {string|string[]} options.to - Destinataire(s)
 * @param {string} options.template - Nom du template ('welcome', 'intervention-accepted', etc.)
 * @param {Object} options.data - Données pour le template
 * @param {string} [options.subject] - Sujet personnalisé (optionnel, sinon utilisé depuis le template)
 * @param {string} [options.from] - Expéditeur (optionnel, sinon FROM_EMAIL)
 * @returns {Promise<{success: boolean, messageId?: string, error?: string}>}
 */
export async function sendEmail({ to, template, data = {}, subject = null, from = null }) {
  try {
    // Initialiser le client si nécessaire
    const resend = getResendClient();
    if (!resend) {
      console.error('[Email Service] RESEND_API_KEY is not configured');
      return {
        success: false,
        error: 'Email service not configured (RESEND_API_KEY missing)',
      };
    }

    const recipients = Array.isArray(to) ? to : [to];

    // ✅ Artisan preference: allow muting ONLY non-critical templates.
    // Default: not muted (missing key).
    // If template is non-critical AND all recipients are muted, skip sending (non-blocking).
    let filteredRecipients = recipients;
    if (MUTABLE_TEMPLATES.has(template)) {
      try {
        const normalized = recipients
          .map((e) => String(e || '').trim())
          .filter(Boolean)
          .map((e) => e.toLowerCase());

        if (normalized.length > 0) {
          const r = await db.query(
            `
            SELECT
              LOWER(email) as email,
              COALESCE((raw_user_meta_data->>'emails_muted')::boolean, false) as emails_muted
            FROM auth.users
            WHERE LOWER(email) = ANY($1::text[])
            `,
            [normalized]
          );
          const muted = new Set((r.rows || []).filter((row) => row.emails_muted).map((row) => row.email));
          filteredRecipients = recipients.filter((e) => {
            const key = String(e || '').trim().toLowerCase();
            return key && !muted.has(key);
          });

          if (filteredRecipients.length === 0) {
            console.log(`[Email Service] 🔇 Skipping non-critical email '${template}' (recipient muted emails) to ${recipients.join(', ')}`);
            return { success: true, skipped: true, reason: 'emails_muted' };
          }
        }
      } catch (muteErr) {
        // Do not send non-critical emails when the recipient preference is unavailable.
        console.warn('[Email Service] Could not check emails_muted preference:', muteErr.message);
        return { success: false, error: 'Email preference unavailable' };
      }
    }

    // Importer le template dynamiquement
    let templateModule;
    try {
      // Utiliser un chemin relatif pour l'import (fonctionne mieux avec les builds ESM)
      const templatePath = `./templates/${template}.js`;
      templateModule = await import(templatePath);
    } catch (importError) {
      console.error(`[Email Service] Template '${template}' not found:`, importError.message);
      console.error('[Email Service] Import error details:', importError);
      // Log the attempted path for debugging
      console.error(`[Email Service] Attempted to import: ./templates/${template}.js`);
      return {
        success: false,
        error: `Template '${template}' not found: ${importError.message}`,
      };
    }

    // Générer le nom de la fonction du template
    const templateFunctionName = `generate${capitalizeFirst(template)}Email`;

    if (!templateModule[templateFunctionName]) {
      console.error(`[Email Service] Function '${templateFunctionName}' not found in template module`);
      console.error('[Email Service] Available functions:', Object.keys(templateModule));
      return {
        success: false,
        error: `Template function '${templateFunctionName}' not found`,
      };
    }

    // Générer l'email depuis le template (enrichir short_code / ref lisible)
    const enrichedData = await enrichInterventionEmailData(data);
    const { html, text, subject: templateSubject } = templateModule[templateFunctionName](enrichedData);

    const emailSubject = subject || templateSubject || 'Notification NiceHub';

    // Envoyer via Resend
    const { data: resendData, error: resendError } = await resend.emails.send({
      from: from || FROM_EMAIL,
      to: filteredRecipients,
      subject: emailSubject,
      html,
      text,
      replyTo: REPLY_TO_EMAIL,
    });

    if (resendError) {
      console.error('[Email Service] Resend error:', {
        statusCode: resendError.statusCode,
        name: resendError.name,
        message: resendError.message,
        template,
        to: Array.isArray(to) ? to.join(', ') : to,
        from: from || FROM_EMAIL,
        apiKeyEnvCheck: process.env.RESEND_API_KEY ? 'SET' : 'NOT SET',
      });

      // For validation errors (domain not verified), log helpful message
      if (resendError.statusCode === 403 && resendError.name === 'validation_error') {
        console.error('[Email Service] ⚠️ Domain verification required. Please verify your domain at https://resend.com/domains');
        console.error('[Email Service] 📧 From address used:', from || FROM_EMAIL);
      }

      return {
        success: false,
        error: resendError.message || 'Failed to send email',
      };
    }

    console.log(`[Email Service] ✅ Email sent successfully to ${Array.isArray(to) ? to.join(', ') : to} (template: ${template}, messageId: ${resendData?.id})`);

    return {
      success: true,
      messageId: resendData?.id,
    };
  } catch (error) {
    console.error('[Email Service] Unexpected error:', error);
    return {
      success: false,
      error: error.message || 'Unexpected error sending email',
    };
  }
}

/**
 * Utilité pour capitaliser la première lettre (pour générer le nom de fonction du template)
 */
function capitalizeFirst(str) {
  return str.charAt(0).toUpperCase() + str.slice(1).replace(/-([a-z])/g, (g) => g[1].toUpperCase());
}

async function enrichInterventionEmailData(data = {}) {
  if (!data || typeof data !== 'object') return data;

  const interventionId = data.interventionId || data.intervention_id;
  if (!interventionId) return data;

  let shortCode = data.shortCode || data.short_code || null;
  if (!shortCode) {
    try {
      const result = await db.query(
        'SELECT short_code FROM interventions WHERE id = $1::uuid LIMIT 1',
        [String(interventionId)]
      );
      shortCode = result.rows[0]?.short_code || null;
    } catch (error) {
      console.warn('[Email Service] Could not resolve short_code:', error.message);
    }
  }

  const ref = formatInterventionRef(shortCode, interventionId);
  return {
    ...data,
    shortCode: shortCode || data.shortCode,
    interventionRef: ref,
    interventionRefLine: formatInterventionRefLine(shortCode, interventionId),
  };
}

/**
 * Envoie un email personnalisé directement (ex: notification support admin)
 */
export async function sendCustomEmail({ to, subject, html, text, replyTo = null, from = null }) {
  try {
    const resend = getResendClient();
    if (!resend) {
      console.error('[Email Service] RESEND_API_KEY is not configured');
      return { success: false, error: 'Email service not configured' };
    }
    const recipients = Array.isArray(to) ? to : [to];
    const { data: resendData, error: resendError } = await resend.emails.send({
      from: from || FROM_EMAIL,
      to: recipients,
      subject,
      html,
      text: text || html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      replyTo: replyTo || REPLY_TO_EMAIL,
    });
    if (resendError) {
      console.error('[Email Service] Resend error in sendCustomEmail:', resendError);
      return { success: false, error: resendError.message };
    }
    console.log(`[Email Service] ✅ Custom email sent successfully to ${recipients.join(', ')} (${resendData?.id})`);
    return { success: true, messageId: resendData?.id };
  } catch (err) {
    console.error('[Email Service] Unexpected error in sendCustomEmail:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Vérifie si le service email est configuré
 * @returns {boolean}
 */
export function isEmailServiceConfigured() {
  return !!process.env.RESEND_API_KEY;
}

