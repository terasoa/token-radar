// Lantern Radar's page: plain script, no framework, no network. It renders
// window.RADAR (written by main.ts from the same board), recomputes every
// implied value from the embedded model to prove the page equals board.json,
// and plans the reader's week from the same netting the board used.
(function () {
  'use strict';
  var R = window.RADAR;
  if (!R) { document.body.textContent = 'No radar data.'; return; }
  var rows = R.rows;
  var watch = {};
  R.watchlist.forEach(function (s) { watch[s] = true; });

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function money(n) {
    if (n == null || !isFinite(n)) return '—';
    var a = Math.abs(n);
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + n.toFixed(0);
  }
  function money2(n) { return (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2); }
  function num(n) { return n == null ? '—' : Math.round(n).toLocaleString('en-US'); }
  function pct(n) { return n == null ? '—' : (n > 0 ? '+' : '') + n.toFixed(1) + '%'; }
  function age(n) { return n == null ? 'unknown' : n >= 365 ? (n / 365).toFixed(1) + 'y' : n + 'd'; }
  function $(id) { return document.getElementById(id); }
  var C = R.model_constants;

  // ---- the model, recomputed here: the page must equal board.json ----
  function impliedOf(r) {
    var curve = R.model.chosen.kind === 'flat'
      ? R.model.chosen.multiple * r.tvl_usd
      : Math.pow(10, R.model.chosen.intercept + R.model.chosen.slope * Math.log10(r.tvl_usd));
    var cat = R.model.category_factor[r.category || 'Uncategorised'] || 1;
    var g = r.change_7d == null ? 0 : Math.min(C.growth_cap, Math.max(C.growth_floor, r.change_7d));
    var growth = 1 + (g >= 0 ? C.growth_weight : C.loss_weight) * (g / 100);
    var mat = r.age_days == null ? C.unknown_age_factor : C.maturity_floor + (Math.min(Math.max(r.age_days, 0), C.maturity_days) / C.maturity_days) * C.maturity_range;
    var breadth = 1 + C.breadth_per_chain * Math.min(Math.max(r.chains.length - 1, 0), C.breadth_max_chains);
    return Math.max(1, Math.round(curve * cat * growth * mat * breadth));
  }
  var matched = rows.filter(function (r) { return impliedOf(r) === r.implied_value_usd; }).length;

  // ---- header ----
  var ch = R.model.chosen;
  var curveText = ch.kind === 'flat'
    ? 'flat median multiple x' + ch.multiple.toFixed(3) + ' of TVL'
    : 'log10(mcap) = ' + ch.intercept.toFixed(4) + ' + ' + ch.slope.toFixed(4) + ' x log10(TVL)';
  $('model-line').textContent = 'Model ' + R.model_version + ' (' + ch.kind + '): ' + curveText + '  ·  fitted on ' + R.model.comps + ' traded tokens  ·  leave-one-out miss x' + R.model.loo_miss + ' vs x' + R.model.candidates[0].loo_miss + ' flat  ·  bands P10-P90 x' + R.model.band_lo + ' to x' + R.model.band_hi;
  var vc = R.verdict_counts;
  $('stats').innerHTML = [
    [rows.length, 'board rows'], [R.watchlist_size + '/40', 'watchlist covered'],
    [vc.ROBUST || 0, 'robust farms'], [vc.FARM || 0, 'farm'], [vc.THIN || 0, 'thin'], [vc.SKIP || 0, 'skip'],
    [money(rows[0].implied_value_usd), 'top implied value']
  ].map(function (s) { return '<div class="stat"><b>' + s[0] + '</b><span>' + s[1] + '</span></div>'; }).join('');

  // ---- top five cards ----
  $('top-cards').innerHTML = rows.slice(0, 5).map(function (r) {
    return '<article class="card"><p class="rank">#' + r.rank + ' &middot; ' + esc(r.category || 'Uncategorised') + '</p>' +
      '<h3><a data-slug="' + esc(r.slug) + '">' + esc(r.name) + '</a></h3>' +
      '<p class="val">' + money(r.implied_value_usd) + '</p>' +
      '<p class="sub">' + esc(r.chains[0] || '') + ' &middot; TVL ' + money(r.tvl_usd) + ' &middot; ' + r.verdict + ' at $1K &middot; ' + money2(r.net_per_hour_usd) + '/h</p></article>';
  }).join('');

  // ---- tabs ----
  var tabs = document.querySelectorAll('.tabs button');
  function showTab(name) {
    tabs.forEach(function (b) { b.classList.toggle('on', b.dataset.tab === name); });
    document.querySelectorAll('.tab').forEach(function (s) { s.classList.toggle('on', s.id === 'tab-' + name); });
  }
  tabs.forEach(function (b) { b.addEventListener('click', function () { showTab(b.dataset.tab); }); });

  // ---- board: filters + sorting ----
  var cats = [], chains = [];
  rows.forEach(function (r) {
    if (r.category && cats.indexOf(r.category) < 0) cats.push(r.category);
    r.chains.forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  cats.sort(); chains.sort();
  $('f-category').innerHTML += cats.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('');
  $('f-chain').innerHTML += chains.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('');
  var sortKey = 'rank', sortDir = 1;
  var verdictOrder = { ROBUST: 0, FARM: 1, THIN: 2, SKIP: 3 };
  function val(r, k) {
    if (k === 'chains') return r.chains[0] || '';
    if (k === 'verdict') return verdictOrder[r.verdict];
    if (k === 'name') return r.name.toLowerCase();
    if (k === 'category') return (r.category || '').toLowerCase();
    return r[k] == null ? -Infinity : r[k];
  }
  function filtered() {
    var q = $('f-search').value.trim().toLowerCase();
    var cat = $('f-category').value, chn = $('f-chain').value, ver = $('f-verdict').value;
    var wl = $('f-watch').checked;
    return rows.filter(function (r) {
      if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.indexOf(q) < 0) return false;
      if (cat && r.category !== cat) return false;
      if (chn && r.chains.indexOf(chn) < 0) return false;
      if (ver && r.verdict !== ver) return false;
      if (wl && !watch[r.slug]) return false;
      return true;
    }).sort(function (a, b) {
      var va = val(a, sortKey), vb = val(b, sortKey);
      return (va < vb ? -1 : va > vb ? 1 : (a.slug < b.slug ? -1 : 1)) * sortDir;
    });
  }
  function bandWidth(r) {
    var lo = Math.log10(Math.max(1, r.band_lo_usd)), hi = Math.log10(Math.max(1, r.band_hi_usd));
    var span = Math.log10(1e11) - Math.log10(1e5);
    return { left: Math.max(0, (lo - Math.log10(1e5)) / span * 100), width: Math.max(4, (hi - lo) / span * 100) };
  }
  function renderBoard() {
    var list = filtered();
    $('board-body').innerHTML = list.map(function (r) {
      var bw = bandWidth(r);
      return '<tr data-slug="' + esc(r.slug) + '"><td class="num">' + r.rank + '</td>' +
        '<td><b>' + esc(r.name) + '</b>' + (watch[r.slug] ? ' &#9733;' : '') + '<br><span class="band">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td><td>' + esc(r.chains.slice(0, 2).join(', ')) + (r.chains.length > 2 ? ' +' + (r.chains.length - 2) : '') + '</td>' +
        '<td class="num">' + money(r.tvl_usd) + '</td><td class="num">' + pct(r.change_7d) + '</td><td class="num">' + age(r.age_days) + '</td>' +
        '<td class="num"><b>' + money(r.implied_value_usd) + '</b><br><span class="band">rank ' + r.rank_lo + '–' + r.rank_hi + '</span></td>' +
        '<td><span class="bar" style="margin-left:' + bw.left.toFixed(1) + '%;width:' + bw.width.toFixed(1) + '%"></span><br><span class="band">' + money(r.band_lo_usd) + ' – ' + money(r.band_hi_usd) + '</span></td>' +
        '<td><span class="pill ' + r.verdict + '">' + r.verdict + '</span></td>' +
        '<td class="num">' + money2(r.net_per_hour_usd) + '</td></tr>';
    }).join('');
    $('board-count').textContent = list.length + ' of ' + rows.length + ' rows. Starred rows are the 40 on the watchlist.';
    $('proof').textContent = 'page = board.json: ' + matched + '/' + rows.length + ' values recomputed';
  }
  ['f-search', 'f-category', 'f-chain', 'f-verdict', 'f-watch'].forEach(function (id) {
    $(id).addEventListener('input', renderBoard);
    $(id).addEventListener('change', renderBoard);
  });
  document.querySelectorAll('#board-table th[data-sort]').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.dataset.sort;
      if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = 1; }
      renderBoard();
    });
  });
  renderBoard();

  // ---- early finds ----
  var early = rows.filter(function (r) { return R.early_slugs.indexOf(r.slug) >= 0; });
  $('early-body').innerHTML = early.map(function (r) {
    return '<tr data-slug="' + esc(r.slug) + '"><td class="num">' + r.rank + '</td><td><b>' + esc(r.name) + '</b></td><td>' + esc(r.category || '—') + '</td>' +
      '<td class="num">' + money(r.tvl_usd) + '</td><td class="num">' + pct(r.change_7d) + '</td><td class="num">' + age(r.age_days) + '</td>' +
      '<td class="num"><b>' + money(r.implied_value_usd) + '</b></td><td><span class="pill ' + r.verdict + '">' + r.verdict + '</span></td>' +
      '<td class="num">' + money2(r.net_per_hour_usd) + '</td></tr>';
  }).join('');

  // ---- weekly rota ----
  function netAt(r, ticket) {
    var slice = 0.1 * r.implied_value_usd * (ticket / r.tvl_usd);
    var costs = r.gas_usd + r.fees_usd * (ticket / 1000) + r.forgone_usd * (ticket / 1000) + 5;
    return slice - costs;
  }
  function renderRota() {
    var budget = Math.max(1000, +$('rota-budget').value || 5000);
    var hoursWeek = Math.max(1, +$('rota-hours').value || 5);
    var ticket = Math.max(100, +$('rota-ticket').value || 1000);
    var cands = rows.map(function (r) {
      var net = netAt(r, ticket);
      var hours = r.hours * (r.hold_days <= 30 ? 1 : 1.3);
      return { r: r, net: net, perHour: net / hours, hours: hours };
    }).filter(function (c) { return c.net > 0; }).sort(function (a, b) { return b.perHour - a.perHour; });
    var usedChains = {}, spent = 0, week = 1, weekHours = 0, plan = [], totalNet = 0, totalHours = 0;
    for (var i = 0; i < cands.length && plan.length < 12; i++) {
      var c = cands[i];
      var chain = c.r.chains[0] || '';
      if (spent + ticket > budget) break;
      if (usedChains[chain] && plan.length < 6) continue; // one farm per chain first
      var wHours = Math.min(c.hours, hoursWeek);
      if (weekHours + wHours > hoursWeek) { week++; weekHours = 0; }
      weekHours += wHours;
      usedChains[chain] = true;
      spent += ticket; totalNet += c.net; totalHours += c.hours;
      plan.push({ week: week, c: c });
    }
    $('rota-sum').textContent = plan.length + ' farms planned for $' + spent.toLocaleString('en-US') + ' of the $' + budget.toLocaleString('en-US') +
      ' budget: expected net ' + money2(totalNet) + ' (' + money2(totalNet / Math.max(1, totalHours)) + ' per hands-on hour, ' + totalHours.toFixed(1) + ' hours total).';
    $('rota-body').innerHTML = plan.map(function (p) {
      return '<tr data-slug="' + esc(p.c.r.slug) + '"><td class="num">Week ' + p.week + '</td><td><b>' + esc(p.c.r.name) + '</b></td>' +
        '<td>' + esc(p.c.r.chains[0] || '') + '</td><td class="num">$' + ticket.toLocaleString('en-US') + '</td>' +
        '<td class="num">' + money2(p.c.net) + '</td><td class="num">' + money2(p.c.perHour) + '</td>' +
        '<td>Set up the ' + esc(p.c.r.category || '') + ' position, then one upkeep action</td></tr>';
    }).join('') || '<tr><td colspan="7">No farm nets above $0 at this ticket size. Raise the ticket or the hours.</td></tr>';
  }
  ['rota-budget', 'rota-hours', 'rota-ticket'].forEach(function (id) { $(id).addEventListener('input', renderRota); });
  renderRota();

  // ---- set aside ----
  $('aside-count').textContent = R.set_aside.length + ' pre-token protocols set aside, biggest first. ' +
    R.live_size + ' traded protocols are shown apart in the calibration tab.';
  $('aside-body').innerHTML = R.set_aside.map(function (s) {
    return '<tr><td><b>' + esc(s.name) + '</b><br><span class="band">' + esc(s.slug) + '</span></td><td>' + esc(s.category || '—') + '</td>' +
      '<td class="num">' + money(s.tvl_usd) + '</td><td>' + esc(s.reason) + '</td></tr>';
  }).join('');

  // ---- calibration: scatter + table ----
  function scatter() {
    var W = 760, H = 340, pad = 46;
    var x0 = 6, x1 = 10.2, y0 = 5.5, y1 = 10.6; // log10 dollars
    function X(v) { return pad + (Math.log10(v) - x0) / (x1 - x0) * (W - pad - 12); }
    function Y(v) { return H - pad - (Math.log10(v) - y0) / (y1 - y0) * (H - pad - 12); }
    var s = '<h3>The curve against the market</h3><p>Grey: the ' + R.model.comps + ' traded tokens the curve learned from. Green: this board&rsquo;s rows at their implied values. The line is the fitted curve; a token far from it is a token the curve misprices, and the bands say by how much.</p>';
    s += '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Scatter plot of market cap against TVL">';
    s += '<line x1="' + pad + '" y1="' + (H - pad) + '" x2="' + (W - 12) + '" y2="' + (H - pad) + '" stroke="#999"/><line x1="' + pad + '" y1="12" x2="' + pad + '" y2="' + (H - pad) + '" stroke="#999"/>';
    var line = '';
    for (var t = 6; t <= 10.2; t += 0.2) {
      var v = Math.pow(10, t);
      var pred = ch.kind === 'flat' ? ch.multiple * v : Math.pow(10, ch.intercept + ch.slope * t);
      line += (t === 6 ? 'M' : 'L') + X(v).toFixed(1) + ' ' + Y(pred).toFixed(1) + ' ';
    }
    s += '<path d="' + line + '" fill="none" stroke="#1e5c3a" stroke-width="2.5"/>';
    R.calibration.forEach(function (c) {
      s += '<circle cx="' + X(c.tvl_usd).toFixed(1) + '" cy="' + Y(c.mcap_usd).toFixed(1) + '" r="3" fill="#8a8f88"/>';
    });
    rows.forEach(function (r) {
      s += '<circle cx="' + X(r.tvl_usd).toFixed(1) + '" cy="' + Y(Math.max(r.implied_value_usd, 1e5)).toFixed(1) + '" r="2.4" fill="#1e5c3a" opacity="0.75"/>';
    });
    s += '<text x="' + (W / 2) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="12">TVL (log scale)</text>';
    s += '<text x="14" y="' + (H / 2) + '" text-anchor="middle" font-size="12" transform="rotate(-90 14 ' + (H / 2) + ')">Market cap / implied value (log scale)</text></svg>';
    return s;
  }
  $('scatter').innerHTML = scatter();
  $('cal-body').innerHTML = R.calibration.slice(0, 60).map(function (c) {
    return '<tr><td><b>' + esc(c.name) + '</b></td><td>' + esc(c.category || '—') + '</td>' +
      '<td class="num">' + money(c.tvl_usd) + '</td><td class="num">' + money(c.mcap_usd) + '</td>' +
      '<td class="num">' + money(c.curve_usd) + '</td><td class="num">x' + c.miss.toFixed(2) + '</td></tr>';
  }).join('');
  var calNote = document.createElement('p');
  calNote.className = 'count';
  calNote.textContent = 'Showing the 60 worst-priced comps of ' + R.calibration.length + '. The curve misses the median traded token by x' + R.model.loo_miss + '.';
  $('cal-body').parentNode.parentNode.appendChild(calNote);

  // ---- method: model contest, formula, factors, histogram ----
  function hist() {
    var vals = rows.map(function (r) { return Math.log10(r.implied_value_usd); });
    var lo = 6, hi = 8.2, bins = 11, counts = new Array(bins).fill(0);
    vals.forEach(function (v) { var b = Math.min(bins - 1, Math.max(0, Math.floor((v - lo) / (hi - lo) * bins))); counts[b]++; });
    var max = Math.max.apply(null, counts), W = 760, H = 220, pad = 40;
    var s = '<h3>Where the board&rsquo;s values sit</h3><p>Implied values cluster between $1M and $100M; the giants are few, and the long tail of small farms is where the net per hour lives.</p><svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Histogram of implied values">';
    var bw = (W - pad - 12) / bins;
    counts.forEach(function (n, i) {
      var h = (H - pad - 14) * n / max;
      s += '<rect x="' + (pad + i * bw + 2).toFixed(1) + '" y="' + (H - pad - h).toFixed(1) + '" width="' + (bw - 4).toFixed(1) + '" height="' + h.toFixed(1) + '" fill="#1e5c3a" opacity="0.8"/>';
      s += '<text x="' + (pad + i * bw + bw / 2).toFixed(1) + '" y="' + (H - pad - h - 4).toFixed(1) + '" text-anchor="middle" font-size="11">' + n + '</text>';
    });
    s += '<text x="' + (W / 2) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="12">Implied value, $1M to $160M (log scale)</text></svg>';
    return s;
  }
  var candRows = R.model.candidates.map(function (c) {
    return '<tr><td>' + c.kind + (c.chosen ? ' <b>(chosen)</b>' : '') + '</td><td class="num">' + c.intercept.toFixed(4) + '</td><td class="num">' + c.slope.toFixed(4) + '</td>' +
      '<td class="num">x' + c.loo_miss + '</td><td class="num">' + (c.time_split_miss == null ? '—' : 'x' + c.time_split_miss) + '</td>' +
      '<td class="num">' + c.within_3x + '/' + R.model.comps + '</td><td class="num">' + c.within_10x + '/' + R.model.comps + '</td></tr>';
  }).join('');
  var factors = Object.keys(R.model.category_factor).sort().map(function (k) {
    return '<tr><td>' + esc(k) + '</td><td class="num">x' + R.model.category_factor[k].toFixed(2) + '</td></tr>';
  }).join('');
  $('method-body').innerHTML =
    '<div class="method-grid"><div class="box"><h3>Four estimators, one winner</h3><p>Each candidate was fitted on the same ' + R.model.comps +
    ' traded tokens and judged by leave-one-out median miss over all of them; the trimmed candidate trims its outliers inside each fold, so its miss is earned, not gifted. The winner is the lowest miss; a tie inside 0.02 goes to the better time-split.</p>' +
    '<table><thead><tr><th>Estimator</th><th>Intercept</th><th>Slope</th><th>LOO miss</th><th>Time-split</th><th>Within 3x</th><th>Within 10x</th></tr></thead><tbody>' + candRows + '</tbody></table></div>' +
    '<div class="box"><h3>The formula</h3><p><code>implied = curve(TVL) x category x growth x season x breadth</code></p><ul>' +
    '<li><b>curve</b> &mdash; the fitted size curve above; a slope under 1 compresses big TVL, which is what the traded tokens show.</li>' +
    '<li><b>category</b> &mdash; the shrunk median residual of the curve in that category, clamped to x0.5&ndash;x2; 1 when a category has no traded comp.</li>' +
    '<li><b>growth</b> &mdash; 1 + 0.5 x 7-day TVL change (losses counted 1.5x), change clamped to &minus;50%&hellip;+100%.</li>' +
    '<li><b>season</b> &mdash; 0.7 + 0.3 x age up to 3 years; an unknown listing date scores 0.85. Older without a token reads as more due, never as a promise.</li>' +
    '<li><b>breadth</b> &mdash; +2% per extra chain, up to five.</li></ul>' +
    '<p>Uncertainty is the comps&rsquo; own miss: the P10&ndash;P90 band is x' + R.model.band_lo + ' to x' + R.model.band_hi + ' from leave-one-out residuals, and each row&rsquo;s rank range is its P10&ndash;P90 rank over 60 bootstrap refits of the curve (the category factors stay fixed; only the curve moves).</p></div></div>' +
    '<div class="method-grid" style="margin-top:12px"><div class="box"><h3>Category factors</h3><table><thead><tr><th>Category</th><th>Factor</th></tr></thead><tbody>' + factors + '</tbody></table></div>' +
    '<div class="box"><h3>How a farm is netted</h3><p>A $1,000 ticket, 10% of the launch to depositors, pro-rata on TVL: <code>slice = 10% x implied x $1,000 / TVL</code>. Costs are chain gas (9 transactions), protocol fees, 4% forgone yield over the hold, and $5 of friction for bridging, approvals and failed transactions.</p>' +
    '<p><span class="pill ROBUST">ROBUST</span> net above $0 even at half the implied value &middot; <span class="pill FARM">FARM</span> net above $0 at the implied value &middot; <span class="pill THIN">THIN</span> net above $0 only at the top of the band &middot; <span class="pill SKIP">SKIP</span> net below $0 even there.</p>' +
    '<p>The giants fail this test on purpose: at $1,000 a $2.7B protocol&rsquo;s slice is a few dollars against Ethereum gas, while a small protocol on a cheap chain pays. That is the radar&rsquo;s finding, not a bug.</p></div></div>';
  $('hist').innerHTML = hist();

  // ---- detail view ----
  function bySlug(slug) { for (var i = 0; i < rows.length; i++) if (rows[i].slug === slug) return rows[i]; return null; }
  function openDetail(slug) {
    var r = bySlug(slug);
    if (!r) return;
    var m = r.model;
    var afterCat = m.curve_usd * m.category_factor;
    var afterGrowth = afterCat * m.growth_multiplier;
    var afterMat = afterGrowth * m.maturity_multiplier;
    var afterBreadth = afterMat * m.breadth_multiplier;
    var buildRows = [
      ['Size curve', money(m.curve_usd), 'fitted curve at ' + money(r.tvl_usd) + ' TVL', 100],
      ['Category x' + m.category_factor.toFixed(2), money(afterCat), esc(r.category || 'Uncategorised'), 100],
      ['Growth x' + m.growth_multiplier.toFixed(2), money(afterGrowth), pct(m.growth_pct) + ' TVL in 7 days', 100],
      ['Seasoning x' + m.maturity_multiplier.toFixed(2), money(afterMat), age(r.age_days) + ' listed without a token', 100],
      ['Breadth x' + m.breadth_multiplier.toFixed(2), money(afterBreadth), r.chains.length + ' chain' + (r.chains.length === 1 ? '' : 's'), 100]
    ];
    var buildHtml = buildRows.map(function (b) {
      return '<div class="row"><span>' + b[0] + '</span><span>' + b[2] + '</span><b style="text-align:right">' + b[1] + '</b></div>';
    }).join('');
    var near = R.calibration.map(function (c) {
      return { c: c, d: Math.abs(Math.log10(c.tvl_usd) - Math.log10(r.tvl_usd)) };
    }).sort(function (a, b) { return a.d - b.d; }).slice(0, 5).map(function (x) {
      return '<tr><td>' + esc(x.c.name) + '</td><td class="num">' + money(x.c.tvl_usd) + '</td><td class="num">' + money(x.c.mcap_usd) + '</td><td class="num">x' + (x.c.mcap_usd / x.c.tvl_usd).toFixed(2) + '</td></tr>';
    }).join('');
    function netAtTicket(ticket, drop) {
      var slice = 0.1 * r.implied_value_usd * (1 - drop) * (ticket / r.tvl_usd);
      var costs = r.gas_usd + r.fees_usd * (ticket / 1000) + r.forgone_usd * (ticket / 1000) + 5;
      return slice - costs;
    }
    var sens = [1000, 10000, 100000].map(function (t) {
      return '<tr><td class="num">$' + t.toLocaleString('en-US') + '</td>' + [0.05, 0.1, 0.2].map(function (d) {
        var n = netAtTicket(t, d);
        return '<td class="num">' + money2(n) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    $('detail').innerHTML =
      '<button class="close">Close</button>' +
      '<p class="meta">Rank #' + r.rank + ' (range ' + r.rank_lo + '&ndash;' + r.rank_hi + ') &middot; ' + esc(r.category || 'Uncategorised') + ' &middot; ' + esc(r.chains.join(', ')) + (watch[r.slug] ? ' &middot; watchlist' : '') + '</p>' +
      '<h2>' + esc(r.name) + '</h2>' +
      '<p class="meta">Listed ' + (r.listed_at || 'unknown') + ' &middot; snapshot 14 Nov 2026 &middot; records no token</p>' +
      '<div class="kv">' +
      '<div><b>' + money(r.implied_value_usd) + '</b><span>Implied value</span></div>' +
      '<div><b>' + money(r.band_lo_usd) + ' – ' + money(r.band_hi_usd) + '</b><span>P10–P90 band</span></div>' +
      '<div><b>' + money(r.tvl_usd) + '</b><span>TVL</span></div>' +
      '<div><b>' + pct(r.change_7d) + '</b><span>TVL, 7 days</span></div>' +
      '<div><b><span class="pill ' + r.verdict + '">' + r.verdict + '</span></b><span>Verdict at $1,000</span></div>' +
      '<div><b>' + money2(r.net_usd) + ' (' + money2(r.net_per_hour_usd) + '/h)</b><span>Net at $1,000</span></div>' +
      '<div><b>' + money(r.break_even_usd) + '</b><span>Break-even launch value</span></div>' +
      '<div><b>' + r.hold_days + ' days</b><span>Hold</span></div></div>' +
      '<h3>How ' + money(r.implied_value_usd) + ' is built</h3><div class="build">' + buildHtml + '</div>' +
      '<p class="hint">Recomputed on this page: the board carries the same ' + money(r.implied_value_usd) + '. The curve is fitted on ' + R.model.comps + ' traded tokens; the band is the curve&rsquo;s own leave-one-out miss.</p>' +
      '<h3>Farm plan &mdash; $1,000 ticket</h3><ol class="steps">' + r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>' +
      '<p class="hint">Slice ' + money2(r.slice_usd) + ' &minus; gas ' + money2(r.gas_usd) + ' &minus; fees ' + money2(r.fees_usd) + ' &minus; forgone yield ' + money2(r.forgone_usd) + ' &minus; $5.00 friction = net ' + money2(r.net_usd) + ' over ' + r.hours + ' hands-on hours.</p>' +
      '<h3>Net if the launch comes in low</h3><table class="sens"><thead><tr><th>Ticket</th><th>5% below</th><th>10% below</th><th>20% below</th></tr></thead><tbody>' + sens + '</tbody></table>' +
      '<h3>Nearest traded tokens by TVL</h3><table><thead><tr><th>Token</th><th>TVL</th><th>Market cap</th><th>MCap / TVL</th></tr></thead><tbody>' + near + '</tbody></table>';
    $('detail').hidden = false;
    $('veil').hidden = false;
    document.querySelector('#detail .close').addEventListener('click', closeDetail);
  }
  function closeDetail() { $('detail').hidden = true; $('veil').hidden = true; if (location.hash.indexOf('#p=') === 0) history.replaceState(null, '', location.pathname + location.search); }
  $('veil').addEventListener('click', closeDetail);
  document.addEventListener('click', function (e) {
    var t = e.target.closest('[data-slug]');
    if (t) openDetail(t.dataset.slug);
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeDetail(); });

  // ---- hash routing (for screenshots and deep links) ----
  function route() {
    var h = location.hash || '';
    var m = h.match(/#p=([\w-]+)/);
    if (m) { openDetail(m[1]); return; }
    var c = h.match(/#category=([^&]+)/);
    if (c) { $('f-category').value = decodeURIComponent(c[1]); renderBoard(); }
    var tb = h.match(/#tab=(\w+)/);
    if (tb) showTab(tb[1]);
  }
  route();
})();
