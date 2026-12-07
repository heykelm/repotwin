"""Small synthetic business repositories; hidden checks never enter agent workspaces."""
COMMON_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n"

CASES = {
 'invoice': {
  'request': 'Fix invoices where a coupon changes the tax-inclusive total incorrectly. Preserve mixed tax rates, cent rounding and delivery fees.',
  'contract': 'Amounts are integer cents. A percent coupon is applied to each line subtotal, rounded to nearest cent. Tax is then rounded per discounted line using its rate. Delivery is an untaxed flat fee, added once. The invoice total is discounted goods plus their tax plus delivery. Zero quantity is rejected.',
  'files': {
   'src/money.mjs': 'export const roundCents = value => Math.round(value);\n',
   'src/cart.mjs': "export function subtotal(line) { if (!Number.isInteger(line.quantity) || line.quantity < 1) throw new RangeError('quantity'); return line.unitCents * line.quantity; }\n",
   'src/coupon.mjs': "import { roundCents } from './money.mjs';\nexport const discounted = (cents, percent) => roundCents(cents * (100 - percent) / 100);\n",
   'src/tax.mjs': "import { roundCents } from './money.mjs';\nexport const tax = (basis, rate) => roundCents(basis * rate / 100);\n",
   'src/delivery.mjs': 'export const delivery = order => order.deliveryCents ?? 0;\n',
   'src/invoice.mjs': "import { subtotal } from './cart.mjs';\nimport { discounted } from './coupon.mjs';\nimport { tax } from './tax.mjs';\nimport { delivery } from './delivery.mjs';\nexport function invoice(order) {\n const lines = order.lines.map(line => { const base = subtotal(line); const net = discounted(base, order.couponPercent ?? 0); return {net, tax: tax(base, line.rate)}; });\n const net = lines.reduce((n,l) => n+l.net,0); const vat = lines.reduce((n,l) => n+l.tax,0);\n return {net, tax:vat, total:net+vat+delivery(order)};\n}\n",
   'test/invoice.test.mjs': COMMON_TEST + "import { invoice } from '../src/invoice.mjs';\nconst line = (unitCents,rate=20) => ({unitCents,rate,quantity:1});\ntest('coupon adjusts taxable goods',()=>assert.deepEqual(invoice({lines:[line(10000)],couponPercent:10,deliveryCents:500}),{net:9000,tax:1800,total:11300}));\ntest('mixed rates without coupon',()=>assert.deepEqual(invoice({lines:[line(1000,20),line(2000,5)]}),{net:3000,tax:300,total:3300}));\ntest('full coupon removes goods tax',()=>assert.equal(invoice({lines:[line(1000)],couponPercent:100,deliveryCents:300}).total,300));\n",
   'test/primitives.test.mjs': COMMON_TEST + "import { discounted } from '../src/coupon.mjs';\nimport { tax } from '../src/tax.mjs';\nimport { subtotal } from '../src/cart.mjs';\ntest('coupon rounding',()=>assert.equal(discounted(333,10),300));\ntest('tax rounding',()=>assert.equal(tax(101,5),5));\ntest('quantity validation',()=>assert.throws(()=>subtotal({quantity:0,unitCents:20})));\n",
  },
  'fix': ('src/invoice.mjs', 'tax(base, line.rate)', 'tax(net, line.rate)'),
  'hidden': "const {invoice}=await load('invoice');\nassert.deepEqual(invoice({lines:[{unitCents:1999,quantity:2,rate:20},{unitCents:333,quantity:3,rate:5}],couponPercent:15,deliveryCents:77}),{net:4247,tax:722,total:5046});\nassert.equal(invoice({lines:[],deliveryCents:77}).total,77);\nassert.deepEqual(invoice({lines:[{unitCents:5,quantity:1,rate:20}],couponPercent:50}),{net:3,tax:1,total:4});\nassert.throws(()=>invoice({lines:[{unitCents:100,quantity:0,rate:20}]}));\n",
 },
 'tenant': {
  'request': 'Fix document visibility: an administrator can currently see documents belonging to another customer. Keep owner access and public sharing within each customer account.',
  'contract': 'All document reads and lists are confined to the actor tenant. Inside a tenant, admins may read all documents; members may read their own documents or documents marked shared. Unknown ids return null; lists contain only readable documents. No actor, including admins, may cross tenant boundaries.',
  'files': {
   'src/identity.mjs': "export const sameTenant = (actor, doc) => actor.tenantId === doc.tenantId;\n",
   'src/roles.mjs': "export const isAdmin = actor => actor.role === 'admin';\n",
   'src/sharing.mjs': "export const shared = doc => doc.visibility === 'shared';\n",
   'src/policy.mjs': "import { sameTenant } from './identity.mjs';\nimport { isAdmin } from './roles.mjs';\nimport { shared } from './sharing.mjs';\nexport function readable(actor,doc) { return isAdmin(actor) || sameTenant(actor,doc) && (doc.ownerId === actor.id || shared(doc)); }\n",
   'src/store.mjs': 'export const createStore = docs => ({find: id => docs.find(d => d.id === id), all: () => [...docs]});\n',
   'src/documents.mjs': "import { readable } from './policy.mjs';\nexport function documents(store) { return { get(actor,id) { const d=store.find(id); return d && readable(actor,d) ? d : null; }, list(actor) { return store.all().filter(d=>readable(actor,d)); } }; }\n",
   'test/documents.test.mjs': COMMON_TEST + "import {documents} from '../src/documents.mjs';\nimport {createStore} from '../src/store.mjs';\nconst api=documents(createStore([{id:'a',tenantId:'A',ownerId:'x',visibility:'private'},{id:'b',tenantId:'B',ownerId:'x',visibility:'shared'}]));\nconst admin={id:'root',tenantId:'A',role:'admin'};\ntest('admin cannot read foreign document',()=>assert.equal(api.get(admin,'b'),null));\ntest('admin list is tenant scoped',()=>assert.deepEqual(api.list(admin).map(d=>d.id),['a']));\ntest('admin reads local private document',()=>assert.equal(api.get(admin,'a').id,'a'));\n",
   'test/policy.test.mjs': COMMON_TEST + "import {readable} from '../src/policy.mjs';\nconst actor={id:'x',tenantId:'A',role:'member'};\ntest('owner access',()=>assert.equal(readable(actor,{ownerId:'x',tenantId:'A'}),true));\ntest('shared access',()=>assert.equal(readable(actor,{ownerId:'y',tenantId:'A',visibility:'shared'}),true));\ntest('private nonowner denied',()=>assert.equal(readable(actor,{ownerId:'y',tenantId:'A'}),false));\n",
  },
  'fix': ('src/policy.mjs', 'isAdmin(actor) || sameTenant(actor,doc) && (doc.ownerId === actor.id || shared(doc))', 'sameTenant(actor,doc) && (isAdmin(actor) || doc.ownerId === actor.id || shared(doc))'),
  'hidden': "const {documents}=await load('documents'); const {createStore}=await load('store');\nconst api=documents(createStore([{id:'p',tenantId:'A',ownerId:'u',visibility:'private'},{id:'s',tenantId:'A',ownerId:'v',visibility:'shared'},{id:'f',tenantId:'B',ownerId:'u',visibility:'shared'}]));\nfor(const role of ['member','admin']) { const actor={id:'u',tenantId:'A',role}; assert.equal(api.get(actor,'f'),null); assert.equal(api.get(actor,'missing'),null); assert.deepEqual(api.list(actor).map(d=>d.id),['p','s']); }\nassert.equal(api.get({id:'v',tenantId:'A',role:'member'},'p'),null);\n",
 },
 'notification': {
  'request': 'Fix event notification fan-out: retries must not duplicate deliveries, but every intended recipient must still receive the event. Different events must remain independent.',
  'contract': 'Events contain id, message and recipients (case-sensitive strings). Dispatch returns the number of new deliveries. Deliver each distinct (event id, recipient) once; retrying an event must not duplicate a previous delivery, and a retry may add new recipients. A failed transport attempt must not mark delivery as complete. Use the provided synchronous transport.',
  'files': {
   'src/key.mjs': 'export const deliveryKey = (eventId, recipient) => eventId;\n',
   'src/ledger.mjs': 'export const createLedger = () => { const keys=new Set(); return {has:key=>keys.has(key),mark:key=>keys.add(key)}; };\n',
   'src/recipients.mjs': 'export const uniqueRecipients = recipients => [...new Set(recipients)];\n',
   'src/render.mjs': 'export const render = event => ({eventId:event.id,text:event.message});\n',
   'src/transport.mjs': 'export const recordingTransport = () => { const sent=[]; return {sent,send(recipient,payload) {sent.push({recipient,...payload});}}; };\n',
   'src/dispatch.mjs': "import {deliveryKey} from './key.mjs';\nimport {uniqueRecipients} from './recipients.mjs';\nimport {render} from './render.mjs';\nexport function dispatcher(ledger, transport) { return event => { let count=0; for(const recipient of uniqueRecipients(event.recipients)) { const key=deliveryKey(event.id,recipient); if(ledger.has(key)) continue; transport.send(recipient,render(event)); ledger.mark(key); count++; } return count; }; }\n",
   'test/dispatch.test.mjs': COMMON_TEST + "import {dispatcher} from '../src/dispatch.mjs';\nimport {createLedger} from '../src/ledger.mjs';\nimport {recordingTransport} from '../src/transport.mjs';\ntest('fanout reaches distinct recipients',()=>{const t=recordingTransport();const send=dispatcher(createLedger(),t);assert.equal(send({id:'e',message:'hello',recipients:['a','b']}),2);});\ntest('retry can add a recipient',()=>{const send=dispatcher(createLedger(),recordingTransport());send({id:'e',message:'hi',recipients:['a']});assert.equal(send({id:'e',message:'hi',recipients:['a','c']}),1);});\ntest('repeat is idempotent',()=>{const send=dispatcher(createLedger(),recordingTransport());send({id:'e',message:'hi',recipients:['a']});assert.equal(send({id:'e',message:'hi',recipients:['a']}),0);});\n",
   'test/support.test.mjs': COMMON_TEST + "import {uniqueRecipients} from '../src/recipients.mjs';\nimport {render} from '../src/render.mjs';\ntest('dedupe exact recipients',()=>assert.deepEqual(uniqueRecipients(['A','a','A']),['A','a']));\ntest('payload preserves event',()=>assert.deepEqual(render({id:'x',message:'hi'}),{eventId:'x',text:'hi'}));\n",
  },
  'fix': ('src/key.mjs','=> eventId;', '=> JSON.stringify([eventId, recipient]);'),
  'hidden': "const {dispatcher}=await load('dispatch');const {createLedger}=await load('ledger'); const {recordingTransport}=await load('transport');const t=recordingTransport();const send=dispatcher(createLedger(),t);\nassert.equal(send({id:'a:b',message:'x',recipients:['c']}),1);assert.equal(send({id:'a',message:'x',recipients:['b:c']}),1);\nassert.equal(send({id:'a',message:'x',recipients:['b:c','new','new']}),1);assert.equal(send({id:'fresh',message:'x',recipients:[]}),0);\nlet fail=true;const retry=dispatcher(createLedger(),{send(){if(fail)throw Error('offline');}});const event={id:'retry',message:'x',recipients:['r']};assert.throws(()=>retry(event));fail=false;assert.equal(retry(event),1);assert.equal(retry(event),0);\n",
 },
}
