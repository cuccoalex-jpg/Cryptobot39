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
let lastLog = "Bot Kraken avviato: ordini LIMIT, lettura saldo EUR/ZEUR robusta, valori lordi, valutazione 15m/1h, cooldown anti-churning.";
let scannedSymbolsCount = 0;
let activeMoversCount = 0;

let marketContext = {
    regime: 'LATERALE',
    canBuy: false,
    baseGrossTpPct: 1.55,
    btcChg1hGrossPct: 0,
    btcChg3hGrossPct: 0,
    btcTrendOk: false,
    label: "MERCATO: IN ANALISI"
};

let activePositions = {};
let stoppedSymbolsCooldown = {};
let blockedBuySymbols = {};
let spreadSkipStreak = {};

const excludedAssets = new Set([
    'BTC', 'XBT', 'XXBT',
    'ETH', 'XETH',
    'EUR', 'ZEUR', 'USDC', 'EURC', 'USDT', 'DAI', 'PYUSD', 'KFEE', 'ZUSD'
]);

// Parametri operativi (TUTTE LE PERCENTUALI SONO LORDE)
const MIN_EUR_RESERVE = 0.02;
const LIMIT_BUY_SLIPPAGE_PCT = 0.03;
const HARD_STOP_LOSS_GROSS_PCT = -1.85;
const DEFAULT_GROSS_TP_PCT = 1.55;
const MIN_LOCK_PROFIT_GROSS_PCT = 0.70;
const MAX_ALLOWED_SPREAD_PCT = 0.75;
const MIN_BOOK_DEPTH_EUR = 120;
const MIN_TRACKED_POSITION_EUR = 0.50;
const MIN_COIN_AMOUNT_FLOOR = 0.0005;

const POST_SELL_COOLDOWN_MS = 45 * 60 * 1000;
const SYMBOL_STOP_COOLDOWN_MS = 60 * 60 * 1000;
const UNBUYABLE_SYMBOL_COOLDOWN_MS = 3 * 60 * 60 * 1000;
const SPREAD_STREAK_TO_BLOCK = 3;
const SPREAD_BLOCK_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_DIP_HOLD_CYCLES_15M_1H = 10;

const TOP_MOVERS_TO_ANALYZE = 14;
const MIN_RECENT_RANGE_PCT = 1.35;
const MIN_QUOTE_VOLUME_EUR = 4000;
const MAX_CANDIDATES_PER_CYCLE = 1;

function toNum(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

function extractEurBalances(balance) {
    const freeMap = balance?.free || {};
    const usedMap = balance?.used || {};
    const totalMap = balance?.total || {};
    const infoMap = balance?.info || {};

    const freeCandidates = [
        freeMap['EUR'],
        freeMap['ZEUR'],
        balance?.['EUR']?.free,
        balance?.['ZEUR']?.free,
    ].map(toNum);

    const totalCandidates = [
        totalMap['EUR'],
        totalMap['ZEUR'],
        infoMap['ZEUR'],
        infoMap['EUR'],
        balance?.['EUR']?.total,
        balance?.['ZEUR']?.total,
    ].map(toNum);

    const usedCandidates = [
        usedMap['EUR'],
        usedMap['ZEUR'],
        balance?.['EUR']?.used,
        balance?.['ZEUR']?.used,
    ].map(toNum);

    const freeEur = Math.max(0, ...freeCandidates);
    const totalEur = Math.max(freeEur, ...totalCandidates);
    const usedEur = Math.max(0, ...usedCandidates, Math.max(0, totalEur - freeEur));

    return { freeEur, usedEur, totalEur };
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

function isInCooldown(symbol) {
    const exp = stoppedSymbolsCooldown[symbol];
    if (!exp) return false;
    if (Date.now() >= exp) {
        delete stoppedSymbolsCooldown[symbol];
        return false;
    }
    return true;
}

function setSymbolCooldown(symbol, durationMs, reason) {
    const nextExp = Date.now() + durationMs;
    if (!stoppedSymbolsCooldown[symbol] || nextExp > stoppedSymbolsCooldown[symbol]) {
        stoppedSymbolsCooldown[symbol] = nextExp;
    }
    console.log(`[COOLDOWN ${Math.round(durationMs / 60000)}m] ${symbol}: ${reason}`);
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

function renderOpenPositionsHtml() {
    const entries = Object.entries(activePositions);
    if (entries.length === 0) {
        return `<p>Nessuna posizione aperta.</p>`;
    }

    const rows = entries.map(([sym, pos]) => {
        const amt = pos.amount || 0;
        const entry = Number(pos.entryPrice || 0).toFixed(6);
        const tpGross = Number(pos.targetGrossTpPct ?? DEFAULT_GROSS_TP_PCT).toFixed(2);
        return `
            <tr>
                <td style="padding:8px;border-bottom:1px solid #333;"><b>${sym}</b></td>
                <td style="padding:8px;border-bottom:1px solid #333;">${amt} (carico EUR ${entry})</td>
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
    const color = marketContext.regime === 'FAVOREVOLE'
        ? '#4ade80'
        : (marketContext.regime === 'LATERALE' ? '#facc15' : '#f87171');

    res.send(`
        <html>
            <head><title>Cryptobot39</title></head>
            <body style="font-family: Arial; padding: 20px; background: #111; color: #fff;">
                <h2>Posizioni & TP Lordo</h2>
                <p style="color:${color};">${marketContext.label} | ${botRunning ? 'ATTIVO' : 'FERMO'}</p>
                ${renderOpenPositionsHtml()}
            </body>
        </html>
    `);
});

app.get('/api/positions', (req, res) => {
    res.json({ success: true, marketContext, positions: activePositions, blockedBuySymbols, stoppedSymbolsCooldown });
});

app.post('/api/toggle', (req, res) => {
    botRunning = !botRunning;
    lastLog = `Bot ${botRunning ? 'riattivato' : 'messo in pausa'} via API.`;
    res.json({ success: true, botRunning, message: lastLog });
});

function normalizeAssetCode(rawCurrency) {
    if (!rawCurrency) return '';
    let clean = rawCurrency.toUpperCase().replace(/^[XZ]/, '');
    if (clean === 'XBT') clean = 'BTC';
    return clean;
}

function isExcludedAsset(rawOrCleanCurrency) {
    const upper = (rawOrCleanCurrency || '').toUpperCase();
    const norm = normalizeAssetCode(upper);
    return excludedAssets.has(upper) || excludedAssets.has(norm);
}

function isMeaningfulHolding(amount, priceEur) {
    if (!amount || amount <= MIN_COIN_AMOUNT_FLOOR) return false;
    if (priceEur && priceEur > 0) return (amount * priceEur) >= MIN_TRACKED_POSITION_EUR;
    return amount >= 0.01;
}

// ================= SUITE INDICATORI TECNICI =================

function calculateSMA(values, period) {
    if (!values || values.length < period) return null;
    const slice = values.slice(-period);
    return slice.reduce((a, b) => a + b, 0) / period;
}

function calculateEMA(values, period) {
    if (!values || values.length < period) return null;
    const k = 2 / (period + 1);
    let ema = values.slice(0, period).reduce((sum, v) => sum + v, 0) / period;
    for (let i = period; i < values.length; i++) {
        ema = values[i] * k + ema * (1 - k);
    }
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
    let gains = 0;
    let losses = 0;
    for (let i = 1; i <= period; i++) {
        const diff = closes[i] - closes[i - 1];
        if (diff >= 0) gains += diff;
        else losses -= diff;
    }
    let avgGain = gains / period;
    let avgLoss = losses / period;
    for (let i = period + 1; i < closes.length; i++) {
        const diff = closes[i] - closes[i - 1];
        const gain = diff > 0 ? diff : 0;
        const loss = diff < 0 ? -diff : 0;
        avgGain = (avgGain * (period - 1) + gain) / period;
        avgLoss = (avgLoss * (period - 1) + loss) / period;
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

function calculateATRpct(ohlcv, period = 20) {
    if (!ohlcv || ohlcv.length < period + 1) return 0;
    let trSum = 0;
    for (let i = ohlcv.length - period; i < ohlcv.length; i++) {
        const high = ohlcv[i][2];
        const low = ohlcv[i][3];
        const prevClose = ohlcv[i - 1][4];
        trSum += Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    }
    const atr = trSum / period;
    const curClose = ohlcv[ohlcv.length - 1][4];
    return curClose > 0 ? (atr / curClose) * 100 : 0;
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

function getFibonacciTrendReference(ohlcv, lookback = 32) {
    if (!ohlcv || ohlcv.length < 8) return { trendState: 'ND', fib0786: 0 };
    const slice = ohlcv.slice(-Math.min(lookback, ohlcv.length));
    const highs = slice.map(c => c[2]).filter(v => typeof v === 'number' && v > 0);
    const lows = slice.map(c => c[3]).filter(v => typeof v === 'number' && v > 0);
    if (!highs.length || !lows.length) return { trendState: 'ND', fib0786: 0 };

    const rangeHigh = Math.max(...highs);
    const rangeLow = Math.min(...lows);
    const span = rangeHigh - rangeLow;
    if (span <= 0) return { trendState: 'FLAT', fib0786: rangeLow };

    const curPrice = slice[slice.length - 1][4];
    const ratio = (curPrice - rangeLow) / span;
    let trendState = 'MID_FIB';
    if (ratio >= 0.786) trendState = 'HIGH_BREAK_FIB';
    else if (ratio >= 0.618) trendState = 'UPPER_FIB_0.618';
    else if (ratio < 0.214) trendState = 'LOW_FIB_BASE';

    return { rangeHigh, rangeLow, fib0786: rangeHigh - span * 0.786, trendState };
}

// ================= BOOK + PRESSIONE ACQUIRENTI =================

async function evaluateOrderBook(symbol, side = 'buy', trackSpread = false) {
    try {
        const book = await exchange.fetchOrderBook(symbol, 15);
        const bids = Array.isArray(book?.bids) ? book.bids : [];
        const asks = Array.isArray(book?.asks) ? book.asks : [];
        if (!bids.length || !asks.length) return { ok: false, reason: "Book vuoto" };

        const bestBid = bids[0][0];
        const bestAsk = asks[0][0];
        if (!bestBid || !bestAsk || bestBid <= 0 || bestAsk <= 0 || bestAsk < bestBid) {
            return { ok: false, reason: "Bid/Ask non validi" };
        }

        const spreadPct = ((bestAsk - bestBid) / ((bestBid + bestAsk) / 2)) * 100;
        const bidDepthEur = bids.slice(0, 10).reduce((sum, l) => sum + ((l[0] > 0 && l[1] > 0) ? l[0] * l[1] : 0), 0);
        const askDepthEur = asks.slice(0, 10).reduce((sum, l) => sum + ((l[0] > 0 && l[1] > 0) ? l[0] * l[1] : 0), 0);
        const totalDepth = side === 'buy' ? askDepthEur : bidDepthEur;
        const bidAskRatio = askDepthEur > 0 ? bidDepthEur / askDepthEur : 1;

        if (spreadPct > MAX_ALLOWED_SPREAD_PCT) {
            if (trackSpread) recordSpreadSkip(symbol, spreadPct);
            return { ok: false, spreadExceeded: true, bestBid, bestAsk, spreadPct, bidDepthEur, askDepthEur, bidAskRatio, reason: `Spread ${spreadPct.toFixed(2)}%` };
        }
        if (totalDepth < MIN_BOOK_DEPTH_EUR) {
            return { ok: false, bestBid, bestAsk, spreadPct, bidDepthEur, askDepthEur, bidAskRatio, reason: `Depth EUR ${totalDepth.toFixed(0)}` };
        }

        if (trackSpread) clearSpreadSkip(symbol);
        return { ok: true, bestBid, bestAsk, spreadPct, bidDepthEur, askDepthEur, bidAskRatio };
    } catch (e) {
        return { ok: false, reason: e.message };
    }
}

// ================= VALUTAZIONE AUTONOMA POSIZIONE (15m E 1h) =================

async function evaluatePositionAutonomously(symbol, currentPrice, entryPrice, pnlGrossPct, regime, dipHoldCycles) {
    const bookEval = await evaluateOrderBook(symbol, 'sell', false);
    const bidAskRatio = typeof bookEval.bidAskRatio === 'number' ? bookEval.bidAskRatio : 1;

    let ohlcv15m = [];
    let ohlcv1h = [];
    try {
        [ohlcv15m, ohlcv1h] = await Promise.all([
            exchange.fetchOHLCV(symbol, '15m', undefined, 45),
            exchange.fetchOHLCV(symbol, '1h', undefined, 35)
        ]);
    } catch (e) {}

    const closes15m = ohlcv15m.map(c => c[4]);
    const lows15m = ohlcv15m.map(c => c[3]);
    const vols15m = ohlcv15m.map(c => c[5] || 0);
    const closes1h = ohlcv1h.map(c => c[4]);
    const lows1h = ohlcv1h.map(c => c[3]);

    const ema14_15m = calculateEMA(closes15m, 14);
    const ema25_15m = calculateEMA(closes15m, 25);
    const sar15m = calculateParabolicSAR(ohlcv15m, 0.02, 0.2);
    const macd15m = calculateMACD(closes15m, 12, 26, 9);
    const rsi15m = calculateRSI(closes15m, 14);

    const ema14_1h = calculateEMA(closes1h, 14);
    const ema25_1h = calculateEMA(closes1h, 25);
    const sar1h = calculateParabolicSAR(ohlcv1h, 0.02, 0.2);
    const mom1h = calculateMomentum(closes1h, 3);

    const atrPct = calculateATRpct(ohlcv15m, 20);
    const fibRef1h = getFibonacciTrendReference(ohlcv1h, 30);

    const support15m = lows15m.length >= 6 ? Math.min(...lows15m.slice(-6, -1)) : currentPrice * 0.98;
    const support1h = lows1h.length >= 4 ? Math.min(...lows1h.slice(-4, -1)) : currentPrice * 0.97;

    const last15m = ohlcv15m[ohlcv15m.length - 1];
    const prev15m = ohlcv15m[ohlcv15m.length - 2];
    const avgVol15m = vols15m.length >= 10 ? vols15m.slice(-10, -1).reduce((a, b) => a + b, 0) / 9 : 1;
    const volRatio15m = avgVol15m > 0 && last15m ? (last15m[5] || 0) / avgVol15m : 1;
    const dump15m = last15m && prev15m && last15m[4] < last15m[1] && volRatio15m >= 1.7 && last15m[4] < prev15m[3];

    let dynamicTpGrossPct = Math.max(DEFAULT_GROSS_TP_PCT, marketContext.baseGrossTpPct);
    if (atrPct > 0) dynamicTpGrossPct = dynamicTpGrossPct * 0.55 + atrPct * 1.60;
    if (sar1h && sar1h.isLong && mom1h.pct > 0.2) dynamicTpGrossPct += 0.40;
    dynamicTpGrossPct = Math.max(1.35, Math.min(regime === 'FAVOREVOLE' ? 4.20 : 2.60, Number(dynamicTpGrossPct.toFixed(2))));

    const broke15mSupport = support15m > 0 && currentPrice < support15m * 0.996;
    const broke1hSupport = support1h > 0 && currentPrice < support1h * 0.995;
    const h1Broken = ema25_1h && currentPrice < ema25_1h * 0.990 && sar1h && !sar1h.isLong && mom1h.pct < -0.4;

    if (pnlGrossPct <= HARD_STOP_LOSS_GROSS_PCT) {
        return { action: 'SELL_NOW', reason: `HARD STOP (${pnlGrossPct.toFixed(2)}%)`, label: 'STOP LOSS', dynamicTpGrossPct, isEmergency: true };
    }
    if (pnlGrossPct < -0.60 && (dump15m || h1Broken || (broke15mSupport && broke1hSupport))) {
        return {
            action: 'SELL_NOW',
            reason: `ROTTURA 15m/1h (vol15m ${volRatio15m.toFixed(1)}x, mom1h ${mom1h.pct.toFixed(2)}%)`,
            label: 'ROTTURA 15m/1h',
            dynamicTpGrossPct,
            isEmergency: true
        };
    }

    if (pnlGrossPct < 0) {
        const strongBuyPressure = bidAskRatio >= 1.25;
        const structure15mOk = (sar15m && sar15m.isLong) || (ema25_15m && currentPrice >= ema25_15m * 0.993) || (macd15m && macd15m.isBullish) || strongBuyPressure;
        const structure1hOk = !(sar1h && !sar1h.isLong && ema14_1h && currentPrice < ema14_1h * 0.992) || strongBuyPressure;
        const bookNotHostile = bidAskRatio >= 0.85;
        const canRiskHold =
            structure15mOk &&
            structure1hOk &&
            bookNotHostile &&
            dipHoldCycles < MAX_DIP_HOLD_CYCLES_15M_1H &&
            regime !== 'SFAVOREVOLE';

        if (canRiskHold) {
            return {
                action: 'HOLD_DIP',
                reason: `TENGO 15m/1h (RSI15m ${rsi15m.toFixed(0)}, bid/ask ${bidAskRatio.toFixed(2)}, ciclo ${dipHoldCycles + 1}/${MAX_DIP_HOLD_CYCLES_15M_1H})`,
                label: `HOLD 15m/1h (${dipHoldCycles + 1}/${MAX_DIP_HOLD_CYCLES_15M_1H})`,
                dynamicTpGrossPct,
                isEmergency: false
            };
        }

        return {
            action: 'SELL_NOW',
            reason: `STRUTTURA 15m/1h DEBOLE (RSI15m ${rsi15m.toFixed(0)}, bid/ask ${bidAskRatio.toFixed(2)})`,
            label: 'ESCI CALO',
            dynamicTpGrossPct,
            isEmergency: true
        };
    }

    return {
        action: 'MANAGE_PROFIT',
        reason: `FIB1h:${fibRef1h.trendState} | RSI15m ${rsi15m.toFixed(0)} | SAR1h ${sar1h?.isLong ? 'UP' : 'DN'}`,
        label: `PROFITTO (15m/1h OK)`,
        dynamicTpGrossPct,
        isEmergency: false
    };
}

// ================= SCREENING & REGIME =================

function selectActiveMoversFromTickers(allEurAltSymbols, tickersMap) {
    const movers = [];
    for (const symbol of allEurAltSymbols) {
        if (isInCooldown(symbol)) continue;
        if (isSymbolBlockedForBuy(symbol)) continue;
        const t = tickersMap ? tickersMap[symbol] : null;
        if (!t) continue;

        const last = typeof t.last === 'number' && t.last > 0 ? t.last : null;
        const high = typeof t.high === 'number' && t.high > 0 ? t.high : last;
        const low = typeof t.low === 'number' && t.low > 0 ? t.low : last;
        const pct = typeof t.percentage === 'number' ? Math.abs(t.percentage) : 0;
        let quoteVol = typeof t.quoteVolume === 'number' && t.quoteVolume > 0 ? t.quoteVolume : 0;
        if (quoteVol <= 0 && typeof t.baseVolume === 'number' && t.baseVolume > 0 && last) quoteVol = t.baseVolume * last;

        const rangePct = (high && low && low > 0) ? ((high - low) / low) * 100 : pct;
        if (quoteVol < MIN_QUOTE_VOLUME_EUR) continue;
        if (rangePct < MIN_RECENT_RANGE_PCT && pct < MIN_RECENT_RANGE_PCT) continue;

        movers.push({ symbol, score: rangePct * 1.4 + pct * 1.2 + Math.min(6, quoteVol / 5000) });
    }
    movers.sort((a, b) => b.score - a.score);
    return movers.slice(0, TOP_MOVERS_TO_ANALYZE).map(m => m.symbol);
}

async function evaluateMarketRegime() {
    const btcSymbol = exchange.markets['BTC/EUR'] ? 'BTC/EUR' : (exchange.markets['XBT/EUR'] ? 'XBT/EUR' : null);
    if (!btcSymbol) {
        return { regime: 'LATERALE', canBuy: true, baseGrossTpPct: DEFAULT_GROSS_TP_PCT, btcChg1hGrossPct: 0, btcChg3hGrossPct: 0, btcTrendOk: true, label: "BTC ND -> LATERALE" };
    }
    try {
        const [ohlcv15m, ohlcv1h] = await Promise.all([
            exchange.fetchOHLCV(btcSymbol, '15m', undefined, 32),
            exchange.fetchOHLCV(btcSymbol, '1h', undefined, 24)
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
        const btcTrendOk = !(chg1hGrossPct < -0.35 || (ema7_15m && ema14_15m && ema7_15m < ema14_15m && chg1hGrossPct < -0.15));

        if (chg1hGrossPct <= -0.85 || chg3hGrossPct <= -1.60) {
            return { regime: 'SFAVOREVOLE', canBuy: false, baseGrossTpPct: 1.55, btcChg1hGrossPct: chg1hGrossPct, btcChg3hGrossPct: chg3hGrossPct, btcTrendOk: false, label: `BTC SFAVOREVOLE (1h ${chg1hGrossPct.toFixed(2)}%) -> NO BUY` };
        }
        if (chg1hGrossPct >= 0.30 && chg3hGrossPct >= 0.35) {
            return { regime: 'FAVOREVOLE', canBuy: true, baseGrossTpPct: 2.40, btcChg1hGrossPct: chg1hGrossPct, btcChg3hGrossPct: chg3hGrossPct, btcTrendOk: true, label: `BTC FAVOREVOLE (1h +${chg1hGrossPct.toFixed(2)}%) -> BUY LIMIT` };
        }
        return { regime: 'LATERALE', canBuy: true, baseGrossTpPct: 1.55, btcChg1hGrossPct: chg1hGrossPct, btcChg3hGrossPct: chg3hGrossPct, btcTrendOk, label: `BTC LATERALE (1h ${chg1hGrossPct.toFixed(2)}%) -> BUY LIMIT` };
    } catch (e) {
        return { regime: 'LATERALE', canBuy: true, baseGrossTpPct: DEFAULT_GROSS_TP_PCT, btcChg1hGrossPct: 0, btcChg3hGrossPct: 0, btcTrendOk: true, label: "BTC LATERALE (fallback)" };
    }
}

function analyzeAltcoinIndicatorsAndTp(ohlcv5m, ohlcv15m, regime, baseGrossTpPct) {
    if (!ohlcv5m || ohlcv5m.length < 26 || !ohlcv15m || ohlcv15m.length < 15) {
        return { valid: false, score: 0, targetGrossTpPct: baseGrossTpPct, reason: "Dati insufficienti" };
    }
    const closes5m = ohlcv5m.map(c => c[4]);
    const vols5m = ohlcv5m.map(c => c[5] || 0);
    const closes15m = ohlcv15m.map(c => c[4]);
    const curPrice = closes5m[closes5m.length - 1];
    if (!curPrice || curPrice <= 0) return { valid: false, score: 0, targetGrossTpPct: baseGrossTpPct, reason: "Prezzo non valido" };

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
    const atrPct = calculateATRpct(ohlcv5m, 20);
    const fibRef = getFibonacciTrendReference(ohlcv15m, 32);

    const avgVol = vols5m.slice(-10, -1).reduce((a, b) => a + b, 0) / 9;
    const volRatio = avgVol > 0 ? (vols5m[vols5m.length - 1] || 0) / avgVol : 1;

    if (rsi14 < 45 || rsi14 > 68) return { valid: false, score: 0, targetGrossTpPct: baseGrossTpPct, reason: "RSI fuori fascia" };
    if (mom5.pct <= 0.12 || mom10.pct <= 0.20) return { valid: false, score: 0, targetGrossTpPct: baseGrossTpPct, reason: "Momentum debole" };
    if (!ema7 || !ema14 || !ema25 || !(ema7 > ema14 && ema14 > ema25)) return { valid: false, score: 0, targetGrossTpPct: baseGrossTpPct, reason: "EMA non allineate" };

    let bullSignals = 2;
    let score = 3.0;
    if (sma10 && sma20 && sma10 > sma20) { bullSignals++; score += 1.5; }
    if (ema14_15m && curPrice >= ema14_15m) { bullSignals++; score += 1.5; }
    if (sar5m && sar5m.isLong) { bullSignals++; score += 2.0; }
    if (mom10.pct > 0.35) { bullSignals++; score += Math.min(3.0, mom10.pct); }
    if (mom5.pct > 0.20) { bullSignals++; score += Math.min(2.0, mom5.pct * 1.5); }
    if (macd && macd.isBullish) { bullSignals++; score += 1.8; }
    if (volRatio >= 1.40) { bullSignals++; score += Math.min(3.0, volRatio); }

    const minSignalsRequired = regime === 'FAVOREVOLE' ? 6 : 7;
    if (bullSignals < minSignalsRequired) return { valid: false, score: 0, targetGrossTpPct: baseGrossTpPct, reason: "Segnali insufficienti" };

    let decidedGrossTp = Math.max(DEFAULT_GROSS_TP_PCT, baseGrossTpPct);
    if (atrPct > 0) decidedGrossTp = decidedGrossTp * 0.60 + atrPct * 1.80;
    if (fibRef.trendState === 'HIGH_BREAK_FIB' && regime === 'FAVOREVOLE') decidedGrossTp += 0.50;
    decidedGrossTp = Math.max(1.40, Math.min(regime === 'FAVOREVOLE' ? 4.00 : 2.40, Number(decidedGrossTp.toFixed(2))));

    return { valid: true, score, targetGrossTpPct: decidedGrossTp, reason: `Segnali ${bullSignals} | RSI ${rsi14.toFixed(0)} | Vol ${volRatio.toFixed(1)}x | TP +${decidedGrossTp.toFixed(2)}%` };
}

// ================= CICLO PRINCIPALE =================

async function runBotLoop() {
    while (true) {
        try {
            if (botRunning) {
                const now = new Date().toLocaleString();
                await exchange.loadMarkets();

                const allEurAltSymbols = Object.keys(exchange.markets).filter(sym => {
                    const m = exchange.markets[sym];
                    if (!m || !m.active || m.spot === false) return false;
                    const [base, quote] = sym.split('/');
                    return quote && base && (quote === 'EUR' || quote === 'ZEUR') && !isExcludedAsset(base);
                });

                scannedSymbolsCount = allEurAltSymbols.length;
                marketContext = await evaluateMarketRegime();

                let balance = await exchange.fetchBalance();
                let { freeEur: eurBalance, usedEur, totalEur } = extractEurBalances(balance);
                const totalBalances = Object.assign({}, balance.total || {});

                const assetKeys = Object.keys(totalBalances).filter(rawCurr => {
                    if (isExcludedAsset(rawCurr)) return false;
                    const amt = totalBalances[rawCurr] || 0;
                    return amt > MIN_COIN_AMOUNT_FLOOR && !isExcludedAsset(normalizeAssetCode(rawCurr));
                });

                const trackedSet = new Set();

                for (const rawCurr of assetKeys) {
                    const cleanCurr = normalizeAssetCode(rawCurr);
                    if (isExcludedAsset(cleanCurr)) continue;

                    let symbol = `${cleanCurr}/EUR`;
                    if (!exchange.markets[symbol]) {
                        symbol = `${rawCurr}/EUR`;
                        if (!exchange.markets[symbol]) continue;
                    }

                    try {
                        const totalAmt = totalBalances[rawCurr] || 0;
                        const freeAmt = balance.free?.[rawCurr] || balance.free?.[cleanCurr] || balance.free?.[`X${cleanCurr}`] || balance.free?.[`Z${cleanCurr}`] || 0;
                        const ticker = await exchange.fetchTicker(symbol);
                        const currentPrice = ticker.last;

                        if (!isMeaningfulHolding(totalAmt, currentPrice) || !isMeaningfulHolding(freeAmt, currentPrice)) {
                            if (activePositions[symbol]) delete activePositions[symbol];
                            continue;
                        }

                        trackedSet.add(symbol);

                        let entryPrice = currentPrice;
                        let entryTime = Date.now();
                        let peakGrossPct = 0;
                        let dipHoldCycles = 0;

                        if (activePositions[symbol]) {
                            entryPrice = activePositions[symbol].entryPrice || entryPrice;
                            entryTime = activePositions[symbol].time || entryTime;
                            peakGrossPct = activePositions[symbol].peakGrossPct || 0;
                            dipHoldCycles = activePositions[symbol].dipHoldCycles || 0;
                        } else {
                            try {
                                const trades = await exchange.fetchMyTrades(symbol, undefined, 10);
                                const lastBuy = trades.reverse().find(t => t.side === 'buy');
                                if (lastBuy && lastBuy.price) {
                                    entryPrice = lastBuy.price;
                                    entryTime = lastBuy.timestamp || Date.now();
                                }
                            } catch (e) {}
                        }

                        const pnlGrossPct = ((currentPrice - entryPrice) / entryPrice) * 100;
                        if (pnlGrossPct > peakGrossPct) peakGrossPct = pnlGrossPct;

                        const decision = await evaluatePositionAutonomously(symbol, currentPrice, entryPrice, pnlGrossPct, marketContext.regime, dipHoldCycles);
                        const targetGrossTpPct = decision.dynamicTpGrossPct;

                        const trailArmGrossPct = Math.max(0.95, Number((targetGrossTpPct * 0.68).toFixed(2)));
                        const trailFloorGrossPct = Math.max(0.60, Number((targetGrossTpPct * 0.42).toFixed(2)));
                        const trailPullbackGrossPct = marketContext.regime === 'FAVOREVOLE' ? 0.45 : 0.30;

                        let shouldClose = false;
                        let closeReason = decision.reason;
                        let statusLabel = decision.label;
                        let isEmergency = decision.isEmergency;

                        if (pnlGrossPct >= targetGrossTpPct) {
                            shouldClose = true;
                            closeReason = `TP LORDO (+${targetGrossTpPct.toFixed(2)}%)`;
                            statusLabel = "TP LORDO OK";
                        } else if (peakGrossPct >= trailArmGrossPct && pnlGrossPct <= Math.max(trailFloorGrossPct, peakGrossPct - trailPullbackGrossPct)) {
                            shouldClose = true;
                            closeReason = `TRAILING LORDO (picco +${peakGrossPct.toFixed(2)}%)`;
                            statusLabel = "TRAILING LORDO";
                        } else if (pnlGrossPct >= MIN_LOCK_PROFIT_GROSS_PCT && (!marketContext.btcTrendOk || marketContext.regime === 'SFAVOREVOLE')) {
                            shouldClose = true;
                            closeReason = `INCASSO UTILE (+${pnlGrossPct.toFixed(2)}%)`;
                            statusLabel = "INCASSO UTILE";
                            isEmergency = true;
                        } else if (decision.action === 'SELL_NOW') {
                            shouldClose = true;
                        } else if (decision.action === 'HOLD_DIP') {
                            dipHoldCycles += 1;
                        } else {
                            dipHoldCycles = 0;
                        }

                        activePositions[symbol] = {
                            entryPrice,
                            currentPrice,
                            amount: freeAmt,
                            pnlGrossPct,
                            peakGrossPct,
                            targetGrossTpPct,
                            dipHoldCycles,
                            exitDecision: statusLabel,
                            time: entryTime
                        };

                        if (shouldClose) {
                            const sellAmt = Number(exchange.amountToPrecision(symbol, freeAmt));
                            const sellRes = await exchange.createOrder(symbol, 'market', 'sell', sellAmt > 0 ? sellAmt : freeAmt);
                            console.log(`[SELL OK] ${symbol} (${closeReason}) ID: ${sellRes?.id || 'n/d'}`);
                            lastLog = `Venduto ${symbol} (${closeReason})`;
                            delete activePositions[symbol];
                            totalBalances[cleanCurr] = 0;
                            setSymbolCooldown(symbol, isEmergency ? SYMBOL_STOP_COOLDOWN_MS : POST_SELL_COOLDOWN_MS, closeReason);
                            await new Promise(resolve => setTimeout(resolve, 2000));
                            balance = await exchange.fetchBalance();
                            ({ freeEur: eurBalance, usedEur, totalEur } = extractEurBalances(balance));
                        }
                    } catch (errAsset) {
                        console.log(`Errore posizione ${symbol}:`, errAsset.message);
                    }
                }

                for (const symKey of Object.keys(activePositions)) {
                    if (!trackedSet.has(symKey)) delete activePositions[symKey];
                }

                let tickersMap = {};
                try { tickersMap = await exchange.fetchTickers(allEurAltSymbols); } catch (e) {}

                const moversToScan = selectActiveMoversFromTickers(allEurAltSymbols, tickersMap);
                activeMoversCount = moversToScan.length;

                const spendableEur = eurBalance - MIN_EUR_RESERVE;
                console.log(`[${now}] EUR free: ${eurBalance.toFixed(2)} (used: ${usedEur.toFixed(2)}, tot: ${totalEur.toFixed(2)}) | Movers: ${activeMoversCount}/${scannedSymbolsCount} | ${marketContext.label}`);

                if (!marketContext.canBuy || spendableEur <= 0) {
                    await new Promise(resolve => setTimeout(resolve, 15000));
                    continue;
                }

                const candidates = [];
                for (const symbol of moversToScan) {
                    if (isSymbolBlockedForBuy(symbol) || isInCooldown(symbol)) continue;
                    try {
                        const baseCurr = normalizeAssetCode(symbol.split('/')[0]);
                        if (isExcludedAsset(baseCurr)) continue;

                        const [ohlcv5m, ohlcv15m] = await Promise.all([
                            exchange.fetchOHLCV(symbol, '5m', undefined, 35),
                            exchange.fetchOHLCV(symbol, '15m', undefined, 35)
                        ]);
                        if (!ohlcv5m || ohlcv5m.length < 26 || !ohlcv15m || ohlcv15m.length < 15) continue;

                        const curPrice = ohlcv5m[ohlcv5m.length - 1][4];
                        const heldAmt = Object.keys(totalBalances)
                            .filter(k => normalizeAssetCode(k) === baseCurr)
                            .reduce((sum, k) => sum + (totalBalances[k] || 0), 0);
                        if (isMeaningfulHolding(heldAmt, curPrice)) continue;

                        const setup = analyzeAltcoinIndicatorsAndTp(ohlcv5m, ohlcv15m, marketContext.regime, marketContext.baseGrossTpPct);
                        if (setup.valid) candidates.push({ symbol, baseCurr, curPrice, setup });
                    } catch (e) {}
                }

                candidates.sort((a, b) => b.setup.score - a.setup.score);
                const selectedCandidates = candidates.slice(0, MAX_CANDIDATES_PER_CYCLE);

                for (const cand of selectedCandidates) {
                    if (isSymbolBlockedForBuy(cand.symbol) || isInCooldown(cand.symbol)) continue;
                    const availableNow = eurBalance - MIN_EUR_RESERVE;
                    if (availableNow <= 0) break;

                    const minCost = exchange.markets[cand.symbol]?.limits?.cost?.min || 0;
                    if (minCost > 0 && availableNow < minCost) continue;

                    const buyBook = await evaluateOrderBook(cand.symbol, 'buy', true);
                    if (!buyBook.ok || (buyBook.bidAskRatio && buyBook.bidAskRatio < 0.70)) {
                        if (!buyBook.spreadExceeded) {
                            console.log(`[SKIP BOOK] ${cand.symbol}: ${buyBook.reason || 'bid/ask debole'}`);
                        }
                        continue;
                    }

                    const baseAsk = buyBook.bestAsk > 0 ? buyBook.bestAsk : cand.curPrice;
                    const limitPrice = Number(exchange.priceToPrecision(cand.symbol, baseAsk * (1 + LIMIT_BUY_SLIPPAGE_PCT / 100))) || baseAsk;
                    const formattedAmount = Number(exchange.amountToPrecision(cand.symbol, availableNow / limitPrice));
                    const minAmount = exchange.markets[cand.symbol]?.limits?.amount?.min || 0;
                    if (!formattedAmount || formattedAmount <= 0 || (minAmount > 0 && formattedAmount < minAmount)) continue;

                    try {
                        const orderRes = await exchange.createOrder(cand.symbol, 'limit', 'buy', formattedAmount, limitPrice);
                        const orderId = orderRes?.id || null;
                        if (!orderId) {
                            blockSymbolForBuy(cand.symbol, 'nessun orderId');
                            continue;
                        }

                        await new Promise(resolve => setTimeout(resolve, 2500));
                        let finalOrder = orderRes;
                        try { finalOrder = await exchange.fetchOrder(orderId, cand.symbol); } catch (e) {}

                        const filledAmt = typeof finalOrder?.filled === 'number' && finalOrder.filled > 0
                            ? finalOrder.filled
                            : (finalOrder?.status === 'closed' ? formattedAmount : 0);

                        if (filledAmt <= 0 && finalOrder?.status === 'open') {
                            try { await exchange.cancelOrder(orderId, cand.symbol); } catch (e) {}
                            balance = await exchange.fetchBalance();
                            ({ freeEur: eurBalance, usedEur, totalEur } = extractEurBalances(balance));
                            continue;
                        }

                        const execAmount = filledAmt > 0 ? filledAmt : formattedAmount;
                        const execPrice = (typeof finalOrder?.average === 'number' && finalOrder.average > 0) ? finalOrder.average : limitPrice;

                        activePositions[cand.symbol] = {
                            entryPrice: execPrice,
                            currentPrice: execPrice,
                            amount: execAmount,
                            pnlGrossPct: 0,
                            peakGrossPct: 0,
                            targetGrossTpPct: cand.setup.targetGrossTpPct,
                            dipHoldCycles: 0,
                            exitDecision: `${marketContext.regime} (TP +${cand.setup.targetGrossTpPct.toFixed(2)}%)`,
                            time: Date.now()
                        };
                        totalBalances[cand.baseCurr] = (totalBalances[cand.baseCurr] || 0) + execAmount;
                        lastLog = `Comprato LIMIT ${cand.symbol} @ ${execPrice}`;
                        await new Promise(resolve => setTimeout(resolve, 2000));
                        balance = await exchange.fetchBalance();
                        ({ freeEur: eurBalance, usedEur, totalEur } = extractEurBalances(balance));
                    } catch (buyErr) {
                        const errMsg = buyErr?.message || String(buyErr);
                        console.log(`[ERRORE LIMIT BUY ${cand.symbol}]:`, errMsg);
                        blockSymbolForBuy(cand.symbol, errMsg);
                    }
                }
            }
        } catch (err) {
            console.log("Errore ciclo principale:", err.message);
        }
        await new Promise(resolve => setTimeout(resolve, 15000));
    }
}

app.listen(PORT, () => {
    console.log(`Server Valutazione 15m/1h in ascolto sulla porta ${PORT}`);
    setTimeout(() => runBotLoop(), 3000);
});
