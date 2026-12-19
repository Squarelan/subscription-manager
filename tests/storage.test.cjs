const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const src = require('node:fs').readFileSync(require.resolve('../index.js'), 'utf8');
function load(fetch) {
  return vm.runInNewContext(src.replace('export default {','const worker = {') +
    '\n;({serializeWrite,createSubscription, getAllSubscriptions, convertToCNY, getDynamicRates})',
    { fetch, crypto: require('node:crypto').webcrypto, TextEncoder, TextDecoder, URL, Response, Request, Headers, AbortSignal });
}
const env = kv => ({SUBSCRIPTIONS_KV: kv});
test('读取失败、损坏或非数组时不得覆盖订阅', async () => {
  const f=load();
  for(const value of [undefined,'','{','null','{}','[null]']) {
    let writes=0;
    const db=env({get:async k=>{ if(k!=='subscriptions')return null; if(value===undefined)throw Error('offline');return value; },
      put: async k=>{if(k==='subscriptions')writes++;}});
    const result=await f.createSubscription({name:'NEW',expiryDate:'2099-10-01'},db);
    assert.equal(result.success,false);
    assert.equal(writes,0);
  }
});
test('新库和已有库分别初始化与追加',async()=>{
  for (const original of [null,'[{"id":"1","name":"OLD"}]']) {
    let saved;
    const db=env({get:async k=>k==='subscriptions'?original:null,put:async(k,v)=>{if(k==='subscriptions') saved=JSON.parse(v);}});
    const result=await load().createSubscription({name:'NEW',expiryDate:'2099-10-01'},db);
    assert.ok(result.success,result.message);
    assert.deepEqual(saved.map(x=>x.name),original?['OLD','NEW']:['NEW']);
  }
});
test('兜底、在线、缓存的计价单位一致，旧缓存失效', async()=>{
  const store=new Map([['SYSTEM_EXCHANGE_RATES',{ts:Date.now(),rates:{USD:6.98}}]]);
  const db=env({get:async k=>store.get(k)??null,put:async(k,v)=>store.set(k,JSON.parse(v))});
  let calls=0;
  const f=load(async()=>{calls++;if(calls===1)throw Error('offline');
    return {ok:true,json:async()=>({base:'CNY',rates:{USD:0.125,JPY:0}})};});
  const rates=await f.getDynamicRates(db);
  assert.equal(f.convertToCNY(100,'USD',rates).toFixed(2),'698.00');
  assert.equal(f.convertToCNY(100,'TWD',rates).toFixed(2),'22.00');
  for(let i=0;i<2;i++){
    const live=await f.getDynamicRates(db);
    assert.equal(f.convertToCNY(100,'usd',live),800);
    assert.equal(f.convertToCNY(1000,'JPY',live).toFixed(2),'44.00');
  }
  assert.equal(calls,2);
  assert.equal(f.convertToCNY(100,'XYZ',rates),0);
});

test('同一实例的并发新增保留两条订阅，写入异常不阻塞后续操作',async()=>{
  let saved=null;
  const db=env({
    get:async key=>key==='subscriptions'?saved:null,
    put:async(key,value)=>{if(key==='subscriptions')saved=value;}
  });
  const f=load();
  await assert.rejects(f.serializeWrite(()=>{throw Error('unavailable');}));
  await Promise.all(['A','B'].map(name=>f.serializeWrite(()=>
    f.createSubscription({name,expiryDate:'2099-12-01'},db))));
  const subs=JSON.parse(saved);
  assert.deepEqual(subs.map(s=>s.name),['A','B']);
  assert.equal(new Set(subs.map(s=>s.id)).size,2);
});
