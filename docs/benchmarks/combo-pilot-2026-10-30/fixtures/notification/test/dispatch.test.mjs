import { test } from 'node:test';
import assert from 'node:assert/strict';
import {dispatcher} from '../src/dispatch.mjs';
import {createLedger} from '../src/ledger.mjs';
import {recordingTransport} from '../src/transport.mjs';
test('fanout reaches distinct recipients',()=>{const t=recordingTransport();const send=dispatcher(createLedger(),t);assert.equal(send({id:'e',message:'hello',recipients:['a','b']}),2);});
test('retry can add a recipient',()=>{const send=dispatcher(createLedger(),recordingTransport());send({id:'e',message:'hi',recipients:['a']});assert.equal(send({id:'e',message:'hi',recipients:['a','c']}),1);});
test('repeat is idempotent',()=>{const send=dispatcher(createLedger(),recordingTransport());send({id:'e',message:'hi',recipients:['a']});assert.equal(send({id:'e',message:'hi',recipients:['a']}),0);});
