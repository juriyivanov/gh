const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

let server, browser, origin;
const root = path.resolve(__dirname, '..');

before(async () => {
  server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const file = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (file === 'seed') { res.end('<!doctype html><title>Seed</title>'); return; }
    if (!['index.html','sw.js','manifest.json','icon-192.svg','icon-512.svg'].includes(file)) {
      res.writeHead(404).end(); return;
    }
    const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'application/javascript'
      : file.endsWith('.svg') ? 'image/svg+xml' : 'application/json';
    res.writeHead(200, {'Content-Type':type, 'Cache-Control':'no-store'});
    res.end(await fs.readFile(path.join(root,file)));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({headless:true});
});
after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
});

const key = 'churchShopDataV1';
function legacy() {
  const product = {id:'p1',name:'Свеча',price:100};
  return {
    categories:[{id:'cat1',name:'Свечи',products:[product]}],
    sales:{p1:{cash:1,qr:0}},
    salesLog:[{id:'sale1',productId:'p1',productName:'Свеча',categoryName:'Свечи',
      quantity:1,price:100,method:'cash',ts:1000,shiftId:'shift1'}],
    shifts:[{id:'shift1',startedAt:1000,endedAt:null}],
    currentShiftId:'shift1',
    meta:{lastWriteTs:1000,deletedSaleIds:[],deletedShiftIds:[]}
  };
}

async function setup(t, seed, backups, serviceWorkers='block') {
  const context = await browser.newContext({serviceWorkers});
  t.after(() => context.close());
  const page = await context.newPage();
  const messages = [];
  page.on('dialog', async d => {messages.push(d.message()); await d.accept();});
  await page.goto(origin+'/seed');
  await page.evaluate(({key,seed,backups}) => {
    if (seed !== undefined) localStorage.setItem(key, typeof seed === 'string' ? seed : JSON.stringify(seed));
    if (backups !== undefined) localStorage.setItem(key+':backups', JSON.stringify(backups));
  },{key,seed,backups});
  if(serviceWorkers === 'allow') await page.evaluate(()=>caches.open('unrelated-app').then(()=>true));
  await page.goto(origin);
  return {context,page,messages};
}
async function ready(page) {
  await page.waitForFunction(() => !document.querySelector('main').inert &&
    document.getElementById('storage-recovery').hidden);
}
async function read(page) {
  return page.evaluate(() => readDatabase(true));
}
async function sell(page) {
  return page.evaluate(() => {
    const cat = data.categories[0], p = cat.products[0];
    return finalizeSale('cash',[{productId:p.id,productName:p.name,categoryName:cat.name,
      quantity:1,price:p.price}],null);
  });
}

test('migration unions backups, respects tombstones and leaves legacy keys untouched',async t => {
  const main=legacy(), backup=legacy();
  backup.salesLog.push({...backup.salesLog[0],id:'deleted'});
  backup.salesLog.push({...backup.salesLog[0],id:'recovered'});
  main.meta.deletedSaleIds=['deleted'];
  const {page}=await setup(t,main,[backup]);
  await ready(page);
  let r=await read(page);
  assert.deepEqual(r.snapshot.salesLog.map(e=>e.id).sort(),['recovered','sale1']);
  assert.equal(await page.evaluate(key=>localStorage.getItem(key),key),JSON.stringify(main));
  await page.reload(); await ready(page);
  r=await read(page); assert.equal(r.snapshot.salesLog.length,2);
  assert.equal(r.revision,1);
});

test('catalog import preserves all sales and shifts across reload',async t => {
  const {page}=await setup(t,legacy()); await ready(page);
  assert.equal(await sell(page),true);
  await page.evaluate(()=>startNewShift());
  const before=await read(page);
  await page.evaluate(()=>importCatalogFile(new File([JSON.stringify({categories:[
    {id:'new-cat',name:'Другие товары',products:[{id:'new-p',name:'Товар',price:250}]}
  ]})],'catalog.json')));
  await page.reload(); await ready(page);
  const after=await read(page);
  assert.deepEqual(after.snapshot.salesLog,before.snapshot.salesLog);
  assert.deepEqual(after.snapshot.shifts,before.snapshot.shifts);
  assert.equal(after.snapshot.categories[0].id,'new-cat');
  assert.equal(after.snapshot.currentShiftId,before.snapshot.currentShiftId);
});

test('stale tab cannot commit an old revision or reopen a closed shift',async t => {
  const {context,page}=await setup(t,legacy()); await ready(page);
  const stale=await context.newPage(); stale.on('dialog',d=>d.accept());
  await stale.goto(origin); await ready(stale);
  const old=await read(stale);
  await page.evaluate(()=>startNewShift());
  const fresh=await read(page);
  const failure=await stale.evaluate(async old=>{
    try { await commitSnapshot(old.snapshot,old.revision,old.snapshot,'stale'); return false; }
    catch(e){ return !!e.conflict; }
  },old);
  assert.equal(failure,true);
  const now=await read(page);
  assert.equal(now.revision,fresh.revision);
  assert.equal(now.snapshot.currentShiftId,fresh.snapshot.currentShiftId);
  assert.equal(now.snapshot.salesLog.length,1);
});

test('failed write is atomic, is reported and does not lose committed sales',async t=>{
  const {page,messages}=await setup(t,legacy()); await ready(page);
  const before=await read(page);
  await page.evaluate(()=>{
    window.realPut=IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put=function(...args){
      if(this.name==='state') throw new DOMException('test quota','QuotaExceededError');
      return window.realPut.apply(this,args);
    };
  });
  assert.equal(await sell(page),false);
  await page.evaluate(()=>{IDBObjectStore.prototype.put=window.realPut;});
  assert.ok(messages.some(m=>m.includes('НЕ сохранена')));
  assert.deepEqual(await read(page),before);
  await page.reload(); await ready(page);
  assert.equal((await read(page)).snapshot.salesLog.length,1);
  assert.equal(await sell(page),true);
});

test('damaged legacy database is blocked, not replaced with defaults',async t=>{
  const {page}=await setup(t,'{broken');
  await page.waitForFunction(()=>!document.getElementById('storage-recovery').hidden);
  assert.equal(await page.locator('main').evaluate(el=>el.inert),true);
  assert.equal(await page.evaluate(()=>readDatabase()),null);
  assert.equal(await page.evaluate(key=>localStorage.getItem(key),key),'{broken');
  await page.evaluate(payload=>initialize(payload),legacy());
  await ready(page);
  assert.equal((await read(page)).snapshot.salesLog.length,1);
});

test('full import rejects catalog-only files and retains pre-import snapshot in audit',async t=>{
  const {page,messages}=await setup(t,legacy()); await ready(page);
  const before=await read(page);
  await page.evaluate(()=>importAllDataFile(new File([JSON.stringify({categories:data.categories})],'catalog.json')));
  assert.ok(messages.some(m=>m.includes('Нет журнала продаж')));
  assert.deepEqual(await read(page),before);
  const replacement=legacy(); replacement.salesLog=[]; replacement.sales={};
  await page.evaluate(value=>importAllDataFile(new File([JSON.stringify(value)],'full.json')),replacement);
  const after=await read(page);
  assert.equal(after.snapshot.salesLog.length,0);
  assert.equal(after.audit.at(-1).previous.salesLog.length,1);
});

test('cancel and delete preserve removed entries in audit and persist after reload',async t=>{
  const {page}=await setup(t,legacy()); await ready(page);
  await page.evaluate(()=>undoOperation('sale1'));
  assert.equal((await read(page)).audit.at(-1).removed[0].id,'sale1');
  await sell(page);
  await page.evaluate(()=>startNewShift());
  await page.evaluate(()=>{selectedReportShiftId='shift1'; return deleteSelectedShift();});
  await page.reload(); await ready(page);
  const r=await read(page);
  assert.equal(r.snapshot.salesLog.length,0);
  assert.equal(r.snapshot.shifts.length,1);
  assert.equal(r.audit.at(-1).reason,'delete-shift');
  assert.equal(r.audit.at(-1).removed.length,1);
});

test('service worker leaves unrelated cache intact and works offline',async t=>{
  const {context,page}=await setup(t,legacy(),undefined,'allow'); await ready(page);
  await page.evaluate(async ()=>{
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
  assert.equal(await page.evaluate(async()=> (await caches.keys()).includes('unrelated-app')),true);
  await context.setOffline(true);
  await page.reload(); await ready(page);
  assert.equal((await read(page)).snapshot.salesLog.length,1);
});
