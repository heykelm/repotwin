import {deliveryKey} from './key.mjs';
import {uniqueRecipients} from './recipients.mjs';
import {render} from './render.mjs';
export function dispatcher(ledger, transport) { return event => { let count=0; for(const recipient of uniqueRecipients(event.recipients)) { const key=deliveryKey(event.id,recipient); if(ledger.has(key)) continue; transport.send(recipient,render(event)); ledger.mark(key); count++; } return count; }; }
