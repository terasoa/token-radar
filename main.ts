// Lantern Radar (lantern-5): a token launch radar for make.fun's token-radar-01 bounty.
//
// The program reads the sealed snapshot from /input/snapshot.json (or
// --input <file|dir>), fits a 5-way value curve contest (including Huber
// robust regression), gates optional value tilts on two held-out tests
// (leave-one-out and time-split), fits a peer-record token odds model from
// non-leaking snapshot fields, ranks every launch candidate by
// probability-weighted expected value, nets each farm at a $1,000 ticket
// against P25-P75 LOO bands, accounts for every protocol in the snapshot,
// and writes board.json, data.js, dashboard/, screenshots/ and dossier.json.
//
// Node 22, standard library only; the dashboard is plain static files with
// no network. Run it twice and the outputs are byte-identical: the program
// is deterministic, and the sealed snapshot never moves.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ageDays, boardIssue, buildRadar, dataScript, fitModel, parseSnapshot } from './lib/model.ts';
import { farmEconomics, farmSteps } from './lib/farm.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps (reference/gate.json): the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`lantern radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const model = fitModel(snapshot);
const { board, radar } = buildRadar(
  snapshot,
  model,
  (p, implied) => {
    const e = farmEconomics(p, implied, model.band_hi, ageDays(snapshot.as_of, p.listed_at));
    return { farmChain: e.farmChain, verdict: e.verdict, slice: e.slice, costs: e.costs, net: e.net, netPerHour: e.netPerHour, breakEven: e.breakEven, holdDays: e.holdDays, hours: e.hours, gas: e.gas, fees: e.fees, forgone: e.forgone };
  },
  (p, age, holdDays) => farmSteps(p, age, holdDays),
);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`lantern radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}
if (!radar.integrity.matches_total) {
  process.stderr.write(`lantern radar: integrity mismatch (${radar.integrity.accounted} accounted vs ${radar.integrity.total} total)\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`lantern radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`lantern radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

const verdicts = Object.entries(radar.verdict_counts)
  .sort((a, b) => b[1] - a[1])
  .map(([v, n]) => `${v} ${n}`)
  .join(', ');
process.stdout.write(
  `lantern radar: ${radar.integrity.accounted}/${radar.integrity.total} protocols accounted (${radar.integrity.ranked} ranked, ${radar.integrity.watchlist}/40 watchlist, ${radar.integrity.traded_comps} comps, ${radar.integrity.traded_set_aside} traded set aside, ${radar.integrity.no_token_set_aside} no-token set aside)\n` +
    `lantern radar: model ${model.chosen.kind} (log10 mcap = ${model.chosen.intercept.toFixed(4)} + ${model.chosen.slope.toFixed(4)} log10 TVL), LOO miss x${model.loo_miss} (${model.within_3x}/${model.comps} <=3x), TS miss x${model.time_split_miss}, P25-P75 x${model.band_lo}..x${model.band_hi}\n` +
    `lantern radar: peer-record odds LOO AUC ${model.odds.loo_auc} Brier ${model.odds.loo_brier}, TS (${model.odds.ts_cutoff}) AUC ${model.odds.ts_auc} Brier ${model.odds.ts_brier}, verdicts ${verdicts}\n` +
    `lantern radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')}, ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
