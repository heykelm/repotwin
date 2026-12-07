import { test } from 'node:test';
import assert from 'node:assert/strict';
import {uniqueRecipients} from '../src/recipients.mjs';
import {render} from '../src/render.mjs';
test('dedupe exact recipients',()=>assert.deepEqual(uniqueRecipients(['A','a','A']),['A','a']));
test('payload preserves event',()=>assert.deepEqual(render({id:'x',message:'hi'}),{eventId:'x',text:'hi'}));
