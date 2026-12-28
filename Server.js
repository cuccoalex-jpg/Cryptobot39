const express = require('express');
const ccxt = require('ccxt');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 5000;
const API_KEY = process.env.API_KEY || '';
const API_SECRET = process.env.API_SECRET || '';

const exchange = new ccxt.kraken({
    apiKey: API_KEY,
    secret: API_SECRET,
    enableRateLimit: true,
});

let botRunning = true;
let lastLog = "Bot Kraken USD avviato: anti-churn fee, uscita LIMIT più paziente, anti-dump 1h, doppio Fib, SL -1.90%.";
let scannedSymbolsCount = 0;
let activeMoversCount = 0;
let consecutiveStops = 0;
let stopStreakPauseUntil = 0;
let observedFeeRoundtripPct = null;

let marketContext = {
    regime: 'LATERALE',
    thermometer: 'TIEPIDO',
    thermometerScore: 50,
    canBuy: false,
    baseGrossTpPct: 2.35,
    btcChg1hGrossPct: 0,
    btcChg3hGrossPct: 0,
    btcTrendOk: false,
    btcFib2dPos: null,
    label: "TERMOMETRO BTC: IN ANALISI"
};

let activePositions = {};
let assetCooldowns = {};
let blockedBuySymbols = {};
let spreadSkipStreak = {};

const excludedAssets = new Set([
    'BTC', 'XBT', 'XXBT',
    'ETH', 'XETH',
    'EUR', 'ZEUR', 'USDC', 'EURC', 'USDT', 'DAI', 'PYUSD', 'KFEE', 'USD', 'ZUSD',
    'RIVER'
]);

// ================= PARAMETRI NETTI, USCITA AGGRESSIVA & ANTI-PUMP MORTO (QUOTE USD) =================
const QUOTE_CODES = ['USD', 'ZUSD'];
const EST_FEE_ROUNDTRIP_PCT = Number(process.env.EST_FEE_ROUNDTRIP_PCT || 1.20);
const MIN_NET_PROFIT_PCT = Number(process.env.MIN_NET_PROFIT_PCT || 0.50);
const MIN_GROSS_TP_FLOOR_PCT = 2.35;

// Trailing TP: si arma a +2.40% e vende se ritraccia di 0.35% dal picco (con cuscinetto anti-quasi-pari)
const TRAILING_ARM_GROSS_PCT = 2.40;
const TRAILING_STEP_PCT = 0.35;
const TRAILING_MIN_BUFFER_ABOVE_FEE_PCT = 0.65;

const FIXED_SL_GROSS_PCT = -1.90;
const MIN_HOLD_SECONDS_FOR_TP = 30;
const LIMIT_SELL_WAIT_MS = 6000;

const MIN_USD_RESERVE = 0.02;
const USE_POST_ONLY_BUY = false;
const LIMIT_BUY_SLIPPAGE_PCT = 0.00;
const LIMIT_SELL_SLIPPAGE_PCT = 0.12;
const MAX_ALLOWED_SPREAD_PCT = 0.50;
const MIN_BOOK_DEPTH_USD = 900;
const MIN_BID_ASK_RATIO = 0.85;
const MIN_TRACKED_POSITION_USD = 0.50;
const MIN_COIN_AMOUNT_FLOOR = 0.0005;

const POST_SELL_COOLDOWN_MS = 60 * 60 * 1000;
const POST_STOP_COOLDOWN_MS = 4 * 60 * 60 * 1000;
const CONSECUTIVE_STOPS_TO_PAUSE = 2;
const STOP_STREAK_PAUSE_MS = 90 * 60 * 1000;
const UNBUYABLE_SYMBOL_COOLDOWN_MS = 3 * 60 * 60 * 1000;
const SPREAD_STREAK_TO_BLOCK = 3;
const SPREAD_BLOCK_COOLDOWN_MS = 30 * 60 * 1000;

const TOP_MOVERS_TO_ANALYZE = 16;
const MIN_RECENT_RANGE_PCT = 1.45;
const MIN_QUOTE_VOLUME_USD = 180000;
const MAX_CANDIDATES_PER_CYCLE = 2;
const LOOP_SLEEP_MS = 15000;

// Filtro movimento reale & anti-fine-corsa sugli ultimi 20 minuti (5m)
const MIN_AVG_CANDLE_RANGE_5M_PCT = 0.30;
const MIN_LAST_CANDLE_RANGE_5M_PCT = 0.20;
const MIN_ACTIVE_BARS_IN_LAST_3 = 3;
const MIN_POS_IN_RECENT_12_RANGE = 0.45;
const MAX_POS_IN_RECENT_12_RANGE = 0.85;
const MAX_RSI_ENTRY = 62;
const MIN_VOL_RATIO_5M = 1.25;
const MAX_UPPER_WICK_TO_BODY_RATIO = 2.1;

// Anti-post-dump 1h & anti-estensione 5m
const DUMP_LOOKBACK_1H = 10;
const MAX_DUMP_DROP_1H_PCT = 6.5;
const MAX_DIST_FROM_EMA14_5M_PCT = 1.35;
const MAX_BAR_TO_AVG_RANGE_RATIO = 2.7;

// Parametri doppio Fibonacci (avviso BUY / NO BUY)
const FIB_2D_CANDLES_1H = 48;          // ~2 giorni su 1h
const FIB_NEAR_CANDLES_5M = 36;        // ~3 ore su 5m (ravvicinato)
const FIB_2D_MIN_RATIO = 0.236;        // sotto = breakdown
const FIB_2D_MAX_RATIO = 1.05;         // oltre = estensione estrema / rischio scarico
const FIB_NEAR_MIN_RATIO = 0.236;      // sotto = debolezza locale
const FIB_NEAR_MAX_RATIO = 0.92;       // sopra = troppo vicino al tetto locale

function toNum(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

function normalizeAssetCode(rawCurrency) {
    if (!rawCurrency) return '';
    let clean = String(rawCurrency).toUpperCase().replace(/^[XZ]/, '');
    if (clean === 'XBT') clean = 'BTC';
    return clean;
}

function isExcludedAsset(rawOrCleanCurrency) {
    const upper = String(rawOrCleanCurrency || '').toUpperCase();
    const norm = normalizeAssetCode(upper);
    return excludedAssets.has(upper) || excludedAssets.has(norm);
}

function isMeaningfulHolding(amount, priceUsd) {
    if (!amount || amount <= MIN_COIN_AMOUNT_FLOOR) return false;
    if (priceUsd && priceUsd > 0) return (amount * priceUsd) >= MIN_TRACKED_POSITION_USD;
    return amount >= 0.01;
}

function getEffectiveFeeRoundtripPct() {
    const base = Number.isFinite(EST_FEE_ROUNDTRIP_PCT) ? EST_FEE_ROUNDTRIP_PCT : 1.20;
    if (Number.isFinite(observedFeeRoundtripPct) && observedFeeRoundtripPct > 0) {
        return Math.max(base, observedFeeRoundtripPct);
    }
    return base;
}

function computeRequiredGrossTpPct(spreadPct = 0.25) {
    const fee = getEffectiveFeeRoundtripPct();
    const net = Number.isFinite(MIN_NET_PROFIT_PCT) ? MIN_NET_PROFIT_PCT : 0.50;
    const req = fee + net + Math.max(0, spreadPct);
    return Math.max(MIN_GROSS_TP_FLOOR_PCT, Number(req.toFixed(2)));
}

function extractUsdBalances(balance) {
    const freeMap = balance?.free || {};
    const usedMap = balance?.used || {};
    const totalMap = balance?.total || {};
    const infoMap = balance?.info || {};

    const freeUsd = Math.max(0, ...[
        freeMap['USD'], freeMap['ZUSD'], balance?.['USD']?.free, balance?.['ZUSD']?.free,
    ].map(toNum));

    const totalUsd = Math.max(freeUsd, ...[
        totalMap['USD'], totalMap['ZUSD'], infoMap['ZUSD'], infoMap['USD'],
        balance?.['USD']?.total, balance?.['ZUSD']?.total,
    ].map(toNum));

    const usedUsd = Math.max(0, ...[
        usedMap['USD'], usedMap['ZUSD'], balance?.['USD']?.used, balance?.['ZUSD']?.used,
    ].map(toNum), Math.max(0, totalUsd - freeUsd));

    return { freeUsd, usedUsd, totalUsd };
}

function isSymbolBlockedForBuy(symbol) {
    const exp = blockedBuySymbols[symbol];
    if (!exp) return false;
    if (Date.now() >= exp) {
        delete blockedBuySymbols[symbol];
        return false;
    }
    return true;
}

function blockSymbolForBuy(symbol, reason, durationMs = UNBUYABLE_SYMBOL_COOLDOWN_MS) {
    blockedBuySymbols[symbol] = Date.now() + durationMs;
    console.log(`[ESCLUSA BUY ${Math.round(durationMs / 60000)}m] ${symbol}: ${reason}`);
}

function isAssetInCooldown(assetOrSymbol) {
    const base = normalizeAssetCode(String(assetOrSymbol).split('/')[0]);
    const exp = assetCooldowns[base];
    if (!exp) return false;
    if (Date.now() >= exp) {
        delete assetCooldowns[base];
        return false;
    }
    return true;
}

function setAssetCooldown(assetOrSymbol, durationMs, reason) {
    const base = normalizeAssetCode(String(assetOrSymbol).split('/')[0]);
    if (!base) return;
    const nextExp = Date.now() + durationMs;
    if (!assetCooldowns[base] || nextExp > assetCooldowns[base]) {
        assetCooldowns[base] = nextExp;
    }
    console.log(`[COOLDOWN ${Math.round(durationMs / 60000)}m] ${base}: ${reason}`);
}

function recordSpreadSkip(symbol, spreadPct) {
    const nextStreak = (spreadSkipStreak[symbol] || 0) + 1;
    spreadSkipStreak[symbol] = nextStreak;
    console.log(`[SKIP BOOK] ${symbol}: Spread ${spreadPct.toFixed(2)}% (streak ${nextStreak}/${SPREAD_STREAK_TO_BLOCK})`);
    if (nextStreak >= SPREAD_STREAK_TO_BLOCK) {
        spreadSkipStreak[symbol] = 0;
        blockSymbolForBuy(symbol, `spread alto ripetuto (${spreadPct.toFixed(2)}%)`, SPREAD_BLOCK_COOLDOWN_MS);
    }
}

function clearSpreadSkip(symbol) {
    if (spreadSkipStreak[symbol]) delete spreadSkipStreak[symbol];
}

async function refreshObservedFeeRoundtrip() {
    try {
        const trades = await exchange.fetchMyTrades(undefined, undefined, 20);
        if (!Array.isArray(trades) || trades.length < 4) return;
        const ratios = [];
        for (const t of trades) {
            const cost = toNum(t?.cost);
            const fee = toNum(t?.fee?.cost);
            if (cost > 0 && fee > 0) {
                ratios.push((fee / cost) * 100);
            }
        }
        if (ratios.length >= 4) {
            const avgLegPct = ratios.reduce((a, b) => a + b, 0) / ratios.length;
            observedFeeRoundtripPct = Number((avgLegPct * 2).toFixed(2));
        }
    } catch (e) {}
}

// ================= FIBONACCI (2 GIORNI + RAVVICINATO) =================

function computeFibLevels(ohlcv, lookback = 36) {
    if (!Array.isArray(ohlcv) || ohlcv.length < 10) return null;
    const slice = ohlcv.slice(-lookback);
    let swingLow = Infinity;
    let swingHigh = -Infinity;

    for (const c of slice) {
        const l = toNum(c[3]);
        const h = toNum(c[2]);
        if (l > 0 && l < swingLow) swingLow = l;
        if (h > swingHigh) swingHigh = h;
    }

    const lastClose = toNum(slice[slice.length - 1]?.[4]);
    if (!Number.isFinite(swingLow) || !Number.isFinite(swingHigh) || swingHigh <= swingLow || lastClose <= 0) {
        return null;
    }

    const diff = swingHigh - swingLow;
    const rangePct = (diff / swingLow) * 100;
    const ratio = (lastClose - swingLow) / diff;

    return {
        swingLow,
        swingHigh,
        lastClose,
        rangePct,
        ratio,
        fib0382: swingHigh - diff * 0.382,
        fib0500: swingHigh - diff * 0.500,
        fib0618: swingHigh - diff * 0.618,
        fib0786: swingHigh - diff * 0.786
    };
}

function evaluateDualFibonacciGate(ohlcv5m, ohlcv1h) {
    const fib2d = computeFibLevels(ohlcv1h, FIB_2D_CANDLES_1H);
    const fibNear = computeFibLevels(ohlcv5m, FIB_NEAR_CANDLES_5M);

    if (!fib2d || !fibNear) {
        return { ok: false, reason: 'fib non disponibile', fib2d, fibNear };
    }
    if (fib2d.ratio < FIB_2D_MIN_RATIO) {
        return { ok: false, reason: `fib2d breakdown (${fib2d.ratio.toFixed(2)})`, fib2d, fibNear };
    }
    if (fib2d.ratio > FIB_2D_MAX_RATIO) {
        return { ok: false, reason: `fib2d esteso/scarico (${fib2d.ratio.toFixed(2)})`, fib2d, fibNear };
    }
    if (fibNear.ratio < FIB_NEAR_MIN_RATIO) {
        return { ok: false, reason: `fibNear debole (${fibNear.ratio.toFixed(2)})`, fib2d, fibNear };
    }
    if (fibNear.ratio > FIB_NEAR_MAX_RATIO) {
        return { ok: false, reason: `fibNear sul tetto (${fibNear.ratio.toFixed(2)})`, fib2d, fibNear };
    }
    if (fib2d.ratio < 0.382 && fibNear.ratio < 0.50) {
        return { ok: false, reason: `fib2d/near deboli (${fib2d.ratio.toFixed(2)}/${fibNear.ratio.toFixed(2)})`, fib2d, fibNear };
    }

    return {
        ok: true,
        reason: `OK 2d:${fib2d.ratio.toFixed(2)} near:${fibNear.ratio.toFixed(2)}`,
        fib2d,
        fibNear
    };
}

function hasRecent1hDump(ohlcv1h) {
    if (!Array.isArray(ohlcv1h) || ohlcv1h.length < DUMP_LOOKBACK_1H) return false;
    const slice = ohlcv1h.slice(-DUMP_LOOKBACK_1H);
    let peak = -Infinity;
    let troughAfterPeak = Infinity;
    for (const c of slice) {
        const h = toNum(c[2]);
        const l = toNum(c[3]);
        if (h > peak) {
            peak = h;
            troughAfterPeak = l > 0 ? l : Infinity;
        } else if (l > 0 && l < troughAfterPeak) {
            troughAfterPeak = l;
        }
    }
    if (!Number.isFinite(peak) || peak <= 0 || !Number.isFinite(troughAfterPeak)) return false;
    const dropPct = ((peak - troughAfterPeak) / peak) * 100;
    return dropPct >= MAX_DUMP_DROP_1H_PCT;
}

// ================= DASHBOARD MINIMALE =================

function renderOpenPositionsHtml() {
    const entries = Object.entries(activePositions);
    if (entries.length === 0) return `<p>Nessuna posizione aperta.</p>`;

    const rows = entries.map(([sym, pos]) => {
        const amt = toNum(pos.amount);
        const entry = toNum(pos.entryPrice).toFixed(6);
        const tpGross = toNum(pos.targetGrossTpPct || MIN_GROSS_TP_FLOOR_PCT).toFixed(2);
        return `
            <tr>
                <td style="padding:8px;border-bottom:1px solid #333;"><b>${sym}</b></td>
                <td style="padding:8px;border-bottom:1px solid #333;">${amt} (carico USD ${entry})</td>
                <td style="padding:8px;border-bottom:1px solid #333;"><b>+${tpGross}% lordo</b></td>
            </tr>
        `;
    }).join('');

    return `
        <table style="width:100%;border-collapse:collapse;margin-top:10px;background:#1a1a1a;">
            <thead>
                <tr style="background:#242424;text-align:left;">
                    <th style="padding:8px;">Comprato</th>
                    <th style="padding:8px;">Quantita / Carico</th>
                    <th style="padding:8px;">TP Lordo</th>
                </tr>
            </thead>
            <tbody>${rows}</tbody>
        </table>
    `;
}

app.get('/', (req, res) => {
    const color = marketContext.regime === 'FAVOREVOLE' ? '#4ade80' : (marketContext.regime === 'LATERALE' ? '#facc15' : '#f87171');
    const tpFloor = computeRequiredGrossTpPct(0.25);
    res.send(`
        <html>
            <head><title>Cryptobot39 USD</title></head>
            <body style="font-family: Arial; padding: 20px; background: #111; color: #fff;">
                <h2>Posizioni & TP Lordo (USD)</h2>
                <p style="color:${color};">${marketContext.label} | ${botRunning ? 'ATTIVO' : 'FERMO'} | Fee A/R: ${getEffectiveFeeRoundtripPct().toFixed(2)}% | TP min: +${tpFloor.toFixed(2)}% | Trail: +${TRAILING_ARM_GROSS_PCT.toFixed(2)}% (-${TRAILING_STEP_PCT.toFixed(2)}%) | SL: ${FIXED_SL_GROSS_PCT.toFixed(2)}%</p>
                ${renderOpenPositionsHtml()}
            </body>
        </html>
    `);
});

app.get('/api/positions', (req, res) => {
    res.json({
        success: true,
        quote: 'USD',
        estFeeRoundtripPct: EST_FEE_ROUNDTRIP_PCT,
        observedFeeRoundtripPct,
        effectiveFeeRoundtripPct: getEffectiveFeeRoundtripPct(),
        minNetProfitPct: MIN_NET_PROFIT_PCT,
        trailingArmGrossPct: TRAILING_ARM_GROSS_PCT,
        trailingStepPct: TRAILING_STEP_PCT,
        trailingMinBufferAboveFeePct: TRAILING_MIN_BUFFER_ABOVE_FEE_PCT,
        fixedSlGrossPct: FIXED_SL_GROSS_PCT,
        consecutiveStops,
        stopStreakPauseUntil,
        lastLog,
        marketContext,
        positions: activePositions,
        blockedBuySymbols,
        assetCooldowns
    });
});

app.post('/api/adopt', async (req, res) => {
    try {
        const { symbol, entryPrice, targetGrossTpPct } = req.body || {};
        if (!symbol || !Number(entryPrice) || Number(entryPrice) <= 0) {
            return res.status(400).json({ success: false, error: 'Serve symbol (es. MEME/USD) e entryPrice > 0' });
        }
        await exchange.loadMarkets();
        const normSym = String(symbol).toUpperCase();
        const base = normalizeAssetCode(normSym.split('/')[0]);
        const balance = await exchange.fetchBalance();
        const freeAmt = toNum(
            balance.free?.[base] ??
            balance.free?.[normSym.split('/')[0]] ??
            balance.free?.[`X${base}`] ??
            balance.total?.[base]
        );
        const ticker = await exchange.fetchTicker(normSym);
        const currentPrice = toNum(ticker?.last) || Number(entryPrice);
        const pnlGrossPct = ((currentPrice - Number(entryPrice)) / Number(entryPrice)) * 100;

        delete assetCooldowns[base];
        delete blockedBuySymbols[normSym];

        activePositions[normSym] = {
            entryPrice: Number(entryPrice),
            currentPrice,
            amount: freeAmt,
            pnlGrossPct,
            peakPnlPct: Math.max(0, pnlGrossPct),
            trailingArmed: pnlGrossPct >= TRAILING_ARM_GROSS_PCT,
            targetGrossTpPct: Number(targetGrossTpPct) || computeRequiredGrossTpPct(0.25),
            stopLossGrossPct: FIXED_SL_GROSS_PCT,
            time: Date.now()
        };

        lastLog = `Adottata posizione ${normSym} @ ${entryPrice}`;
        res.json({ success: true, position: activePositions[normSym] });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/toggle', (req, res) => {
    botRunning = !botRunning;
    lastLog = `Bot ${botRunning ? 'riattivato' : 'messo in pausa'} via API.`;
    res.json({ success: true, botRunning, message: lastLog });
});

app.post('/api/pause', (req, res) => {
    botRunning = false;
    lastLog = 'Bot messo in pausa via API.';
    res.json({ success: true, botRunning, message: lastLog });
});

app.post('/api/resume', (req, res) => {
    botRunning = true;
    consecutiveStops = 0;
    stopStreakPauseUntil = 0;
    lastLog = 'Bot riattivato via API.';
    res.json({ success: true, botRunning, message: lastLog });
});

// ================= SUITE INDICATORI =================

function calculateSMA(values, period) {
    if (!values || values.length < period) return null;
    const slice = values.slice(-period);
    return slice.reduce((a, b) => a + b, 0) / period;
}

function calculateEMA(values, period) {
    if (!values || values.length < period) return null;
    const k = 2 / (period + 1);
    let ema = values.slice(0, period).reduce((sum, v) => sum + v, 0) / period;
    for (let i = period; i < values.length; i++) ema = values[i] * k + ema * (1 - k);
    return ema;
}

function calculateMomentum(values, period = 10) {
    if (!values || values.length <= period) return { diff: 0, pct: 0 };
    const cur = values[values.length - 1];
    const prev = values[values.length - 1 - period];
    if (!prev || prev <= 0) return { diff: 0, pct: 0 };
    return { diff: cur - prev, pct: ((cur - prev) / prev) * 100 };
}

function calculateRSI(closes, period = 14) {
    if (!closes || closes.length <= period) return 50;
    let gains = 0, losses = 0;
    for (let i = 1; i <= period; i++) {
        const diff = closes[i] - closes[i - 1];
        if (diff >= 0) gains += diff; else losses -= diff;
    }
    let avgGain = gains / period, avgLoss = losses / period;
    for (let i = period + 1; i < closes.length; i++) {
        const diff = closes[i] - closes[i - 1];
        avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
        avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
    }
    if (avgLoss === 0) return 100;
    return 100 - (100 / (1 + avgGain / avgLoss));
}

function calculateMACD(closes, fast = 12, slow = 26, signalPeriod = 9) {
    if (!closes || closes.length < slow + 2) return null;
    const series = [];
    for (let end = slow; end <= closes.length; end++) {
        const sub = closes.slice(0, end);
        const f = calculateEMA(sub, fast);
        const s = calculateEMA(sub, slow);
        if (f !== null && s !== null) series.push(f - s);
    }
    if (series.length < signalPeriod) return null;
    const macdLine = series[series.length - 1];
    const signalLine = calculateEMA(series, signalPeriod);
    const hist = signalLine !== null ? macdLine - signalLine : 0;
    return { macdLine, signalLine, hist, isBullish: hist > 0 || macdLine > (signalLine || 0) };
}

function calculateParabolicSAR(ohlcv, step = 0.02, maxStep = 0.2) {
    if (!ohlcv || ohlcv.length < 6) return null;
    let isLong = ohlcv[1][4] >= ohlcv[0][4];
    let af = step;
    let ep = isLong ? Math.max(ohlcv[0][2], ohlcv[1][2]) : Math.min(ohlcv[0][3], ohlcv[1][3]);
    let sar = isLong ? ohlcv[0][3] : ohlcv[0][2];

    for (let i = 2; i < ohlcv.length; i++) {
        const prevLow = ohlcv[i - 1][3];
        const prevHigh = ohlcv[i - 1][2];
        const curHigh = ohlcv[i][2];
        const curLow = ohlcv[i][3];
        let nextSar = sar + af * (ep - sar);

        if (isLong) {
            if (i >= 2 && ohlcv[i - 2][3] < nextSar) nextSar = ohlcv[i - 2][3];
            if (prevLow < nextSar) nextSar = prevLow;
            if (curLow < nextSar) {
                isLong = false; sar = ep; ep = curLow; af = step;
            } else {
                sar = nextSar;
                if (curHigh > ep) { ep = curHigh; af = Math.min(maxStep, af + step); }
            }
        } else {
            if (i >= 2 && ohlcv[i - 2][2] > nextSar) nextSar = ohlcv[i - 2][2];
            if (prevHigh > nextSar) nextSar = prevHigh;
            if (curHigh > nextSar) {
                isLong = true; sar = ep; ep = curHigh; af = step;
            } else {
                sar = nextSar;
                if (curLow < ep) { ep = curLow; af = Math.min(maxStep, af + step); }
            }
        }
    }
    return { sar, isLong };
}

// ================= BOOK =================

async function evaluateOrderBook(symbol, side = 'buy', trackSpread = false) {
    try {
        const book = await exchange.fetchOrderBook(symbol, 15);
        const bids = Array.isArray(book?.bids) ? book.bids : [];
        const asks = Array.isArray(book?.asks) ? book.asks : [];
        if (!bids.length || !asks.length) return { ok: false, reason: "Book vuoto" };

        const bestBid = toNum(bids[0][0]);
        const bestAsk = toNum(asks[0][0]);
        if (bestBid <= 0 || bestAsk <= 0 || bestAsk < bestBid) return { ok: false, reason: "Bid/Ask non validi" };

        const spreadPct = ((bestAsk - bestBid) / ((bestBid + bestAsk) / 2)) * 100;
        const bidDepthUsd = bids.slice(0, 10).reduce((s, l) => s + ((l[0] > 0 && l[1] > 0) ? l[0] * l[1] : 0), 0);
        const askDepthUsd = asks.slice(0, 10).reduce((s, l) => s + ((l[0] > 0 && l[1] > 0) ? l[0] * l[1] : 0), 0);
        const totalDepth = side === 'buy' ? askDepthUsd : bidDepthUsd;
        const bidAskRatio = askDepthUsd > 0 ? bidDepthUsd / askDepthUsd : 1;

        if (spreadPct > MAX_ALLOWED_SPREAD_PCT) {
            if (trackSpread) recordSpreadSkip(symbol, spreadPct);
            return { ok: false, spreadExceeded: true, bestBid, bestAsk, spreadPct, bidDepthUsd, askDepthUsd, bidAskRatio };
        }
        if (totalDepth < MIN_BOOK_DEPTH_USD) {
            return { ok: false, bestBid, bestAsk, spreadPct, bidDepthUsd, askDepthUsd, bidAskRatio, reason: `Depth USD ${totalDepth.toFixed(0)}` };
        }
        if (trackSpread) clearSpreadSkip(symbol);
        return { ok: true, bestBid, bestAsk, spreadPct, bidDepthUsd, askDepthUsd, bidAskRatio };
    } catch (e) {
        return { ok: false, reason: e.message };
    }
}

// ================= USCITA AGGRESSIVA IN BID (MARKET SOLO SU STOP LOSS O FALLBACK) =================

async function sellPosition(symbol, freeAmt, isStopLoss) {
    const sellAmt = Number(exchange.amountToPrecision(symbol, freeAmt));
    const amt = sellAmt > 0 ? sellAmt : freeAmt;

    if (isStopLoss) {
        return await exchange.createOrder(symbol, 'market', 'sell', amt);
    }

    try {
        const book = await evaluateOrderBook(symbol, 'sell', false);
        const targetPrice = book.ok && book.bestBid > 0
            ? Number(exchange.priceToPrecision(symbol, book.bestBid * (1 - LIMIT_SELL_SLIPPAGE_PCT / 100)))
            : null;

        if (targetPrice && targetPrice > 0) {
            const order = await exchange.createOrder(symbol, 'limit', 'sell', amt, targetPrice);
            await new Promise(r => setTimeout(r, LIMIT_SELL_WAIT_MS));

            let finalOrder = order;
            try { finalOrder = await exchange.fetchOrder(order.id, symbol); } catch (e) {}

            if (finalOrder?.status === 'closed' || toNum(finalOrder?.filled) >= amt * 0.95) {
                return finalOrder;
            }

            try { await exchange.cancelOrder(order.id, symbol); } catch (e) {}

            const remaining = Math.max(0, amt - toNum(finalOrder?.filled));
            const marketAmt = Number(exchange.amountToPrecision(symbol, remaining > 0 ? remaining : amt)) || (remaining > 0 ? remaining : amt);
            return await exchange.createOrder(symbol, 'market', 'sell', marketAmt);
        }
    } catch (e) {}

    return await exchange.createOrder(symbol, 'market', 'sell', amt);
}

// ================= SCREENING & TERMOMETRO BTC (USD) =================

function selectActiveMoversFromTickers(allUsdAltSymbols, tickersMap) {
    const movers = [];
    for (const symbol of allUsdAltSymbols) {
        if (isAssetInCooldown(symbol) || isSymbolBlockedForBuy(symbol)) continue;
        const t = tickersMap?.[symbol];
        if (!t) continue;

        const last = toNum(t.last);
        if (last <= 0) continue;
        const high = toNum(t.high) || last;
        const low = toNum(t.low) || last;
        const pct = Math.abs(toNum(t.percentage));
        let quoteVol = toNum(t.quoteVolume);
        if (quoteVol <= 0 && toNum(t.baseVolume) > 0) quoteVol = toNum(t.baseVolume) * last;

        const rangePct = low > 0 ? ((high - low) / low) * 100 : pct;
        if (quoteVol < MIN_QUOTE_VOLUME_USD) continue;
        if (rangePct < MIN_RECENT_RANGE_PCT && pct < MIN_RECENT_RANGE_PCT) continue;

        movers.push({ symbol, score: rangePct * 1.1 + pct * 1.0 + Math.min(12, quoteVol / 50000) });
    }
    movers.sort((a, b) => b.score - a.score);
    return movers.slice(0, TOP_MOVERS_TO_ANALYZE).map(m => m.symbol);
}

async function evaluateMarketRegime() {
    const btcSymbol = exchange.markets['BTC/USD'] ? 'BTC/USD' : (exchange.markets['XBT/USD'] ? 'XBT/USD' : null);
    if (!btcSymbol) {
        return {
            regime: 'LATERALE', thermometer: 'TIEPIDO', thermometerScore: 50,
            canBuy: true, baseGrossTpPct: computeRequiredGrossTpPct(0.25),
            btcChg1hGrossPct: 0, btcChg3hGrossPct: 0, btcTrendOk: true, btcFib2dPos: null,
            label: "TERMOMETRO BTC: ND (TIEPIDO)"
        };
    }
    try {
        const [ohlcv15m, ohlcv1h] = await Promise.all([
            exchange.fetchOHLCV(btcSymbol, '15m', undefined, 32),
            exchange.fetchOHLCV(btcSymbol, '1h', undefined, FIB_2D_CANDLES_1H)
        ]);
        const c15 = (ohlcv15m || []).map(c => c[4]);
        const c1h = (ohlcv1h || []).map(c => c[4]);
        const p15Now = c15[c15.length - 1] || 0;
        const p15Prev4 = c15[Math.max(0, c15.length - 5)] || p15Now;
        const p1hNow = c1h[c1h.length - 1] || p15Now;
        const p1hPrev3 = c1h[Math.max(0, c1h.length - 4)] || p1hNow;

        const chg1hGrossPct = p15Prev4 > 0 ? ((p15Now - p15Prev4) / p15Prev4) * 100 : 0;
        const chg3hGrossPct = p1hPrev3 > 0 ? ((p1hNow - p1hPrev3) / p1hPrev3) * 100 : 0;
        const ema7_15m = calculateEMA(c15, 7);
        const ema14_15m = calculateEMA(c15, 14);
        const ema21_15m = calculateEMA(c15, 21);
        const fibBtc2d = computeFibLevels(ohlcv1h, FIB_2D_CANDLES_1H);
        const btcFib2dPos = fibBtc2d ? Number(fibBtc2d.ratio.toFixed(2)) : null;

        let score = 50;
        if (chg1hGrossPct >= 0.40) score += 15; else if (chg1hGrossPct <= -0.60) score -= 22; else score += chg1hGrossPct * 12;
        if (chg3hGrossPct >= 0.50) score += 12; else if (chg3hGrossPct <= -1.10) score -= 20; else score += chg3hGrossPct * 6;
        if (ema7_15m && ema14_15m && ema21_15m) {
            if (ema7_15m > ema14_15m && ema14_15m > ema21_15m) score += 12;
            else if (ema7_15m < ema14_15m && ema14_15m < ema21_15m) score -= 14;
        }
        if (fibBtc2d && fibBtc2d.ratio < 0.20) score -= 12;
        score = Math.max(0, Math.min(100, Math.round(score)));

        const btcTrendOk = score >= 42;

        if (score < 32 || (fibBtc2d && fibBtc2d.ratio < 0.12 && chg1hGrossPct < -0.50)) {
            return {
                regime: 'SFAVOREVOLE', thermometer: 'GELIDO', thermometerScore: score,
                canBuy: false, baseGrossTpPct: computeRequiredGrossTpPct(0.30),
                btcChg1hGrossPct: chg1hGrossPct, btcChg3hGrossPct: chg3hGrossPct,
                btcTrendOk: false, btcFib2dPos,
                label: `TERMOMETRO BTC: GELIDO (${score}/100, 1h ${chg1hGrossPct.toFixed(2)}%) -> NO BUY`
            };
        }
        if (score >= 68) {
            return {
                regime: 'FAVOREVOLE', thermometer: 'CALDO', thermometerScore: score,
                canBuy: true, baseGrossTpPct: computeRequiredGrossTpPct(0.20),
                btcChg1hGrossPct: chg1hGrossPct, btcChg3hGrossPct: chg3hGrossPct,
                btcTrendOk: true, btcFib2dPos,
                label: `TERMOMETRO BTC: CALDO (${score}/100, 1h +${chg1hGrossPct.toFixed(2)}%) -> FIB GATE`
            };
        }
        const therm = score < 46 ? 'FREDDO' : 'TIEPIDO';
        return {
            regime: 'LATERALE', thermometer: therm, thermometerScore: score,
            canBuy: true, baseGrossTpPct: computeRequiredGrossTpPct(0.25),
            btcChg1hGrossPct: chg1hGrossPct, btcChg3hGrossPct: chg3hGrossPct,
            btcTrendOk, btcFib2dPos,
            label: `TERMOMETRO BTC: ${therm} (${score}/100, 1h ${chg1hGrossPct.toFixed(2)}%) -> FIB GATE`
        };
    } catch (e) {
        return {
            regime: 'LATERALE', thermometer: 'TIEPIDO', thermometerScore: 50,
            canBuy: true, baseGrossTpPct: computeRequiredGrossTpPct(0.25),
            btcChg1hGrossPct: 0, btcChg3hGrossPct: 0, btcTrendOk: true, btcFib2dPos: null,
            label: "TERMOMETRO BTC: FALLBACK (TIEPIDO)"
        };
    }
}

function analyzeAltcoinIndicators(ohlcv5m, ohlcv15m, ohlcv1h, regime) {
    if (!ohlcv5m || ohlcv5m.length < 26 || !ohlcv15m || ohlcv15m.length < 15) return { valid: false, score: 0 };

    if (hasRecent1hDump(ohlcv1h)) return { valid: false, score: 0, fibReason: 'dump 1h recente' };

    const fibGate = evaluateDualFibonacciGate(ohlcv5m, ohlcv1h);
    if (!fibGate.ok) return { valid: false, score: 0, fibReason: fibGate.reason };

    const closes5m = ohlcv5m.map(c => c[4]);
    const vols5m = ohlcv5m.map(c => c[5] || 0);
    const closes15m = ohlcv15m.map(c => c[4]);
    const curPrice = closes5m[closes5m.length - 1];
    if (!curPrice || curPrice <= 0) return { valid: false, score: 0 };

    const last4 = ohlcv5m.slice(-4);
    const avgCandleRangePct = last4.reduce((sum, c) => {
        const high = toNum(c[2]);
        const low = toNum(c[3]);
        return sum + (low > 0 ? ((high - low) / low) * 100 : 0);
    }, 0) / last4.length;
    if (avgCandleRangePct < MIN_AVG_CANDLE_RANGE_5M_PCT) return { valid: false, score: 0 };

    const lastBar = ohlcv5m[ohlcv5m.length - 1];
    const lastOpen = toNum(lastBar[1]);
    const lastHigh = toNum(lastBar[2]);
    const lastLow = toNum(lastBar[3]);
    const lastClose = toNum(lastBar[4]);
    const lastBarRangePct = lastLow > 0 ? ((lastHigh - lastLow) / lastLow) * 100 : 0;
    if (lastBarRangePct < MIN_LAST_CANDLE_RANGE_5M_PCT) return { valid: false, score: 0 };
    if (avgCandleRangePct > 0 && (lastBarRangePct / avgCandleRangePct) > MAX_BAR_TO_AVG_RANGE_RATIO) return { valid: false, score: 0 };

    if (lastClose < lastOpen) return { valid: false, score: 0 };
    const body = Math.max(lastClose - lastOpen, curPrice * 0.0005);
    const upperWick = Math.max(0, lastHigh - lastClose);
    if ((upperWick / body) > MAX_UPPER_WICK_TO_BODY_RATIO) return { valid: false, score: 0 };

    const last3Vols = vols5m.slice(-3);
    const activeBars = last3Vols.filter(v => v > 0).length;
    if (activeBars < MIN_ACTIVE_BARS_IN_LAST_3) return { valid: false, score: 0 };

    const last12 = ohlcv5m.slice(-12);
    const recentHigh = Math.max(...last12.map(c => toNum(c[2])));
    const recentLow = Math.min(...last12.map(c => toNum(c[3]) || Infinity));
    if (recentHigh > recentLow && Number.isFinite(recentLow)) {
        const posInRange = (curPrice - recentLow) / (recentHigh - recentLow);
        if (posInRange < MIN_POS_IN_RECENT_12_RANGE || posInRange > MAX_POS_IN_RECENT_12_RANGE) {
            return { valid: false, score: 0 };
        }
    }

    const avgVol = vols5m.slice(-10, -1).reduce((a, b) => a + b, 0) / 9;
    const volLast = vols5m[vols5m.length - 1] || 0;
    const volPrev = vols5m[vols5m.length - 2] || 0;
    const volRatio = avgVol > 0 ? Math.max(volLast, volPrev) / avgVol : 1;
    if (volRatio < MIN_VOL_RATIO_5M) return { valid: false, score: 0 };

    const ema7 = calculateEMA(closes5m, 7);
    const ema14 = calculateEMA(closes5m, 14);
    const ema25 = calculateEMA(closes5m, 25);
    const sma10 = calculateSMA(closes5m, 10);
    const sma20 = calculateSMA(closes5m, 20);
    const ema14_15m = calculateEMA(closes15m, 14);
    const sar5m = calculateParabolicSAR(ohlcv5m, 0.02, 0.2);
    const mom10 = calculateMomentum(closes5m, 10);
    const mom5 = calculateMomentum(closes5m, 5);
    const rsi14 = calculateRSI(closes5m, 14);
    const macd = calculateMACD(closes5m, 12, 26, 9);

    if (ema14 && ((curPrice - ema14) / ema14) * 100 > MAX_DIST_FROM_EMA14_5M_PCT) return { valid: false, score: 0 };
    if (rsi14 < 45 || rsi14 > MAX_RSI_ENTRY) return { valid: false, score: 0 };
    if (mom5.pct <= 0.12 || mom10.pct <= 0.20) return { valid: false, score: 0 };
    if (!ema7 || !ema14 || !ema25 || !(ema7 > ema14 && ema14 > ema25)) return { valid: false, score: 0 };

    let bullSignals = 2;
    let score = 3.0;
    if (sma10 && sma20 && sma10 > sma20) { bullSignals++; score += 1.5; }
    if (ema14_15m && curPrice >= ema14_15m) { bullSignals++; score += 1.5; }
    if (sar5m && sar5m.isLong) { bullSignals++; score += 2.0; }
    if (mom10.pct > 0.35) { bullSignals++; score += Math.min(3.0, mom10.pct); }
    if (mom5.pct > 0.20) { bullSignals++; score += Math.min(2.0, mom5.pct * 1.5); }
    if (macd && macd.isBullish) { bullSignals++; score += 1.8; }
    if (volRatio >= 1.40) { bullSignals++; score += Math.min(3.0, volRatio); }
    if (fibGate.fibNear.ratio >= 0.382 && fibGate.fibNear.ratio <= 0.786) score += 1.5;

    const minSignalsRequired = regime === 'FAVOREVOLE' ? 6 : 7;
    if (bullSignals < minSignalsRequired) return { valid: false, score: 0 };
    return { valid: true, score: score + avgCandleRangePct + lastBarRangePct, fibReason: fibGate.reason };
}

// ================= CICLO PRINCIPALE =================

async function runBotLoop() {
    let cycleCount = 0;
    while (true) {
        try {
            if (botRunning) {
                cycleCount++;
                const now = new Date().toLocaleString();
                await exchange.loadMarkets();
                if (cycleCount % 20 === 1) await refreshObservedFeeRoundtrip();

                const allUsdAltSymbols = Object.keys(exchange.markets).filter(sym => {
                    const m = exchange.markets[sym];
                    if (!m || !m.active || m.spot === false) return false;
                    const [base, quote] = sym.split('/');
                    return quote && base && QUOTE_CODES.includes(quote) && !isExcludedAsset(base);
                });

                scannedSymbolsCount = allUsdAltSymbols.length;
                marketContext = await evaluateMarketRegime();

                let balance = await exchange.fetchBalance();
                let { freeUsd: usdBalance, usedUsd, totalUsd } = extractUsdBalances(balance);
                const totalBalances = Object.assign({}, balance.total || {});

                const assetKeys = Object.keys(totalBalances).filter(rawCurr => !isExcludedAsset(rawCurr) && toNum(totalBalances[rawCurr]) > MIN_COIN_AMOUNT_FLOOR);
                const trackedSet = new Set();

                for (const rawCurr of assetKeys) {
                    const cleanCurr = normalizeAssetCode(rawCurr);
                    if (isExcludedAsset(cleanCurr)) continue;
                    const symbol = exchange.markets[`${cleanCurr}/USD`]
                        ? `${cleanCurr}/USD`
                        : (exchange.markets[`${rawCurr}/USD`] ? `${rawCurr}/USD` : null);
                    if (!symbol) continue;

                    try {
                        const totalAmt = toNum(totalBalances[rawCurr]);
                        const freeAmt = toNum(balance.free?.[rawCurr] ?? balance.free?.[cleanCurr] ?? balance.free?.[`X${cleanCurr}`] ?? balance.free?.[`Z${cleanCurr}`]);
                        const ticker = await exchange.fetchTicker(symbol);
                        const currentPrice = toNum(ticker?.last);
                        if (currentPrice <= 0) continue;

                        if (!isMeaningfulHolding(totalAmt, currentPrice) || !isMeaningfulHolding(freeAmt, currentPrice)) {
                            delete activePositions[symbol];
                            continue;
                        }
                        trackedSet.add(symbol);

                        let entryPrice = activePositions[symbol]?.entryPrice || 0;
                        let entryTime = activePositions[symbol]?.time || Date.now();
                        let targetGrossTpPct = activePositions[symbol]?.targetGrossTpPct || computeRequiredGrossTpPct(0.25);

                        if (!entryPrice || entryPrice <= 0) {
                            try {
                                const trades = await exchange.fetchMyTrades(symbol, undefined, 15);
                                const lastBuy = [...trades].reverse().find(t => t.side === 'buy' && toNum(t.price) > 0);
                                if (lastBuy) {
                                    entryPrice = toNum(lastBuy.price);
                                    entryTime = toNum(lastBuy.timestamp) || entryTime;
                                }
                            } catch (e) {}
                            if (!entryPrice || entryPrice <= 0) entryPrice = currentPrice;
                        }

                        const pnlGrossPct = ((currentPrice - entryPrice) / entryPrice) * 100;
                        const heldSeconds = (Date.now() - entryTime) / 1000;

                        const prevPeak = toNum(activePositions[symbol]?.peakPnlPct);
                        const peakPnlPct = Math.max(prevPeak, pnlGrossPct);
                        const trailingArmed = Boolean(activePositions[symbol]?.trailingArmed) || peakPnlPct >= TRAILING_ARM_GROSS_PCT;

                        activePositions[symbol] = {
                            entryPrice, currentPrice, amount: freeAmt, pnlGrossPct,
                            peakPnlPct, trailingArmed,
                            targetGrossTpPct, stopLossGrossPct: FIXED_SL_GROSS_PCT, time: entryTime
                        };

                        let shouldSell = false;
                        let isStopLoss = false;
                        let reason = '';

                        const minTrailingGrossExit = getEffectiveFeeRoundtripPct() + TRAILING_MIN_BUFFER_ABOVE_FEE_PCT;

                        if (pnlGrossPct <= FIXED_SL_GROSS_PCT) {
                            shouldSell = true;
                            isStopLoss = true;
                            reason = `STOP LOSS (${FIXED_SL_GROSS_PCT.toFixed(2)}%)`;
                        } else if (heldSeconds >= MIN_HOLD_SECONDS_FOR_TP && trailingArmed && pnlGrossPct <= (peakPnlPct - TRAILING_STEP_PCT) && pnlGrossPct >= minTrailingGrossExit) {
                            shouldSell = true;
                            reason = `TRAILING TP (picco +${peakPnlPct.toFixed(2)}%, uscita +${pnlGrossPct.toFixed(2)}%)`;
                        } else if (heldSeconds >= MIN_HOLD_SECONDS_FOR_TP && pnlGrossPct >= targetGrossTpPct + 0.40) {
                            shouldSell = true;
                            reason = `TP FORTE (+${pnlGrossPct.toFixed(2)}%)`;
                        }

                        if (shouldSell) {
                            const sellRes = await sellPosition(symbol, freeAmt, isStopLoss);
                            if (sellRes) {
                                console.log(`[SELL OK] ${symbol} (${reason}) PnL ${pnlGrossPct.toFixed(2)}% ID: ${sellRes?.id || 'n/d'}`);
                                lastLog = `Venduto ${symbol} (${reason}) -> saldo resta in USD`;
                                delete activePositions[symbol];
                                if (isStopLoss) {
                                    consecutiveStops++;
                                    if (consecutiveStops >= CONSECUTIVE_STOPS_TO_PAUSE) {
                                        stopStreakPauseUntil = Date.now() + STOP_STREAK_PAUSE_MS;
                                        console.log(`[PAUSA ANTI-CHURN] ${consecutiveStops} stop consecutivi: pausa buy per ${Math.round(STOP_STREAK_PAUSE_MS / 60000)}m`);
                                    }
                                } else {
                                    consecutiveStops = 0;
                                }
                                setAssetCooldown(cleanCurr, isStopLoss ? POST_STOP_COOLDOWN_MS : POST_SELL_COOLDOWN_MS, reason);
                                await new Promise(r => setTimeout(r, 1500));
                                balance = await exchange.fetchBalance();
                                ({ freeUsd: usdBalance, usedUsd, totalUsd } = extractUsdBalances(balance));
                            } else {
                                console.log(`[SELL RETRY] ${symbol}: uscita non eseguita, riprovo al prossimo ciclo`);
                            }
                        }
                    } catch (errAsset) {
                        console.log(`Errore posizione ${symbol}:`, errAsset.message);
                    }
                }

                for (const symKey of Object.keys(activePositions)) {
                    if (!trackedSet.has(symKey)) delete activePositions[symKey];
                }

                let tickersMap = {};
                try { tickersMap = await exchange.fetchTickers(allUsdAltSymbols); } catch (e) {}
                const moversToScan = selectActiveMoversFromTickers(allUsdAltSymbols, tickersMap);
                activeMoversCount = moversToScan.length;

                const spendableUsd = usdBalance - MIN_USD_RESERVE;
                const inStopPause = Date.now() < stopStreakPauseUntil;
                console.log(`[${now}] USD free: ${usdBalance.toFixed(2)} (used: ${usedUsd.toFixed(2)}, tot: ${totalUsd.toFixed(2)}) | Fee A/R: ${getEffectiveFeeRoundtripPct().toFixed(2)}% | Movers: ${activeMoversCount}/${scannedSymbolsCount} | ${marketContext.label}`);

                if (!marketContext.canBuy || spendableUsd <= 0 || inStopPause) {
                    await new Promise(r => setTimeout(r, LOOP_SLEEP_MS));
                    continue;
                }

                const candidates = [];
                for (const symbol of moversToScan) {
                    if (isSymbolBlockedForBuy(symbol) || isAssetInCooldown(symbol)) continue;
                    try {
                        const baseCurr = normalizeAssetCode(symbol.split('/')[0]);
                        const [ohlcv5m, ohlcv15m, ohlcv1h] = await Promise.all([
                            exchange.fetchOHLCV(symbol, '5m', undefined, Math.max(36, FIB_NEAR_CANDLES_5M)),
                            exchange.fetchOHLCV(symbol, '15m', undefined, 35),
                            exchange.fetchOHLCV(symbol, '1h', undefined, FIB_2D_CANDLES_1H)
                        ]);
                        if (!ohlcv5m || ohlcv5m.length < 26 || !ohlcv15m || ohlcv15m.length < 15) continue;

                        const curPrice = toNum(ohlcv5m[ohlcv5m.length - 1]?.[4]);
                        if (curPrice <= 0) continue;

                        const heldAmt = Object.keys(totalBalances)
                            .filter(k => normalizeAssetCode(k) === baseCurr)
                            .reduce((s, k) => s + toNum(totalBalances[k]), 0);
                        if (isMeaningfulHolding(heldAmt, curPrice)) continue;

                        const setup = analyzeAltcoinIndicators(ohlcv5m, ohlcv15m, ohlcv1h, marketContext.regime);
                        if (setup.valid) candidates.push({ symbol, baseCurr, curPrice, score: setup.score, fibReason: setup.fibReason });
                    } catch (e) {}
                }

                candidates.sort((a, b) => b.score - a.score);
                for (const cand of candidates.slice(0, MAX_CANDIDATES_PER_CYCLE)) {
                    const availableNow = usdBalance - MIN_USD_RESERVE;
                    if (availableNow <= 0) break;
                    const minCost = toNum(exchange.markets[cand.symbol]?.limits?.cost?.min);
                    if (minCost > 0 && availableNow < minCost) continue;

                    const buyBook = await evaluateOrderBook(cand.symbol, 'buy', true);
                    if (!buyBook.ok || (buyBook.bidAskRatio && buyBook.bidAskRatio < MIN_BID_ASK_RATIO)) {
                        if (!buyBook.spreadExceeded) console.log(`[SKIP BOOK] ${cand.symbol}: ${buyBook.reason || 'bid/ask debole'}`);
                        continue;
                    }

                    const targetGrossTpPct = computeRequiredGrossTpPct(buyBook.spreadPct);
                    const limitPrice = Number(exchange.priceToPrecision(cand.symbol, buyBook.bestAsk * (1 + LIMIT_BUY_SLIPPAGE_PCT / 100))) || buyBook.bestAsk;
                    const formattedAmount = Number(exchange.amountToPrecision(cand.symbol, availableNow / limitPrice));
                    const minAmount = toNum(exchange.markets[cand.symbol]?.limits?.amount?.min);
                    if (!formattedAmount || formattedAmount <= 0 || (minAmount > 0 && formattedAmount < minAmount)) continue;

                    try {
                        const orderParams = USE_POST_ONLY_BUY ? { postOnly: true } : undefined;
                        const orderRes = await exchange.createOrder(cand.symbol, 'limit', 'buy', formattedAmount, limitPrice, orderParams);
                        if (!orderRes?.id) { blockSymbolForBuy(cand.symbol, 'nessun orderId'); continue; }

                        await new Promise(r => setTimeout(r, 2500));
                        let finalOrder = orderRes;
                        try { finalOrder = await exchange.fetchOrder(orderRes.id, cand.symbol); } catch (e) {}

                        const filledAmt = toNum(finalOrder?.filled) > 0 ? toNum(finalOrder.filled) : (finalOrder?.status === 'closed' ? formattedAmount : 0);
                        if (filledAmt <= 0 && finalOrder?.status === 'open') {
                            try { await exchange.cancelOrder(orderRes.id, cand.symbol); } catch (e) {}
                            balance = await exchange.fetchBalance();
                            ({ freeUsd: usdBalance, usedUsd, totalUsd } = extractUsdBalances(balance));
                            continue;
                        }

                        const execAmount = filledAmt > 0 ? filledAmt : formattedAmount;
                        const execPrice = toNum(finalOrder?.average) > 0 ? toNum(finalOrder.average) : limitPrice;

                        activePositions[cand.symbol] = {
                            entryPrice: execPrice, currentPrice: execPrice, amount: execAmount,
                            pnlGrossPct: 0, peakPnlPct: 0, trailingArmed: false,
                            targetGrossTpPct, stopLossGrossPct: FIXED_SL_GROSS_PCT, time: Date.now()
                        };
                        lastLog = `Comprato LIMIT ${cand.symbol} @ ${execPrice} (${cand.fibReason || 'FIB OK'}, TP +${targetGrossTpPct.toFixed(2)}%)`;
                        console.log(`[BUY OK] ${cand.symbol} amt=${execAmount} @ ${execPrice} | ${cand.fibReason || 'FIB OK'} | TP +${targetGrossTpPct.toFixed(2)}%`);

                        await new Promise(r => setTimeout(r, 1500));
                        balance = await exchange.fetchBalance();
                        ({ freeUsd: usdBalance, usedUsd, totalUsd } = extractUsdBalances(balance));
                    } catch (buyErr) {
                        blockSymbolForBuy(cand.symbol, buyErr?.message || String(buyErr));
                    }
                }
            }
        } catch (err) {
            console.log("Errore ciclo principale:", err.message);
        }
        await new Promise(r => setTimeout(r, LOOP_SLEEP_MS));
    }
}

app.listen(PORT, () => {
    console.log(`Server Trailing TP USD (Anti-Churn Fee + Bid Paziente + Anti-Dump 1h, SL -1.90%, arm +2.40%) in ascolto sulla porta ${PORT}`);
    setTimeout(() => runBotLoop(), 3000);
});
