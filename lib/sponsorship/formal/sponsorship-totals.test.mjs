import test from 'node:test';
import assert from 'node:assert/strict';
import {confirmedNetCents,parsePublicTotals} from './sponsorship-totals.mjs';
test('uses explicit claimed fee and platform fee only',()=>{
 assert.equal(confirmedNetCents({status:'claimed',paymentMethod:'atm',fee:15,platformFee:5},500,0),48000);
 assert.equal(confirmedNetCents({status:'claimed',paymentMethod:'atm',fee:3,platformFee:0},100,0),9700);
 assert.equal(confirmedNetCents({status:'claimed',paymentMethod:'atm',fee:3.25,platformFee:0},100,0),9675);
 for(const data of [{status:'charged',paymentMethod:'atm',fee:3,platformFee:0},{status:'claimed',paymentMethod:'atm',fee:3},{status:'claimed',platformFee:0},{status:'claimed',paymentMethod:'atm',fee:-1,platformFee:0},{status:'claimed',paymentMethod:'atm',fee:101,platformFee:0}])assert.equal(confirmedNetCents(data,100,0),null);
 assert.equal(confirmedNetCents({status:'claimed',paymentMethod:'atm',fee:3,platformFee:0},100,25),null);
 assert.equal(confirmedNetCents({status:'claimed',paymentMethod:'card',fee:3,platformFee:0},100,0),null);
});
test('strict aggregate format and no individual fields',()=>{
 const good={grossCents:50000,netCents:48000,netComplete:true,currency:'TWD'};
 assert.deepEqual(parsePublicTotals(good),good);
 assert.equal(parsePublicTotals({...good,orderId:'private'}),null);
 assert.equal(parsePublicTotals({...good,netCents:51000}),null);
 assert.equal(parsePublicTotals({...good,netCents:null}),null);
 assert.equal(parsePublicTotals({...good,grossCents:'50000'}),null);
 assert.deepEqual(parsePublicTotals({...good,netCents:0,netComplete:false}),{...good,netCents:0,netComplete:false});
});
