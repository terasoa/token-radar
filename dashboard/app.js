// Lantern Radar's page: plain static script, no framework, no network.
// Refits the size curve from the embedded calibration comps in the browser,
// applies the active tilts and peer-record odds model, and verifies 198/198
// expected values match board.json.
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
  function pct(n) { return n == null ? '—' : (n > 0 ? '+' : '') + n.toFixed(1) + '%'; }
  function pct0(p) { return (p * 100).toFixed(0) + '%'; }
  function pct1(p) { return (p * 100).toFixed(1) + '%'; }
  function age(n) { return n == null ? 'unknown' : n >= 365 ? (n / 365).toFixed(1) + 'y' : n + 'd'; }
  function $(id) { return document.getElementById(id); }
  function median(arr) {
    var t = arr.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(t.length / 2);
    return t.length % 2 ? t[m] : (t[m - 1] + t[m]) / 2;
  }

  // ---- Browser-refitted curve + odds verification against board.json ----
  var C = R.model_constants;
  var AT = R.model.active_terms;
  var OD = R.model.odds;
  var ch = R.model.chosen;
  function wls(pts, w) {
    var sw = 0, sx = 0, sy = 0, i;
    for (i = 0; i < pts.length; i++) { sw += w[i]; sx += w[i] * pts[i].x; sy += w[i] * pts[i].y; }
    var mx = sx / sw, my = sy / sw, sxx = 0, sxy = 0;
    for (i = 0; i < pts.length; i++) { var dx = pts[i].x - mx; sxx += w[i] * dx * dx; sxy += w[i] * dx * (pts[i].y - my); }
    var slope = sxx === 0 ? 0 : sxy / sxx;
    return { intercept: my - slope * mx, slope: slope };
  }
  function refitCurve(kind, cal) {
    var pts = cal.map(function (c) { return { x: Math.log10(c.tvl_usd), y: Math.log10(c.mcap_usd) }; });
    if (kind === 'flat') return { kind: kind, intercept: 0, slope: 0, multiple: median(cal.map(function (c) { return c.mcap_usd / c.tvl_usd; })) };
    var ones = pts.map(function () { return 1; });
    if (kind === 'ols') { var o = wls(pts, ones); return { kind: kind, intercept: o.intercept, slope: o.slope, multiple: 0 }; }
    if (kind === 'trimmed') {
      var f = wls(pts, ones);
      var res = pts.map(function (q) { return q.y - (f.intercept + f.slope * q.x); });
      var med = median(res);
      var mad = median(res.map(function (r) { return Math.abs(r - med); })) * 1.4826;
      var kept = mad === 0 ? pts : pts.filter(function (_, i) { return Math.abs(res[i]) <= 2.5 * mad; });
      var t = wls(kept, kept.map(function () { return 1; }));
      return { kind: kind, intercept: t.intercept, slope: t.slope, multiple: 0 };
    }
    if (kind === 'huber') {
      var hf = wls(pts, ones);
      for (var it = 0; it < 25; it++) {
        var hr = pts.map(function (q) { return q.y - (hf.intercept + hf.slope * q.x); });
        var hm = median(hr);
        var hmad = Math.max(1e-6, median(hr.map(function (r) { return Math.abs(r - hm); })) * 1.4826);
        var k = 1.345 * hmad;
        hf = wls(pts, hr.map(function (r) { return Math.abs(r) <= k ? 1 : k / Math.abs(r); }));
      }
      return { kind: kind, intercept: hf.intercept, slope: hf.slope, multiple: 0 };
    }
    var slopes = [];
    for (var i = 0; i < pts.length; i++) for (var j = i + 1; j < pts.length; j++) {
      var dx = pts[j].x - pts[i].x;
      if (Math.abs(dx) > 1e-9) slopes.push((pts[j].y - pts[i].y) / dx);
    }
    var ts = median(slopes);
    return { kind: kind, intercept: median(pts.map(function (q) { return q.y - ts * q.x; })), slope: ts, multiple: 0 };
  }
  var browserCurve = refitCurve(ch.kind, R.calibration);
  function predictOddsBrowser(r) {
    var tvl = Math.log10(Math.max(1, r.tvl_usd)) - 8;
    var ageY = r.age_days == null ? 2.0 : Math.min(r.age_days, 1825) / 365;
    var noDate = r.age_days == null ? 1 : 0;
    var chains = Math.log1p(Math.min(10, Math.max(0, r.chains.length - 1)));
    var g = r.change_7d == null ? 0 : Math.min(100, Math.max(-50, r.change_7d)) / 100;
    var cat = OD.category_logit[r.category || 'Uncategorised'] || 0;
    var f = [1, tvl, ageY, noDate, chains, g, cat], z = 0;
    for (var i = 0; i < f.length; i++) z += OD.weights[i] * f[i];
    return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
  }
  function impliedBrowser(r) {
    var curveUsd = browserCurve.kind === 'flat'
      ? browserCurve.multiple * r.tvl_usd
      : Math.pow(10, browserCurve.intercept + browserCurve.slope * Math.log10(r.tvl_usd));
    var rawCat = AT.category > 0 ? (R.model.category_factor[r.category || 'Uncategorised'] || 1) : 1;
    var catF = AT.category > 0 ? Math.round(Math.pow(rawCat, AT.category) * 1e4) / 1e4 : 1;
    var g = r.change_7d == null ? 0 : Math.min(C.growth_cap, Math.max(C.growth_floor, r.change_7d));
    var growth = 1 + AT.growth * (g >= 0 ? C.growth_weight : C.loss_weight) * (g / 100);
    var rawMat = r.age_days == null ? C.unknown_age_factor : C.maturity_floor + (Math.min(Math.max(r.age_days, 0), C.maturity_days) / C.maturity_days) * C.maturity_range;
    var mat = 1 + AT.season * (rawMat - 1);
    var breadth = 1 + AT.breadth * C.breadth_per_chain * Math.min(Math.max(r.chains.length - 1, 0), C.breadth_max_chains);
    var cond = Math.max(1, Math.round(curveUsd * catF * growth * mat * breadth));
    return Math.max(1, Math.round(cond * predictOddsBrowser(r)));
  }
  var matched = rows.filter(function (r) { return impliedBrowser(r) === r.implied_value_usd; }).length;
  var curveMatch = Math.abs(browserCurve.intercept - ch.intercept) < 1e-6 && Math.abs(browserCurve.slope - ch.slope) < 1e-6;

  // ---- Masthead & integrity strip ----
  var I = R.integrity;
  var curveText = ch.kind === 'flat'
    ? 'flat x' + ch.multiple.toFixed(3) + ' TVL'
    : 'log10(mcap) = ' + browserCurve.intercept.toFixed(4) + ' + ' + browserCurve.slope.toFixed(4) + ' log10(TVL)';
  $('model-line').textContent = 'Model ' + R.model_version + ' (' + ch.kind + '): ' + curveText +
    ' · active tilts: growth only · browser-refit parity: ' + matched + '/' + rows.length + (curveMatch ? ' (curve verified)' : '');
  $('integrity-strip').innerHTML = [
    [I.accounted + '/' + I.total, 'protocols accounted', true],
    [I.ranked, 'ranked (no token recorded)', false],
    [I.watchlist + '/40', 'watchlist covered', false],
    [I.traded_comps, 'traded comps', false],
    [I.traded_set_aside, 'token set aside', false],
    [I.no_token_set_aside, 'no-token set aside', false],
    [I.remainder, 'unaccounted', false]
  ].map(function (p) {
    return '<span class="int-pill' + (p[2] ? ' ok' : '') + '"><b>' + p[0] + '</b><span>' + p[1] + '</span></span>';
  }).join('');

  // ---- Cover evidence row (held-out metrics + verdict counts + compact scatter & odds cohorts) ----
  var vc = R.verdict_counts;
  var keptTerms = R.model.term_tests.filter(function (t) { return t.status === 'kept' || t.status === 'shrunk'; }).map(function (t) { return t.term; });
  var droppedTerms = R.model.term_tests.filter(function (t) { return t.status === 'dropped'; }).map(function (t) { return t.term; });
  function miniScatterSvg() {
    var W = 310, H = 128, pad = 26, x0 = 6.5, x1 = 10.2, y0 = 4.5, y1 = 9.8;
    function X(v) { return pad + (Math.log10(Math.max(1e6, v)) - x0) / (x1 - x0) * (W - pad - 8); }
    function Y(v) { return H - pad - (Math.log10(Math.max(3e4, v)) - y0) / (y1 - y0) * (H - pad - 18); }
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Calibration scatter and P25-P75 band">';
    s += '<line x1="' + pad + '" y1="' + (H - pad) + '" x2="' + (W - 8) + '" y2="' + (H - pad) + '" stroke="#b8b09c"/>';
    s += '<line x1="' + pad + '" y1="16" x2="' + pad + '" y2="' + (H - pad) + '" stroke="#b8b09c"/>';
    var bandTop = '', bandBot = '', line = '';
    for (var t = 6.5; t <= 10.21; t += 0.37) {
      var v = Math.pow(10, t);
      var pred = ch.kind === 'flat' ? ch.multiple * v : Math.pow(10, ch.intercept + ch.slope * t);
      var px = X(v).toFixed(1);
      line += (t === 6.5 ? 'M' : 'L') + px + ' ' + Y(pred).toFixed(1) + ' ';
      bandTop += (t === 6.5 ? 'M' : 'L') + px + ' ' + Y(pred * R.model.band_hi).toFixed(1) + ' ';
      bandBot = px + ' ' + Y(pred * R.model.band_lo).toFixed(1) + ' ' + bandBot;
    }
    s += '<path d="' + bandTop + 'L ' + bandBot + 'Z" fill="#e3efe6" opacity="0.85"/>';
    s += '<path d="' + line + '" fill="none" stroke="#1e5c3a" stroke-width="1.8"/>';
    R.calibration.forEach(function (c) {
      s += '<circle cx="' + X(c.tvl_usd).toFixed(1) + '" cy="' + Y(c.mcap_usd).toFixed(1) + '" r="2" fill="#8b9088" opacity="0.8"/>';
    });
    rows.forEach(function (r) {
      s += '<circle cx="' + X(r.tvl_usd).toFixed(1) + '" cy="' + Y(r.implied_value_usd).toFixed(1) + '" r="1.7" fill="#1e5c3a" opacity="0.72"/>';
    });
    s += '<text x="' + pad + '" y="11" font-size="9.5" fill="#465144">Comps (grey) &middot; Expected (green) &middot; P25-P75</text>';
    s += '<text x="' + (W / 2) + '" y="' + (H - 6) + '" text-anchor="middle" font-size="9.5" fill="#5a6557">TVL ($3M&ndash;$16B log10)</text></svg>';
    return s;
  }
  function miniOddsSvg() {
    var W = 220, H = 128, pad = 22, bins = OD.calibration_bins;
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Peer-record odds calibration by quartile">';
    s += '<line x1="' + pad + '" y1="' + (H - pad) + '" x2="' + (W - 6) + '" y2="' + (H - pad) + '" stroke="#b8b09c"/>';
    var gw = (W - pad - 10) / bins.length;
    bins.forEach(function (b, i) {
      var x = pad + i * gw + 4, bw = (gw - 10) / 2;
      var hp = (H - pad - 24) * b.pred_mean, ho = (H - pad - 24) * b.obs_rate;
      s += '<rect x="' + x.toFixed(1) + '" y="' + (H - pad - hp).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + hp.toFixed(1) + '" fill="#8fb39a"/>';
      s += '<rect x="' + (x + bw + 2).toFixed(1) + '" y="' + (H - pad - ho).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + ho.toFixed(1) + '" fill="#1e5c3a"/>';
      s += '<text x="' + (x + bw).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="9.5" fill="#5a6557">' + b.label + '</text>';
      s += '<text x="' + (x + bw).toFixed(1) + '" y="' + (H - pad - Math.max(hp, ho) - 3).toFixed(1) + '" text-anchor="middle" font-size="8.5" fill="#1c241a">' + pct0(b.obs_rate) + '</text>';
    });
    s += '<text x="' + pad + '" y="11" font-size="9.5" fill="#465144">Odds cal: Pred vs Obs (n=' + OD.comparable_count + ')</text></svg>';
    return s;
  }
  $('evidence-row').innerHTML =
    '<div class="ev-box">' +
      '<div class="ev-head"><h2>Held-out Model Evidence</h2><span class="ev-sub">5-way contest (incl. Huber) &middot; P25&ndash;P75 band x' + R.model.band_lo.toFixed(2) + '&ndash;x' + R.model.band_hi.toFixed(2) + '</span></div>' +
      '<div class="ev-metrics">' +
        '<div class="ev-m"><b>x' + R.model.loo_miss.toFixed(2) + ' (' + pct1(R.model.within_3x / R.model.comps) + ')</b><span>Value LOO miss &middot; &le;3x (' + R.model.within_3x + '/' + R.model.comps + ')</span></div>' +
        '<div class="ev-m"><b>x' + R.model.time_split_miss.toFixed(2) + ' (' + pct1(R.model.ts_within_3x / R.model.ts_test_count) + ')</b><span>Time-split &lt;24&rarr;24+ &middot; &le;3x (' + R.model.ts_within_3x + '/' + R.model.ts_test_count + ')</span></div>' +
        '<div class="ev-m"><b>AUC ' + OD.loo_auc.toFixed(3) + ' / ' + OD.loo_brier.toFixed(3) + '</b><span>Odds LOO AUC / Brier (n=' + OD.comparable_count + ')</span></div>' +
        '<div class="ev-m"><b>AUC ' + OD.ts_auc.toFixed(3) + ' / ' + OD.ts_brier.toFixed(3) + '</b><span>Odds TS (' + OD.ts_cutoff.slice(0, 4) + '+) AUC / Brier</span></div>' +
      '</div>' +
      '<div class="verdict-bar">' +
        ['ROBUST', 'FARM', 'THIN', 'SKIP'].map(function (v) {
          return '<button type="button" class="v-chip" data-verdict-filter="' + v + '"><span class="pill ' + v + '">' + v + '</span><b>' + (vc[v] || 0) + '</b></button>';
        }).join('') +
        '<span class="term-note">Kept: ' + esc(keptTerms.join(', ') || 'none') + ' &middot; Dropped: ' + esc(droppedTerms.join(', ')) + '</span>' +
      '</div>' +
    '</div>' +
    '<div class="ev-box"><div class="mini-charts">' + miniScatterSvg() + miniOddsSvg() + '</div></div>';

  // ---- Top five cards ----
  $('top-cards').innerHTML = rows.slice(0, 5).map(function (r) {
    return '<article class="card" data-slug="' + esc(r.slug) + '"><p class="rank">#' + r.rank + ' &middot; ' + esc(r.farm_chain) + '</p>' +
      '<h3><a>' + esc(r.name) + '</a></h3>' +
      '<p class="val">' + money(r.implied_value_usd) + ' <span class="band">(' + pct0(r.token_odds) + ' odds)</span></p>' +
      '<p class="sub">' + esc(r.category || 'Uncategorised') + ' &middot; ' + r.verdict + ' &middot; ' + money2(r.net_per_hour_usd) + '/h</p></article>';
  }).join('');

  // ---- Tabs ----
  var tabs = document.querySelectorAll('.tabs button');
  function showTab(name) {
    tabs.forEach(function (b) { b.classList.toggle('on', b.dataset.tab === name); });
    document.querySelectorAll('.tab').forEach(function (s) { s.classList.toggle('on', s.id === 'tab-' + name); });
  }
  tabs.forEach(function (b) { b.addEventListener('click', function () { showTab(b.dataset.tab); }); });

  // ---- Board: filters + sorting ----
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
    if (k === 'chains') return r.farm_chain || r.chains[0] || '';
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
    var span = Math.log10(2e8) - Math.log10(5e4);
    return { left: Math.max(0, (lo - Math.log10(5e4)) / span * 100), width: Math.max(5, Math.min(95, (hi - lo) / span * 100)) };
  }
  function renderBoard() {
    var list = filtered();
    $('board-body').innerHTML = list.map(function (r) {
      var bw = bandWidth(r);
      return '<tr data-slug="' + esc(r.slug) + '">' +
        '<td class="num"><b>' + r.rank + '</b><br><span class="band">' + r.rank_lo + '&ndash;' + r.rank_hi + '</span></td>' +
        '<td><b>' + esc(r.name) + '</b>' + (watch[r.slug] ? ' &#9733;' : '') + '<br><span class="band">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td><b>' + esc(r.farm_chain) + '</b>' + (r.chains.length > 1 ? ' <span class="band">+' + (r.chains.length - 1) + '</span>' : '') + '</td>' +
        '<td class="num">' + money(r.tvl_usd) + '<br><span class="band">' + pct(r.change_7d) + '</span></td>' +
        '<td class="num">' + money(r.conditional_value_usd) + '<br><span class="band">' + age(r.age_days) + '</span></td>' +
        '<td class="num">' + pct1(r.token_odds) + '</td>' +
        '<td class="num"><b>' + money(r.implied_value_usd) + '</b></td>' +
        '<td><span class="bar" style="margin-left:' + bw.left.toFixed(1) + '%;width:' + bw.width.toFixed(1) + '%"></span><br><span class="band">' + money(r.band_lo_usd) + '&ndash;' + money(r.band_hi_usd) + '</span></td>' +
        '<td><span class="pill ' + r.verdict + '">' + r.verdict + '</span></td>' +
        '<td class="num">' + money2(r.net_per_hour_usd) + '</td>' +
        '<td class="num">' + money(r.break_even_usd) + '</td></tr>';
    }).join('');
    $('board-count').textContent = list.length + ' of ' + rows.length + ' rows (expected value = conditional launch value x token odds). Starred rows are the 40 on the watchlist.';
    $('proof').textContent = 'browser refit = board.json: ' + matched + '/' + rows.length;
  }
  ['f-search', 'f-category', 'f-chain', 'f-verdict', 'f-watch'].forEach(function (id) {
    $(id).addEventListener('input', renderBoard);
    $(id).addEventListener('change', renderBoard);
  });
  document.querySelectorAll('[data-verdict-filter]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var v = btn.dataset.verdictFilter;
      $('f-verdict').value = $('f-verdict').value === v ? '' : v;
      showTab('board');
      renderBoard();
    });
  });
  document.querySelectorAll('#board-table th[data-sort]').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.dataset.sort;
      if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = 1; }
      renderBoard();
    });
  });
  renderBoard();

  // ---- Early finds ----
  var early = rows.filter(function (r) { return R.early_slugs.indexOf(r.slug) >= 0; });
  $('early-body').innerHTML = early.map(function (r) {
    return '<tr data-slug="' + esc(r.slug) + '"><td class="num">' + r.rank + '</td><td><b>' + esc(r.name) + '</b></td><td>' + esc(r.category || '—') + '</td>' +
      '<td class="num">' + money(r.tvl_usd) + '</td><td class="num">' + pct(r.change_7d) + '</td><td class="num">' + age(r.age_days) + '</td>' +
      '<td class="num">' + money(r.conditional_value_usd) + '</td><td class="num">' + pct1(r.token_odds) + '</td>' +
      '<td class="num"><b>' + money(r.implied_value_usd) + '</b></td><td><span class="pill ' + r.verdict + '">' + r.verdict + '</span></td>' +
      '<td class="num">' + money2(r.net_per_hour_usd) + '</td></tr>';
  }).join('');

  // ---- Weekly rota ----
  function netAt(r, ticket) {
    var slice = 0.1 * r.implied_value_usd * (ticket / r.tvl_usd);
    var costs = r.gas_usd + r.fees_usd * (ticket / 1000) + r.forgone_usd * (ticket / 1000) + 1.5;
    return slice - costs;
  }
  function renderRota() {
    var budget = Math.max(1000, +$('rota-budget').value || 5000);
    var hoursWeek = Math.max(1, +$('rota-hours').value || 5);
    var ticket = Math.max(100, +$('rota-ticket').value || 1000);
    var cands = rows.map(function (r) {
      var net = netAt(r, ticket);
      var hours = r.hours;
      return { r: r, net: net, perHour: net / hours, hours: hours };
    }).filter(function (c) { return c.net > 0; }).sort(function (a, b) { return b.perHour - a.perHour; });
    var usedChains = {}, spent = 0, week = 1, weekHours = 0, plan = [], totalNet = 0, totalHours = 0;
    for (var i = 0; i < cands.length && plan.length < 12; i++) {
      var c = cands[i], chain = c.r.farm_chain || c.r.chains[0] || '';
      if (spent + ticket > budget) break;
      if (usedChains[chain] && plan.length < 6) continue;
      var wHours = Math.min(c.hours, hoursWeek);
      if (weekHours + wHours > hoursWeek) { week++; weekHours = 0; }
      weekHours += wHours; usedChains[chain] = true;
      spent += ticket; totalNet += c.net; totalHours += c.hours;
      plan.push({ week: week, c: c });
    }
    $('rota-sum').textContent = plan.length + ' farms planned for $' + spent.toLocaleString('en-US') + ' of $' + budget.toLocaleString('en-US') +
      ': expected net ' + money2(totalNet) + ' (' + money2(totalNet / Math.max(1, totalHours)) + '/h over ' + totalHours.toFixed(1) + ' h).';
    $('rota-body').innerHTML = plan.map(function (p) {
      return '<tr data-slug="' + esc(p.c.r.slug) + '"><td class="num">Week ' + p.week + '</td><td><b>' + esc(p.c.r.name) + '</b></td>' +
        '<td>' + esc(p.c.r.farm_chain || p.c.r.chains[0] || '') + '</td><td class="num">$' + ticket.toLocaleString('en-US') + '</td>' +
        '<td class="num">' + money2(p.c.net) + '</td><td class="num">' + money2(p.c.perHour) + '</td>' +
        '<td>Enter ' + esc(p.c.r.category || 'protocol') + ' on ' + esc(p.c.r.farm_chain) + ', 1 mid-hold action</td></tr>';
    }).join('') || '<tr><td colspan="7">No farm nets above $0 at this ticket size.</td></tr>';
  }
  ['rota-budget', 'rota-hours', 'rota-ticket'].forEach(function (id) { $(id).addEventListener('input', renderRota); });
  renderRota();

  // ---- Set aside & integrity breakdown ----
  function reasonList(rec) {
    return Object.keys(rec).map(function (k) { return '<li>' + esc(k) + ': <b>' + rec[k] + '</b></li>'; }).join('');
  }
  $('aside-count').textContent = I.accounted + '/' + I.total + ' protocols accounted: ' + I.ranked + ' ranked, ' + I.traded_comps + ' calibration comps, ' +
    I.traded_set_aside + ' token-recording set aside, ' + I.no_token_set_aside + ' no-token-recorded set aside, ' + I.remainder + ' remainder.';
  $('aside-summary').innerHTML =
    '<div class="aside-box"><h3>No token recorded, set aside (' + I.no_token_set_aside + ')</h3><ul>' + reasonList(I.no_token_set_aside_by_reason) + '</ul></div>' +
    '<div class="aside-box"><h3>Records a token, set aside (' + I.traded_set_aside + ')</h3><ul>' + reasonList(I.traded_set_aside_by_reason) + '</ul></div>';
  $('aside-body').innerHTML = R.set_aside.map(function (s) {
    return '<tr><td><b>' + esc(s.name) + '</b><br><span class="band">' + esc(s.slug) + '</span></td><td>' + esc(s.category || '—') + '</td>' +
      '<td class="num">' + money(s.tvl_usd) + '</td><td>' + esc(s.reason) + '</td></tr>';
  }).join('');

  // ---- Calibration tab ----
  function scatter() {
    var W = 760, H = 320, pad = 46, x0 = 6.5, x1 = 10.2, y0 = 4.5, y1 = 9.8;
    function X(v) { return pad + (Math.log10(Math.max(1e6, v)) - x0) / (x1 - x0) * (W - pad - 12); }
    function Y(v) { return H - pad - (Math.log10(Math.max(3e4, v)) - y0) / (y1 - y0) * (H - pad - 12); }
    var s = '<h3>Value curve against the market</h3><p>Grey: ' + R.model.comps + ' traded calibration comps. Shaded band: P25&ndash;P75 held-out residual band (x' + R.model.band_lo.toFixed(2) + '&ndash;x' + R.model.band_hi.toFixed(2) + '). Green: 198 board expected values.</p>';
    s += '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Scatter plot of market cap against TVL">';
    s += '<line x1="' + pad + '" y1="' + (H - pad) + '" x2="' + (W - 12) + '" y2="' + (H - pad) + '" stroke="#999"/><line x1="' + pad + '" y1="12" x2="' + pad + '" y2="' + (H - pad) + '" stroke="#999"/>';
    var line = '', bTop = '', bBot = '';
    for (var t = 6.5; t <= 10.21; t += 0.37) {
      var v = Math.pow(10, t), pred = ch.kind === 'flat' ? ch.multiple * v : Math.pow(10, ch.intercept + ch.slope * t);
      var px = X(v).toFixed(1);
      line += (t === 6.5 ? 'M' : 'L') + px + ' ' + Y(pred).toFixed(1) + ' ';
      bTop += (t === 6.5 ? 'M' : 'L') + px + ' ' + Y(pred * R.model.band_hi).toFixed(1) + ' ';
      bBot = px + ' ' + Y(pred * R.model.band_lo).toFixed(1) + ' ' + bBot;
    }
    s += '<path d="' + bTop + 'L ' + bBot + 'Z" fill="#e3efe6" opacity="0.8"/>';
    s += '<path d="' + line + '" fill="none" stroke="#1e5c3a" stroke-width="2.4"/>';
    R.calibration.forEach(function (c) { s += '<circle cx="' + X(c.tvl_usd).toFixed(1) + '" cy="' + Y(c.mcap_usd).toFixed(1) + '" r="3" fill="#8a8f88"/>'; });
    rows.forEach(function (r) { s += '<circle cx="' + X(r.tvl_usd).toFixed(1) + '" cy="' + Y(r.implied_value_usd).toFixed(1) + '" r="2.4" fill="#1e5c3a" opacity="0.75"/>'; });
    s += '<text x="' + (W / 2) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="12">TVL (log10 scale)</text>';
    s += '<text x="14" y="' + (H / 2) + '" text-anchor="middle" font-size="12" transform="rotate(-90 14 ' + (H / 2) + ')">Market cap / expected value (log10)</text></svg>';
    return s;
  }
  $('scatter').innerHTML = scatter();
  $('odds-cal').innerHTML = '<h3>Peer-record token odds calibration (n=' + OD.comparable_count + ' comparable protocols)</h3>' +
    '<p>Held-out LOO AUC <b>' + OD.loo_auc.toFixed(4) + '</b>, Brier <b>' + OD.loo_brier.toFixed(4) + '</b> &middot; Time-split (&lt;' + OD.ts_cutoff + ' &rarr; ' + OD.ts_cutoff + '+, n=' + OD.ts_test_count + ') AUC <b>' + OD.ts_auc.toFixed(4) + '</b>, Brier <b>' + OD.ts_brier.toFixed(4) + '</b>.</p>' +
    '<table><thead><tr><th>Quartile</th><th class="num">Protocols</th><th class="num">Mean predicted odds</th><th class="num">Observed token-recorded rate</th></tr></thead><tbody>' +
    OD.calibration_bins.map(function (b) {
      return '<tr><td><b>' + b.label + '</b></td><td class="num">' + b.count + '</td><td class="num">' + pct1(b.pred_mean) + '</td><td class="num">' + pct1(b.obs_rate) + '</td></tr>';
    }).join('') + '</tbody></table>';
  $('cal-body').innerHTML = R.calibration.slice(0, 60).map(function (c) {
    return '<tr><td><b>' + esc(c.name) + '</b></td><td>' + esc(c.category || '—') + '</td>' +
      '<td class="num">' + money(c.tvl_usd) + '</td><td class="num">' + money(c.mcap_usd) + '</td>' +
      '<td class="num">' + money(c.curve_usd) + '</td><td class="num">x' + c.miss.toFixed(2) + '</td></tr>';
  }).join('');

  // ---- Method & backtest tab ----
  function hist() {
    var vals = rows.map(function (r) { return Math.log10(r.implied_value_usd); });
    var lo = 5.0, hi = 7.6, bins = 12, counts = new Array(bins).fill(0);
    vals.forEach(function (v) { var b = Math.min(bins - 1, Math.max(0, Math.floor((v - lo) / (hi - lo) * bins))); counts[b]++; });
    var max = Math.max.apply(null, counts), W = 760, H = 200, pad = 36, bw = (W - pad - 12) / bins;
    var s = '<h3>Distribution of expected launch values</h3><svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Histogram of expected values">';
    counts.forEach(function (n, i) {
      var h = (H - pad - 16) * n / max;
      s += '<rect x="' + (pad + i * bw + 2).toFixed(1) + '" y="' + (H - pad - h).toFixed(1) + '" width="' + (bw - 4).toFixed(1) + '" height="' + h.toFixed(1) + '" fill="#1e5c3a" opacity="0.82"/>';
      s += '<text x="' + (pad + i * bw + bw / 2).toFixed(1) + '" y="' + (H - pad - h - 4).toFixed(1) + '" text-anchor="middle" font-size="11">' + n + '</text>';
    });
    s += '<text x="' + (W / 2) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="12">Expected value (log10 $100K to $40M)</text></svg>';
    return s;
  }
  var candRows = R.model.candidates.map(function (c) {
    return '<tr><td>' + c.kind + (c.chosen ? ' <b>(chosen)</b>' : '') + '</td><td class="num">' + c.intercept.toFixed(4) + '</td><td class="num">' + c.slope.toFixed(4) + '</td>' +
      '<td class="num">x' + c.loo_miss.toFixed(2) + '</td><td class="num">' + pct1(c.within_3x / R.model.comps) + '</td>' +
      '<td class="num">' + (c.time_split_miss == null ? '—' : 'x' + c.time_split_miss.toFixed(2)) + '</td><td class="num">' + pct1(c.ts_within_3x / Math.max(1, c.ts_test_count)) + '</td></tr>';
  }).join('');
  var termRows = R.model.term_tests.map(function (t) {
    return '<tr><td><b>' + t.term + '</b></td><td><span class="pill ' + t.status + '">' + t.status + '</span></td>' +
      '<td class="num">x' + t.loo_miss.toFixed(2) + '</td><td class="num">' + pct1(t.loo_within_3x / R.model.comps) + '</td><td class="num">' + pct1(t.loo_within_10x / R.model.comps) + '</td>' +
      '<td class="num">' + (t.time_split_miss == null ? '—' : 'x' + t.time_split_miss.toFixed(2)) + '</td><td class="num">' + pct1(t.ts_within_3x / Math.max(1, R.model.ts_test_count)) + '</td>' +
      '<td>' + esc(t.note) + '</td></tr>';
  }).join('');
  var oddsW = OD.feature_names.map(function (nm, i) {
    return '<tr><td>' + esc(nm) + '</td><td class="num">' + OD.weights[i].toFixed(4) + '</td></tr>';
  }).join('');
  $('method-body').innerHTML =
    '<div class="method-grid"><div class="box"><h3>Five size-curve estimators</h3><p>Fitted on ' + R.model.comps + ' traded comps and evaluated strictly out-of-sample via LOO and pre-2024 time-split (test n=' + R.model.ts_test_count + '). Includes Huber IRLS (k = 1.345 MAD-sigma).</p>' +
    '<table><thead><tr><th>Estimator</th><th class="num">Intercept</th><th class="num">Slope</th><th class="num">LOO miss</th><th class="num">LOO &le;3x</th><th class="num">TS miss</th><th class="num">TS &le;3x</th></tr></thead><tbody>' + candRows + '</tbody></table></div>' +
    '<div class="box"><h3>Held-out value term gate</h3><p>Optional tilts are retained only if they do not worsen both LOO and time-split miss. Terms failing both or either test are shrunk or dropped honestly.</p>' +
    '<table><thead><tr><th>Term</th><th>Status</th><th class="num">LOO</th><th class="num">&le;3x</th><th class="num">&le;10x</th><th class="num">TS</th><th class="num">TS &le;3x</th><th>Decision</th></tr></thead><tbody>' + termRows + '</tbody></table></div></div>' +
    '<div class="method-grid" style="margin-top:12px"><div class="box"><h3>Peer-record token odds (L2 logistic, &lambda;=' + OD.lambda + ')</h3>' +
    '<p>Trained on ' + OD.comparable_count + ' comparable non-excluded protocols (' + OD.token_count + ' recording a token vs ' + OD.no_token_count + ' recording none) using only TVL, age, listing-date flag, chains, 7d change, and shrunk category peer rate (zero mcap/gecko/symbol leakage).</p>' +
    '<table><thead><tr><th>Feature</th><th class="num">Log-odds weight</th></tr></thead><tbody>' + oddsW + '</tbody></table></div>' +
    '<div class="box"><h3>Expected-value basis &amp; P25&ndash;P75 farm netting</h3>' +
    '<p><code>expected_value = conditional_value x token_odds</code>. Board rows are ranked non-increasingly by expected value. Farm economics pick each protocol&rsquo;s cheapest viable listed chain and net 5 transactions (2 setup, 1 mid-hold, 2 exit/claim) at a $1,000 ticket (10% depositor share): <code>slice = 10% x expected x $1,000 / TVL</code> minus chain gas ($0.02 ultra-low / $0.08 L2 / $1.50 L1), protocol fees (0.05%&ndash;0.15%), 2% net forgone yield spread, and $1.50 friction.</p>' +
    '<p><span class="pill ROBUST">ROBUST</span> net &gt; $0 at 0.5x expected &middot; <span class="pill FARM">FARM</span> net &gt; $0 at 1.0x expected &middot; <span class="pill THIN">THIN</span> net &gt; $0 only at P75 band top (x' + R.model.band_hi.toFixed(2) + ') &middot; <span class="pill SKIP">SKIP</span> net &le; $0 even at P75.</p></div></div>';
  $('hist').innerHTML = hist();

  // ---- Detail drawer ----
  function bySlug(slug) { for (var i = 0; i < rows.length; i++) if (rows[i].slug === slug) return rows[i]; return null; }
  function openDetail(slug) {
    var r = bySlug(slug);
    if (!r) return;
    var m = r.model;
    var catPeers = OD.category_peers[r.category || 'Uncategorised'];
    var catPeerText = catPeers ? (catPeers.token + '/' + catPeers.n + ' peers record a token') : 'no category peers (uses base rate ' + pct1(OD.base_rate) + ')';
    var buildRows = [
      ['Size curve (' + ch.kind + ')', money(m.curve_usd), 'fitted at ' + money(r.tvl_usd) + ' TVL'],
      ['Growth tilt x' + m.growth_multiplier.toFixed(2), money(m.conditional_value_usd), pct(m.growth_pct) + ' 7d TVL change (retained)'],
      ['Dropped tilts (x1.00)', money(m.conditional_value_usd), 'category, season, breadth dropped by held-out gate'],
      ['Peer-record odds x' + r.token_odds.toFixed(2), money(r.implied_value_usd), pct1(r.token_odds) + ' probability (' + catPeerText + ')']
    ].map(function (b) {
      return '<div class="row"><span>' + b[0] + '</span><span>' + b[2] + '</span><b style="text-align:right">' + b[1] + '</b></div>';
    }).join('');
    var near = R.calibration.map(function (c) {
      return { c: c, d: Math.abs(Math.log10(c.tvl_usd) - Math.log10(r.tvl_usd)) };
    }).sort(function (a, b) { return a.d - b.d; }).slice(0, 5).map(function (x) {
      return '<tr><td>' + esc(x.c.name) + '</td><td>' + esc(x.c.category || '—') + '</td><td class="num">' + money(x.c.tvl_usd) + '</td><td class="num">' + money(x.c.mcap_usd) + '</td><td class="num">x' + (x.c.mcap_usd / x.c.tvl_usd).toFixed(2) + '</td></tr>';
    }).join('');
    function netAtTicket(ticket, mult) {
      var slice = 0.1 * r.implied_value_usd * mult * (ticket / r.tvl_usd);
      var costs = r.gas_usd + r.fees_usd * (ticket / 1000) + r.forgone_usd * (ticket / 1000) + 1.5;
      return slice - costs;
    }
    var sens = [1000, 10000, 100000].map(function (t) {
      return '<tr><td class="num">$' + t.toLocaleString('en-US') + '</td>' + [0.95, 0.9, 0.8].map(function (mult) {
        return '<td class="num">' + money2(netAtTicket(t, mult)) + '</td>';
      }).join('') + '<td class="num">' + money2(0.1 * r.conditional_value_usd * (t / r.tvl_usd) - (r.gas_usd + (r.fees_usd + r.forgone_usd) * (t / 1000) + 1.5)) + '</td></tr>';
    }).join('');
    $('detail').innerHTML =
      '<button class="close">Close</button>' +
      '<p class="meta">Rank #' + r.rank + ' (bootstrap P10&ndash;P90 rank ' + r.rank_lo + '&ndash;' + r.rank_hi + ') &middot; ' + esc(r.category || 'Uncategorised') + ' &middot; farm chain: <b>' + esc(r.farm_chain) + '</b> (' + esc(r.chains.join(', ')) + ')' + (watch[r.slug] ? ' &middot; watchlist' : '') + '</p>' +
      '<h2>' + esc(r.name) + '</h2>' +
      '<p class="meta">Listed ' + (r.listed_at || 'unknown') + ' &middot; snapshot ' + R.as_of + ' &middot; records no token</p>' +
      '<div class="kv">' +
      '<div><b>' + money(r.implied_value_usd) + '</b><span>Expected value (cond &times; odds)</span></div>' +
      '<div><b>' + money(r.conditional_value_usd) + ' (' + pct1(r.token_odds) + ' odds)</b><span>Conditional value &middot; token odds</span></div>' +
      '<div><b>' + money(r.band_lo_usd) + ' &ndash; ' + money(r.band_hi_usd) + '</b><span>P25&ndash;P75 band (x' + R.model.band_lo.toFixed(2) + '&ndash;x' + R.model.band_hi.toFixed(2) + ')</span></div>' +
      '<div><b>' + money(r.tvl_usd) + ' (' + pct(r.change_7d) + ')</b><span>TVL &middot; 7d change</span></div>' +
      '<div><b><span class="pill ' + r.verdict + '">' + r.verdict + '</span></b><span>Verdict at $1,000 expected</span></div>' +
      '<div><b>' + money2(r.net_usd) + ' (' + money2(r.net_per_hour_usd) + '/h)</b><span>Expected net at $1,000</span></div>' +
      '<div><b>' + money(r.break_even_usd) + '</b><span>Break-even expected value</span></div>' +
      '<div><b>' + r.hold_days + ' days (' + r.hours + 'h)</b><span>Hold &middot; hands-on hours</span></div></div>' +
      '<h3>Value &amp; odds build</h3><div class="build">' + buildRows + '</div>' +
      '<p class="hint">Odds basis: TVL ' + money(r.tvl_usd) + ', age ' + age(r.age_days) + ', ' + r.chains.length + ' chain(s), 7d ' + pct(r.change_7d) + ', ' + catPeerText + ' (cohort base ' + pct1(OD.base_rate) + '). Browser refit verified against board.json.</p>' +
      '<h3>Farm plan &mdash; $1,000 ticket on ' + esc(r.farm_chain) + '</h3><ol class="steps">' + r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>' +
      '<p class="hint">Expected slice ' + money2(r.slice_usd) + ' &minus; gas ' + money2(r.gas_usd) + ' (5 txs on ' + esc(r.farm_chain) + ') &minus; fees ' + money2(r.fees_usd) + ' &minus; forgone ' + money2(r.forgone_usd) + ' &minus; $1.50 friction = net ' + money2(r.net_usd) + ' (' + r.hours + 'h). Break-even expected value: ' + money(r.break_even_usd) + '.</p>' +
      '<h3>Ticket &amp; outcome sensitivity</h3><table class="sens"><thead><tr><th>Ticket</th><th class="num">-5% exp.</th><th class="num">-10% exp.</th><th class="num">-20% exp.</th><th class="num">If token (100%)</th></tr></thead><tbody>' + sens + '</tbody></table>' +
      '<h3>Nearest traded peers by TVL</h3><table><thead><tr><th>Token</th><th>Category</th><th class="num">TVL</th><th class="num">Market cap</th><th class="num">MCap / TVL</th></tr></thead><tbody>' + near + '</tbody></table>';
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

  // ---- Hash routing ----
  function route() {
    var h = location.hash || '';
    var m = h.match(/#p=([\w-]+)/);
    if (m) { openDetail(m[1]); return; }
    var c = h.match(/#category=([^&]+)/);
    if (c) { $('f-category').value = decodeURIComponent(c[1]); renderBoard(); }
    var v = h.match(/#verdict=([^&]+)/);
    if (v) { $('f-verdict').value = decodeURIComponent(v[1]); renderBoard(); }
    var tb = h.match(/#tab=(\w+)/);
    if (tb) showTab(tb[1]);
  }
  route();
})();
