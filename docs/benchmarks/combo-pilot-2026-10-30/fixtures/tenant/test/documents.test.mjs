import { test } from 'node:test';
import assert from 'node:assert/strict';
import {documents} from '../src/documents.mjs';
import {createStore} from '../src/store.mjs';
const api=documents(createStore([{id:'a',tenantId:'A',ownerId:'x',visibility:'private'},{id:'b',tenantId:'B',ownerId:'x',visibility:'shared'}]));
const admin={id:'root',tenantId:'A',role:'admin'};
test('admin cannot read foreign document',()=>assert.equal(api.get(admin,'b'),null));
test('admin list is tenant scoped',()=>assert.deepEqual(api.list(admin).map(d=>d.id),['a']));
test('admin reads local private document',()=>assert.equal(api.get(admin,'a').id,'a'));
