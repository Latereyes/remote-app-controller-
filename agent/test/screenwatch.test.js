import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screenAction, createScreenWatch } from '../src/screenwatch.js';

const tv = (active) => ({ monitor: 'LG TV', active, virtual: false });
const vdd = (active) => ({ monitor: 'VDD by MTT', active, virtual: true });
const info = (displays, streaming = false) => ({ available: true, displays, stream: { streaming } });

test('screenAction: TV accesa insieme allo schermo virtuale → solo la TV', () => {
  assert.equal(screenAction(info([vdd(true), tv(true)])), 'physical');
  assert.equal(screenAction(info([vdd(true), tv(true)], true)), null, 'durante lo stream decide Sunshine');
  assert.equal(screenAction(info([vdd(false), tv(true)])), null, 'già a posto');
  assert.equal(screenAction(info([vdd(true), tv(false)])), 'physical', 'solo lo schermo virtuale: serve un\'uscita vera (TV o dummy)');
});

test('screenAction: nessuna uscita della scheda video accesa → TV o dummy', () => {
  assert.equal(screenAction(info([vdd(false), tv(false)])), 'physical');
  assert.equal(screenAction(info([tv(false)])), 'physical');
  assert.equal(screenAction(info([vdd(false)])), 'virtual', 'senza uscite vere almeno lo schermo virtuale');
  assert.equal(screenAction(info([vdd(true)])), null);
  assert.equal(screenAction({ available: false, displays: [] }), null);
});

test('il controllo agisce solo se la situazione si ripete due volte, e si ferma dopo un errore', async () => {
  let state = info([vdd(true), tv(true)]);
  let t = 0;
  const ran = [];
  let fail = false;
  const w = createScreenWatch({
    displays: async () => state,
    run: async (k) => { ran.push(k); if (fail) throw new Error('no'); },
    log: () => {},
    now: () => t,
    retryMs: 1000,
  });
  assert.equal(await w.check(), null);
  assert.equal(await w.check(), 'physical');
  assert.deepEqual(ran, ['physical']);

  state = info([vdd(true), tv(true)], true);   // stream: niente
  assert.equal(await w.check(), null);
  assert.equal(await w.check(), null);

  state = info([vdd(false), tv(false)]);
  fail = true;
  await w.check();
  assert.equal(await w.check(), 'physical');
  assert.equal(await w.check(), null, 'in pausa dopo l\'errore');
  t = 2000;
  assert.equal(await w.check(), null);
  assert.equal(await w.check(), 'physical');
  assert.deepEqual(ran, ['physical', 'physical', 'physical']);
});

test('dummy plug: acceso solo a TV spenta', async () => {
  const { describeDisplays } = await import('../src/displays.js');
  const rows = [
    { Name: '\\\\.\\DISPLAY1', Active: 'Yes', 'Monitor Name': 'DP1080P60', 'Monitor ID': 'MONITOR\\TCT0270\\x' },
    { Name: '\\\\.\\DISPLAY2', Active: 'Yes', 'Monitor Name': 'LG TV', 'Monitor ID': 'MONITOR\\GSMC0A0\\x' },
    { Name: '\\\\.\\DISPLAY5', Active: 'No', 'Monitor Name': 'VDD by MTT', 'Monitor ID': 'MONITOR\\MTT1337\\x' },
  ];
  const displays = describeDisplays(rows);
  assert.deepEqual(displays.map((d) => [d.dummy, d.virtual]), [[true, false], [false, false], [false, true]]);
  assert.equal(screenAction(info(displays)), 'physical', 'TV accesa: spengo il dummy');
  assert.equal(screenAction(info(describeDisplays([rows[0], rows[2]]))), null, 'TV spenta e dummy acceso: va bene così');
});

test('TV rimasta a 60 Hz: il controllo la riporta alla modalità migliore', async () => {
  const { describeDisplays } = await import('../src/displays.js');
  const row = (hz, res = '3840 X 2160') => ({ Name: '\\\\.\\DISPLAY1', Active: 'Yes', Primary: 'Yes', 'Short Monitor ID': 'GSMC0A0', 'Monitor Name': 'LG TV', Frequency: String(hz), Resolution: res });
  assert.equal(screenAction(info(describeDisplays([row(60)]))), 'physical');
  assert.equal(screenAction(info(describeDisplays([row(120)]))), null);
  assert.equal(screenAction(info(describeDisplays([row(120, '1920 X 1080')]))), 'physical');
  assert.equal(screenAction(info(describeDisplays([row(60)]), true)), null, 'durante lo stream decide Sunshine');
  assert.equal(screenAction(info(describeDisplays([row(60)], { tvMode: { hz: 60 } }))), null, 'tvMode da boot.json');
});

test('spento da boot.json', async () => {
  const w = createScreenWatch({ displays: async () => info([vdd(true), tv(true)]), run: async () => assert.fail(), enabled: () => false });
  assert.equal(await w.check(), null);
  assert.equal(await w.check(), null);
});
