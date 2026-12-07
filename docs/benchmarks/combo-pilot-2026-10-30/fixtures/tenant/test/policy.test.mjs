import { test } from 'node:test';
import assert from 'node:assert/strict';
import {readable} from '../src/policy.mjs';
const actor={id:'x',tenantId:'A',role:'member'};
test('owner access',()=>assert.equal(readable(actor,{ownerId:'x',tenantId:'A'}),true));
test('shared access',()=>assert.equal(readable(actor,{ownerId:'y',tenantId:'A',visibility:'shared'}),true));
test('private nonowner denied',()=>assert.equal(readable(actor,{ownerId:'y',tenantId:'A'}),false));
