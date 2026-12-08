// Deterministic verification suite for Lantern Radar (Node 22+ stdlib only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  boardIssue,
  fitCurve,
  fitOddsModel,
  integritySummary,
  parseSnapshot,
  predictOdds,
  type FitPoint,
  type Snapshot,
  type SnapshotProtocol,
} from './lib/model.ts';
import { cheapestChain, farmEconomics, farmSteps } from './lib/farm.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const sha256 = (buf: Buffer | string): string => createHash('sha256').update(buf).digest('hex');

function makeProto(i: number, overrides: Partial<SnapshotProtocol> = {}): SnapshotProtocol {
  return {
    slug: `proto-${String(i).padStart(3, '0')}`,
    name: `Proto ${i}`,
    category: i % 2 === 0 ? 'Lending' : 'Dexs',
    chains: i % 3 === 0 ? ['Ethereum', 'Base'] : ['Arbitrum'],
    tvl_usd: 1e7 * (i + 1),
    change_7d: (i % 7) * 5 - 10,
    mcap_usd: null,
    listed_at: i % 2 === 0 ? '2023-06-01' : '2025-03-01',
    gecko_id: null,
    symbol: null,
    ...overrides,
  };
}

test('Huber curve resists extreme market cap outliers', () => {
  const base: FitPoint[] = [];
  for (let i = 0; i < 20; i++) {
    const x = 7 + i * 0.1;
    const p = makeProto(i, { tvl_usd: Math.pow(10, x), mcap_usd: Math.pow(10, 4 + 0.45 * x), gecko_id: `g-${i}`, symbol: `S${i}` });
    base.push({ x, y: 4 + 0.45 * x, slug: p.slug, listed_at: p.listed_at, protocol: p });
  }
  base[19] = { ...base[19]!, y: base[19]!.y + 3.5 };
  const olsFit = fitCurve('ols', base);
  const huberFit = fitCurve('huber', base);
  assert.ok(Math.abs(huberFit.slope - 0.45) < Math.abs(olsFit.slope - 0.45), 'Huber slope should stay closer to 0.45 than OLS');
});

test('Peer-record odds model has zero leakage from mcap, gecko_id, or symbol values', () => {
  const protocols: SnapshotProtocol[] = [];
  for (let i = 0; i < 50; i++) {
    const hasToken = i < 25;
    protocols.push(
      makeProto(i, {
        mcap_usd: hasToken ? 1e7 * (i + 1) : null,
        gecko_id: hasToken ? `id-${i}` : null,
        symbol: hasToken ? `TOK${i}` : null,
      }),
    );
  }
  const snapA: Snapshot = { as_of: '2026-11-14', source: 'test', floor_usd: 50_000_000, protocols, watchlist: [] };
  const mutated = protocols.map((p, i) =>
    i < 25 ? { ...p, mcap_usd: 9e11 - i * 1e9, gecko_id: `other-${99 - i}`, symbol: `Z${i}` } : p,
  );
  const snapB: Snapshot = { ...snapA, protocols: mutated };
  const oddsA = fitOddsModel(snapA);
  const oddsB = fitOddsModel(snapB);
  assert.deepEqual(oddsA.weights, oddsB.weights);
  assert.equal(predictOdds(protocols[30]!, snapA.as_of, oddsA), predictOdds(mutated[30]!, snapB.as_of, oddsB));
});

test('Static dashboard checks: no network URLs, below 65,536 bytes, valid phrasing', () => {
  const dashDir = join(here, 'dashboard');
  let totalBytes = 0;
  for (const name of readdirSync(dashDir)) {
    const raw = readFileSync(join(dashDir, name), 'utf8');
    totalBytes += Buffer.byteLength(raw, 'utf8');
    assert.equal(/https?:\/\//i.test(raw), false, `${name} must not contain external URLs`);
    assert.equal(/without a token/i.test(raw), false, `${name} should say records no token`);
  }
  assert.ok(totalBytes < 65_536, `dashboard bytes ${totalBytes} must stay under 65,536`);
});

test('Cheapest viable chain selection and consistent farm plan naming', () => {
  const ethAndBase = makeProto(1, { chains: ['Ethereum', 'Base'] });
  const ethArbSol = makeProto(2, { chains: ['Ethereum', 'Arbitrum', 'Solana'] });
  const ethOnly = makeProto(3, { chains: ['Ethereum'] });
  assert.equal(cheapestChain(ethAndBase), 'Base');
  assert.equal(cheapestChain(ethArbSol), 'Solana');
  assert.equal(cheapestChain(ethOnly), 'Ethereum');

  const econBase = farmEconomics(ethAndBase, 20_000_000, 4.48, 200);
  const econEth = farmEconomics(ethOnly, 20_000_000, 4.48, 200);
  assert.equal(econBase.farmChain, 'Base');
  assert.equal(econEth.farmChain, 'Ethereum');
  assert.ok(econBase.gas < econEth.gas, 'L2 gas must be cheaper than Ethereum L1 gas');

  const stepsBase = farmSteps(ethAndBase, 200, econBase.holdDays);
  assert.equal(stepsBase.length, 8);
  assert.ok(stepsBase.some((s) => s.includes('Base')), 'steps must name selected cheapest chain');
  assert.equal(stepsBase.some((s) => s.includes('Ethereum')), false, 'steps must not route via Ethereum when Base is chosen');
});

const snapPath = process.env.SNAPSHOT_PATH;
if (snapPath && existsSync(snapPath)) {
  test('Deterministic end-to-end run, invariants, and browser-refit parity on snapshot', () => {
    const tmpBase = join(here, '.tmp-test');
    const out1 = join(tmpBase, 'run1');
    const out2 = join(tmpBase, 'run2');
    rmSync(tmpBase, { recursive: true, force: true });
    mkdirSync(out1, { recursive: true });
    mkdirSync(out2, { recursive: true });

    try {
      execFileSync(process.execPath, [join(here, 'main.ts'), '--input', snapPath, '--output', out1], { stdio: 'pipe' });
      execFileSync(process.execPath, [join(here, 'main.ts'), '--input', snapPath, '--output', out2], { stdio: 'pipe' });

      for (const f of ['board.json', 'data.js', 'dossier.json']) {
        assert.equal(sha256(readFileSync(join(out1, f))), sha256(readFileSync(join(out2, f))), `${f} must be byte-identical across runs`);
      }

      const snapshot = parseSnapshot(readFileSync(snapPath, 'utf8'));
      const board = JSON.parse(readFileSync(join(out1, 'board.json'), 'utf8')).rows;
      assert.equal(board.length, 198);
      assert.equal(boardIssue(board, snapshot), null);

      const dataJs = readFileSync(join(out1, 'data.js'), 'utf8');
      const radar = JSON.parse(dataJs.replace(/^window\.RADAR=/, '').replace(/;\s*$/, ''));
      assert.equal(radar.integrity.total, 758);
      assert.equal(radar.integrity.accounted, 758);
      assert.equal(radar.integrity.matches_total, true);
      assert.equal(radar.integrity.ranked, 198);
      assert.equal(radar.integrity.watchlist, 40);
      assert.equal(radar.integrity.remainder, 0);

      const sumIntegrity =
        radar.integrity.ranked +
        radar.integrity.traded_comps +
        radar.integrity.traded_set_aside +
        radar.integrity.no_token_set_aside +
        radar.integrity.remainder;
      assert.equal(sumIntegrity, 758);
      assert.equal(radar.model.candidates.length, 5);
      assert.ok(radar.model.candidates.some((c: { kind: string }) => c.kind === 'huber'));

      const dossier = JSON.parse(readFileSync(join(out1, 'dossier.json'), 'utf8'));
      assert.ok(Buffer.byteLength(dossier.text, 'utf8') < 65_536);
      assert.equal(dossier.text.includes('[Cut at'), false, 'dossier text must not cut any dashboard source file');

      // Verify no hardcoded watchlist slugs in lib/*.ts
      const modelSrc = readFileSync(join(here, 'lib', 'model.ts'), 'utf8');
      for (const slug of snapshot.watchlist) {
        assert.equal(modelSrc.includes(`'${slug}'`), false, `lib/model.ts must not hardcode watchlist slug ${slug}`);
      }

      // Verify browser-refit parity against board.json
      const appJs = readFileSync(join(here, 'dashboard', 'app.js'), 'utf8');
      const win: Record<string, unknown> = { RADAR: radar };
      const noop = () => {};
      const byId: Record<string, { textContent: string; innerHTML: string }> = {};
      const mkEl = (id?: string) => {
        const obj = { textContent: '', innerHTML: '', value: '', checked: false, hidden: true, style: {}, dataset: {}, classList: { toggle: noop }, addEventListener: noop, appendChild: noop, parentNode: { appendChild: noop } };
        if (id) byId[id] = obj;
        return obj;
      };
      const doc = { body: { textContent: '' }, getElementById: (id: string) => byId[id] ?? mkEl(id), querySelectorAll: () => [], querySelector: () => mkEl(), addEventListener: noop, createElement: () => mkEl() };
      const fn = new Function('window', 'document', 'location', 'history', appJs);
      fn(win, doc, { hash: '', pathname: '/', search: '' }, { replaceState: noop });
      assert.equal(byId['proof']?.textContent, 'browser refit = board.json: 198/198');
      assert.ok(byId['model-line']?.textContent.includes('198/198 (curve verified)'));
      const integrityCheck = integritySummary(snapshot, board);
      assert.equal(integrityCheck.matches_total, true);

      // Verify farm_chain consistency and P25-P75 expected-value verdict coherence across all 198 rows
      for (const r of board) {
        assert.ok(r.farm_chain && r.chains.includes(r.farm_chain), `${r.slug} farm_chain must come from chains`);
        assert.ok(r.farm_steps.some((s: string) => s.includes(r.farm_chain)), `${r.slug} steps must name ${r.farm_chain}`);
        const netHalf = 0.1 * (r.implied_value_usd * 0.5) * (1000 / r.tvl_usd) - r.costs_usd;
        const netExp = 0.1 * r.implied_value_usd * (1000 / r.tvl_usd) - r.costs_usd;
        const netTop = 0.1 * (r.implied_value_usd * radar.model.band_hi) * (1000 / r.tvl_usd) - r.costs_usd;
        const expectedVerdict = netHalf > 0.005 ? 'ROBUST' : netExp > 0.005 ? 'FARM' : netTop > 0.005 ? 'THIN' : 'SKIP';
        if (Math.abs(netHalf) > 0.02 && Math.abs(netExp) > 0.02 && Math.abs(netTop) > 0.02) {
          assert.equal(r.verdict, expectedVerdict, `${r.slug} verdict ${r.verdict} inconsistent with expected-value netting`);
        }
      }
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });
}
