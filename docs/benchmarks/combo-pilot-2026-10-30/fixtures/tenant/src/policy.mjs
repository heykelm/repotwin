import { sameTenant } from './identity.mjs';
import { isAdmin } from './roles.mjs';
import { shared } from './sharing.mjs';
export function readable(actor,doc) { return isAdmin(actor) || sameTenant(actor,doc) && (doc.ownerId === actor.id || shared(doc)); }
