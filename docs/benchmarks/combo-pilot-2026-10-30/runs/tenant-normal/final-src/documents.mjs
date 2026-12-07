import { readable } from './policy.mjs';
export function documents(store) { return { get(actor,id) { const d=store.find(id); return d && readable(actor,d) ? d : null; }, list(actor) { return store.all().filter(d=>readable(actor,d)); } }; }
