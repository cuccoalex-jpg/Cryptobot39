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
let lastLog = "Bot Più Movimenti + Protezione +1% & Spunto Falso avviato (10€).";
let activeWatchlist = [];
let btcGuardStatus = "Verifica BTC...";

let activePositions = {};
let stoppedSymbolsCooldown = {};
let lastBuyTimestamp = 0;

// Escludiamo esplicitamente BTC (XBT) ed ETH (XETH) oltre a EUR e stablecoin (mai acquistati né gestiti)
const excludedAssets = new Set([
    'BTC', 'XBT', 'XXBT',
    'ETH', 'XETH',
    'EUR', 'ZEUR', 'USDC', 'EURC', 'USDT', 'DAI', 'PYUSD', 'KFEE', 'ZUSD'
]);

// Tua watchlist (senza BTC ed ETH; Cronos -> CRO; coppie non attive su Kraken vengono scartate in automatico)
const customWatchlistSymbols = [
    'PEPE/EUR', 'SUI/EUR', 'SKI/EUR', 'SOL/EUR', 'HYPE/EUR',
    'AAVE/EUR', 'ALLO/EUR', 'WLD/EUR', 'NEAR/EUR', 'SEI/EUR',
    'LINK/EUR', 'GM/EUR', 'CRO/EUR', 'MNT/EUR', 'GRT/EUR',
    'UNI/EUR', 'ENA/EUR'
];

// Parametri Operativi (apertura senza limite di tempo fino a TP, protezione +1%, spunto falso o Stop Loss)
const ORDER_SIZE_EUR = 10;
const FIXED_TP_GROSS_PCT = 1.25;

// Protezione esplicita appena tocca >= +1.0% (evita di ridare indietro il +1% e chiudere in pari/rosso)
const PLUS_ONE_ARM_PCT = 1.00;
const PLUS_ONE_FLOOR_PCT = 0.35;
const PLUS_ONE_PULLBACK_NORMAL_PCT = 0.50;
const PLUS_ONE_PULLBACK_BTC_STOP_PCT = 0.30;

// Trailing stop reattivo sopra commissioni A/R (~0.80%)
const TRAILING_ARM_GROSS_PCT = 0.95;
const TRAILING_FLOOR_GROSS_PCT = 0.85;
const TRAILING_PULLBACK_PCT = 0.12;

// Chiusura rapida appena prende profitto lordo sopra commissioni e accenna a girare
const EARLY_REVERSAL_MIN_GROSS_PCT = 0.85;
const EARLY_REVERSAL_PEAK_MIN_PCT = 0.90;
const EARLY_REVERSAL_PULLBACK_PCT = 0.10;

// Rilevamento spunto falso (chiusura immediata senza attendere il TP)
const FALSE_BREAKOUT_PEAK_MIN_PCT = 0.85;
const FALSE_BREAKOUT_MAX_RETRACE_RATIO = 0.60; // es. picco +1.03%, se rientra di >= 0.618% (sotto +0.41%) è spunto falso

// Stop loss / fast cut di invalidazione
const STOP_LOSS_FAST_CUT_PCT = -1.35;

// Order Book: controllo spread, profondità e muro in vendita (ask) vicino
const MAX_ALLOWED_SPREAD_PCT = 0.75;
const MIN_BOOK_DEPTH_EUR = 100;
const ASK_WALL_MIN_EUR = 1500;
const ASK_WALL_MAX_DIST_PCT = 0.85;

// Filtro residui / briciole
const MIN_TRACKED_POSITION_EUR = 1.50;
const MIN_COIN_AMOUNT_FLOOR = 0.002;

// Selezione & ritmo ingressi (più movimenti quando BTC sale)
const MIN_ENTRY_SCORE = 4.2;
const BUY_COOLDOWN_MS = 90 * 1000;
const SYMBOL_STOP_COOLDOWN_MS = 15 * 60 * 1000;

app.get('/health', (req, res) => {
    res.status(200).json({ ok: true, botRunning, btcGuardStatus, positions: Object.keys(activePositions).length });
});

app.get('/', (req, res) => {
    res.send(`
        <html>
            <head><title>Cryptobot39 - Più Movimenti & Protezione +1% / Spunto Falso</title></head>
            <body style="font-family: Arial; padding: 20px; background: #111; color: #fff;">
                <h1>Cryptobot39 (Più Movimenti + Protezione +1% & Spunto Falso) - Stato: ${botRunning ? 'ATTIVO' : 'FERMO'}</h1>
                <p><b>Ultima attività:</b> ${lastLog}</p>
                <p><b>Radar BTC (solo filtro/spinta):</b> ${btcGuardStatus}</p>
                <p><b>Esecuzione:</b> Immediata (Market, no time-stop) | <b>TP Lordo:</b> +${FIXED_TP_GROSS_PCT}% | <b>Prot. +1%:</b> floor +${PLUS_ONE_FLOOR_PCT}% | <b>Stop:</b> ${STOP_LOSS_FAST_CUT_PCT}%</p>
                <p><b>Filtri Ingresso:</b> Score >= ${MIN_ENTRY_SCORE} | Cooldown ${BUY_COOLDOWN_MS / 1000}s | Spread max ${MAX_ALLOWED_SPREAD_PCT}%</p>
                <p><b>Posizioni Attive (>= €${MIN_TRACKED_POSITION_EUR}):</b> ${Object.keys(activePositions).length > 0 ? Object.keys(activePositions).join(', ') : 'Nessuna'}</p>
                <p><b>Watchlist Attiva:</b> ${activeWatchlist.length > 0 ? activeWatchlist.join(', ') : 'Sincronizzazione in corso...'}</p>
            </body>
        </html>
    `);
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
    if (priceEur && priceEur > 0) {
        return (amount * priceEur) >= MIN_TRACKED_POSITION_EUR;
    }
    return amount >= 0.01;
}

// ================= INDICATORI TECNICI =================

function calculateEMA(values, period) {
    if (!values || values.length < period) return null;
    const k = 2 / (period + 1);
    let ema = values.slice(0, period).reduce((sum, v) => sum + v, 0) / period;
    for (let i = period; i < values.length; i++) {
        ema = values[i] * k + ema * (1 - k);
    }
    return ema;
}

function calculateSMA(values, period) {
    if (!values || values.length < period) return null;
    const slice = values.slice(-period);
    return slice.reduce((sum, v) => sum + v, 0) / period;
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
    const rs = avgGain / avgLoss;
    return 100 - (100 / (1 + rs));
}

function calculateBollingerBands(closes, period = 20, stdMult = 2) {
    if (!closes || closes.length < period) return null;
    const slice = closes.slice(-period);
    const mean = slice.reduce((a, b) => a + b, 0) / period;
    const variance = slice.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / period;
    const stdDev = Math.sqrt(variance);
    return {
        middle: mean,
        upper: mean + stdMult * stdDev,
        lower: mean - stdMult * stdDev
    };
}

function calculateParabolicSAR(ohlcv, step = 0.02, maxStep = 0.2) {
    if (!ohlcv || ohlcv.length < 6) return null;

    let isLong = ohlcv[1][4] >= ohlcv[0][4];
    let af = step;
    let ep = isLong ? Math.max(ohlcv[0][2], ohlcv[1][2]) : Math.min(ohlcv[0][3], ohlcv[1][3]);
    let sar = isLong ? ohlcv[0][3] : ohlcv[0][2];
    let flippedNow = false;

    for (let i = 2; i < ohlcv.length; i++) {
        const prevLow = ohlcv[i - 1][3];
        const prevHigh = ohlcv[i - 1][2];
        const curHigh = ohlcv[i][2];
        const curLow = ohlcv[i][3];

        let nextSar = sar + af * (ep - sar);
        flippedNow = false;

        if (isLong) {
            if (i >= 2 && ohlcv[i - 2][3] < nextSar) nextSar = ohlcv[i - 2][3];
            if (prevLow < nextSar) nextSar = prevLow;

            if (curLow < nextSar) {
                isLong = false;
                flippedNow = true;
                sar = ep;
                ep = curLow;
                af = step;
            } else {
                sar = nextSar;
                if (curHigh > ep) {
                    ep = curHigh;
                    af = Math.min(maxStep, af + step);
                }
            }
        } else {
            if (i >= 2 && ohlcv[i - 2][2] > nextSar) nextSar = ohlcv[i - 2][2];
            if (prevHigh > nextSar) nextSar = prevHigh;

            if (curHigh > nextSar) {
                isLong = true;
                flippedNow = true;
                sar = ep;
                ep = curHigh;
                af = step;
            } else {
                sar = nextSar;
                if (curLow < ep) {
                    ep = curLow;
                    af = Math.min(maxStep, af + step);
                }
            }
        }
    }

    return { sar, isLong, flippedNow };
}

function evaluateMovingAverageCross(closes) {
    if (!closes || closes.length < 23) {
        return { crossBullish: false, aboveAfterCross: false, label: "NO_CROSS" };
    }
    const prevCloses = closes.slice(0, -1);
    const ema9Prev = calculateEMA(prevCloses, 9);
    const ema21Prev = calculateEMA(prevCloses, 21);
    const ema9Cur = calculateEMA(closes, 9);
    const ema21Cur = calculateEMA(closes, 21);

    if (!ema9Prev || !ema21Prev || !ema9Cur || !ema21Cur) {
        return { crossBullish: false, aboveAfterCross: false, label: "NO_CROSS" };
    }

    const crossBullish = ema9Prev <= ema21Prev && ema9Cur > ema21Cur;
    const aboveAfterCross = ema9Cur > ema21Cur && closes[closes.length - 1] >= ema9Cur * 0.998;

    if (crossBullish) {
        return { crossBullish: true, aboveAfterCross: true, label: "INCROCIO_EMA9>21" };
    }
    if (aboveAfterCross) {
        return { crossBullish: false, aboveAfterCross: true, label: "SOPRA_INCROCIO_EMA" };
    }
    return { crossBullish: false, aboveAfterCross: false, label: "MA_NON_INCROCIATE" };
}

function evaluateFibonacciZone(ohlcv, currentPrice) {
    if (!ohlcv || ohlcv.length < 12) {
        return { ok: true, score: 0, zone: "FIB_ND", recentHigh: null };
    }
    const slice = ohlcv.slice(-24);
    const swingLow = Math.min(...slice.map(c => c[3]));
    const swingHigh = Math.max(...slice.map(c => c[2]));
    const diff = swingHigh - swingLow;
    if (!swingLow || !swingHigh || diff <= 0) {
        return { ok: true, score: 0, zone: "FIB_PIATTO", recentHigh: swingHigh || null };
    }

    const fib0786 = swingHigh - diff * 0.786;

    if (currentPrice < fib0786 * 0.995) {
        return { ok: false, score: -1.0, zone: "FIB_ROTTO_0.786", recentHigh: swingHigh };
    }
    if (currentPrice >= swingHigh - diff * 0.382) {
        return { ok: true, score: 1.0, zone: currentPrice >= swingHigh - diff * 0.236 ? "FIB_0.236" : "FIB_0.382", recentHigh: swingHigh };
    }
    if (currentPrice >= swingHigh - diff * 0.618) {
        return { ok: true, score: 1.35, zone: currentPrice >= swingHigh - diff * 0.500 ? "FIB_0.50" : "FIB_0.618", recentHigh: swingHigh };
    }
    return { ok: true, score: 0.5, zone: "FIB_0.618-0.786", recentHigh: swingHigh };
}

function interpretVolume(lastCandle, prevCandle, avgVol) {
    if (!lastCandle || !avgVol || avgVol <= 0) {
        return { label: "VOL_ND", scoreDelta: 0, toxic: false, ratio: 1 };
    }
    const open = lastCandle[1];
    const high = lastCandle[2];
    const low = lastCandle[3];
    const close = lastCandle[4];
    const vol = lastCandle[5] || 0;
    const ratio = vol / avgVol;

    const isGreen = close >= open;
    const range = Math.max(high - low, 1e-12);
    const upperWickRatio = (high - Math.max(open, close)) / range;

    if (!isGreen && ratio >= 1.35 && close < (prevCandle ? prevCandle[4] : open)) {
        return { label: `SCARICO_VOL(${ratio.toFixed(1)}x)`, scoreDelta: -1.2, toxic: true, ratio };
    }
    if (ratio >= 2.4 && upperWickRatio >= 0.5) {
        return { label: `WICK_VOL(${ratio.toFixed(1)}x)`, scoreDelta: -0.5, toxic: false, ratio };
    }
    if (isGreen && ratio >= 1.1) {
        return { label: `SPINTA_VOL(${ratio.toFixed(1)}x)`, scoreDelta: 1.1, toxic: false, ratio };
    }
    if (ratio < 0.75 && isGreen) {
        return { label: `BASSO_ORDINATO(${ratio.toFixed(1)}x)`, scoreDelta: 0.35, toxic: false, ratio };
    }
    return { label: `VOL(${ratio.toFixed(1)}x)`, scoreDelta: isGreen ? 0.5 : -0.1, toxic: false, ratio };
}

// ================= RADAR BITCOIN (SOLO SEMAFORO/SPINTA, MAI ACQUISTATO) =================

async function checkBitcoinPulse() {
    const btcSymbol = exchange.markets['BTC/EUR'] ? 'BTC/EUR' : (exchange.markets['XBT/EUR'] ? 'XBT/EUR' : null);
    if (!btcSymbol) {
        return { allowNewEntries: true, btcTurningDown: false, btcRising: false, summary: "BTC_ND" };
    }

    try {
        const [btc5m, btc15m] = await Promise.all([
            exchange.fetchOHLCV(btcSymbol, '5m', undefined, 30),
            exchange.fetchOHLCV(btcSymbol, '15m', undefined, 30)
        ]);

        if (!btc5m || btc5m.length < 22 || !btc15m || btc15m.length < 22) {
            return { allowNewEntries: true, btcTurningDown: false, btcRising: false, summary: "BTC_DATI_BREVE" };
        }

        const closes5m = btc5m.map(c => c[4]);
        const closes15m = btc15m.map(c => c[4]);

        const price = closes5m[closes5m.length - 1];
        const price15mAgo = closes5m[closes5m.length - 4] || price;
        const price30mAgo = closes5m[closes5m.length - 7] || price;

        const chg15mPct = price15mAgo > 0 ? ((price - price15mAgo) / price15mAgo) * 100 : 0;
        const chg30mPct = price30mAgo > 0 ? ((price - price30mAgo) / price30mAgo) * 100 : 0;

        const ema9_5m = calculateEMA(closes5m, 9);
        const ema21_5m = calculateEMA(closes5m, 21);
        const ema9_15m = calculateEMA(closes15m, 9);
        const sar5m = calculateParabolicSAR(btc5m, 0.02, 0.2);

        const last5m = btc5m[btc5m.length - 1];
        const prev5m = btc5m[btc5m.length - 2];
        const twoRed5m = last5m[4] < last5m[1] && prev5m[4] < prev5m[1];

        const sharpDrop = chg15mPct <= -0.45 || chg30mPct <= -0.65;
        const bearishStructure =
            ema9_5m && ema21_5m &&
            price < ema9_5m && ema9_5m < ema21_5m &&
            (chg15mPct <= -0.25 || (twoRed5m && sar5m && !sar5m.isLong));
        const weak15m = ema9_15m && price < ema9_15m && chg30mPct <= -0.40;

        const btcTurningDown = Boolean(sharpDrop || bearishStructure || weak15m);
        const btcRising = Boolean(!btcTurningDown && (chg15mPct >= 0.12 || chg30mPct >= 0.20 || (ema9_5m && ema21_5m && price >= ema9_5m && ema9_5m >= ema21_5m)));

        const summary = btcTurningDown
            ? `STOP INGRESSI: BTC in calo (15m ${chg15mPct.toFixed(2)}%, 30m ${chg30mPct.toFixed(2)}%)`
            : btcRising
                ? `SPINTA LONG: BTC in salita (15m +${chg15mPct.toFixed(2)}%, 30m ${chg30mPct >= 0 ? '+' : ''}${chg30mPct.toFixed(2)}%)`
                : `OK: BTC stabile (15m ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}%)`;

        return {
            allowNewEntries: !btcTurningDown,
            btcTurningDown,
            btcRising,
            chg15mPct,
            chg30mPct,
            summary
        };
    } catch (e) {
        return { allowNewEntries: true, btcTurningDown: false, btcRising: false, summary: `BTC_ERR(${e.message})` };
    }
}

// ================= VALUTAZIONE SETUP TECNICO =================

function evaluateAssetOpportunity(ohlcv5m, ohlcv15m, ohlcv30m, btcPulse) {
    if (!ohlcv5m || ohlcv5m.length < 25 || !ohlcv15m || ohlcv15m.length < 25 || !ohlcv30m || ohlcv30m.length < 20) {
        return { valid: false, score: 0, reason: "Dati insufficienti", breakoutLevel: null };
    }

    const closes5m = ohlcv5m.map(c => c[4]);
    const lows5m = ohlcv5m.map(c => c[3]);
    const vols5m = ohlcv5m.map(c => c[5]);

    const closes15m = ohlcv15m.map(c => c[4]);
    const lows15m = ohlcv15m.map(c => c[3]);

    const lows30m = ohlcv30m.map(c => c[3]);
    const highs30m = ohlcv30m.map(c => c[2]);

    const currentPrice = closes5m[closes5m.length - 1];
    const prevClose5m = closes5m[closes5m.length - 2];

    const fib5m = evaluateFibonacciZone(ohlcv5m, currentPrice);
    const fib15m = evaluateFibonacciZone(ohlcv15m, currentPrice);
    if (!fib5m.ok && !fib15m.ok) {
        return { valid: false, score: -1, reason: "Fibonacci rotto su 5m e 15m", breakoutLevel: null };
    }

    const ema9_5m = calculateEMA(closes5m, 9);
    const ema21_5m = calculateEMA(closes5m, 21);
    const sma50_15m = calculateSMA(closes15m, 50) || calculateSMA(closes15m, 20);
    const maCross5m = evaluateMovingAverageCross(closes5m);
    const maCross15m = evaluateMovingAverageCross(closes15m);

    const bb5m = calculateBollingerBands(closes5m, 20, 2);
    const bb15m = calculateBollingerBands(closes15m, 20, 2);

    const sar5m = calculateParabolicSAR(ohlcv5m, 0.02, 0.2);
    const sar15m = calculateParabolicSAR(ohlcv15m, 0.02, 0.2);

    const rsi5m = calculateRSI(closes5m, 14);
    const rsi15m = calculateRSI(closes15m, 14);

    const avgVol5m = vols5m.slice(-8, -1).reduce((a, b) => a + b, 0) / 7;
    const volCtx = interpretVolume(ohlcv5m[ohlcv5m.length - 1], ohlcv5m[ohlcv5m.length - 2], avgVol5m);
    if (volCtx.toxic) {
        return { valid: false, score: -2, reason: volCtx.label, breakoutLevel: null };
    }

    const sup5m = Math.min(...lows5m.slice(-16, -1));
    const sup15m = Math.min(...lows15m.slice(-16, -1));
    const sup30m = Math.min(...lows30m.slice(-16, -1));
    const res30m = Math.max(...highs30m.slice(-12));
    const roomToResPct = currentPrice > 0 ? ((res30m - currentPrice) / currentPrice) * 100 : 0;

    let score = 0;
    const reasons = [];

    if (btcPulse && btcPulse.btcRising) {
        score += 1.0;
        reasons.push("BTC in salita");
    }

    score += fib5m.score + (fib15m.score * 0.6);
    reasons.push(fib5m.zone);

    if (maCross5m.crossBullish || maCross15m.crossBullish) {
        score += 2.0;
        reasons.push(maCross5m.crossBullish ? maCross5m.label : maCross15m.label);
    } else if (maCross5m.aboveAfterCross || (ema9_5m && ema21_5m && currentPrice >= ema9_5m && ema9_5m >= ema21_5m * 0.997)) {
        score += 1.25;
        reasons.push("EMA9>21");
    }
    if (sma50_15m && currentPrice >= sma50_15m * 0.995) {
        score += 0.75;
        reasons.push("Sopra MA15m");
    }

    if (bb5m && currentPrice <= bb5m.middle && currentPrice >= bb5m.lower * 0.995) {
        score += 1.25;
        reasons.push("BB 5m rimbalzo");
    } else if (bb5m && currentPrice > bb5m.middle && currentPrice < bb5m.upper * 1.003) {
        score += 0.85;
        reasons.push("BB 5m spinta");
    }
    if (bb15m && currentPrice >= bb15m.lower * 0.995 && currentPrice <= bb15m.upper * 1.003) {
        score += 0.5;
        reasons.push("BB 15m OK");
    }

    if (sar5m && sar5m.isLong) {
        score += sar5m.flippedNow ? 1.5 : 1.0;
        reasons.push(sar5m.flippedNow ? "SAR5m GIRATO LONG" : "SAR5m sotto");
    } else if (sar5m && !sar5m.isLong) {
        score -= 0.75;
        reasons.push("SAR5m sopra");
    }
    if (sar15m && sar15m.isLong) {
        score += 0.75;
        reasons.push("SAR15m sotto");
    }

    if (rsi5m >= 25 && rsi5m <= 68) {
        score += 1.25;
        reasons.push(`RSI5m ${rsi5m.toFixed(0)}`);
    } else if (rsi5m > 74 || rsi15m > 76) {
        score -= 1.75;
        reasons.push(`RSI tirato ${rsi5m.toFixed(0)}`);
    }

    score += volCtx.scoreDelta;
    reasons.push(volCtx.label);

    const nearSupport =
        (sup5m > 0 && ((currentPrice - sup5m) / sup5m) * 100 <= 1.2) ||
        (sup15m > 0 && ((currentPrice - sup15m) / sup15m) * 100 <= 1.5) ||
        (sup30m > 0 && ((currentPrice - sup30m) / sup30m) * 100 <= 1.8);

    if (nearSupport) {
        score += 1.0;
        reasons.push("Su supporto");
    }
    if (roomToResPct < 0.8) {
        score -= 0.75;
        reasons.push(`Res vicina +${roomToResPct.toFixed(1)}%`);
    }

    const recentHigh5m = Math.max(...ohlcv5m.slice(-8, -1).map(c => c[2]));
    const breakoutLevel = currentPrice >= recentHigh5m ? recentHigh5m : (ema9_5m || null);

    const valid = currentPrice >= prevClose5m * 0.996 && score >= MIN_ENTRY_SCORE;
    return {
        valid,
        score,
        reason: reasons.join(" + "),
        breakoutLevel
    };
}

// ================= SPUNTO FALSO (CHIUSURA IMMEDIATA SENZA ATTENDERE IL TP) =================

function detectFalseBreakout(ohlcv5m, currentPrice, profitPercentage, peakProfitPct, pos, btcPulse) {
    if (!ohlcv5m || ohlcv5m.length < 8) {
        return { isFalse: false, reason: "" };
    }

    const closes5m = ohlcv5m.map(c => c[4]);
    const vols5m = ohlcv5m.map(c => c[5]);
    const last5m = ohlcv5m[ohlcv5m.length - 1];
    const prev5m = ohlcv5m[ohlcv5m.length - 2];

    const ema9_5m = calculateEMA(closes5m, 9);
    const rsi5m = calculateRSI(closes5m, 14);
    const avgVol5m = vols5m.slice(-8, -1).reduce((a, b) => a + b, 0) / 7;
    const volRatio = avgVol5m > 0 ? (last5m[5] || 0) / avgVol5m : 1;

    // 1. Aveva fatto un picco (es. >= +0.85%, come +1.03%) ma ha riassorbito gran parte del movimento
    if (peakProfitPct >= FALSE_BREAKOUT_PEAK_MIN_PCT) {
        const retraceFromPeak = peakProfitPct - profitPercentage;
        if (retraceFromPeak >= peakProfitPct * FALSE_BREAKOUT_MAX_RETRACE_RATIO) {
            return {
                isFalse: true,
                reason: `riassorbimento picco +${peakProfitPct.toFixed(2)}% -> ${profitPercentage.toFixed(2)}%`
            };
        }
    }

    // 2. Rientro sotto livello di breakout/spunto iniziale con debolezza
    if (pos && pos.breakoutLevel && currentPrice < pos.breakoutLevel * 0.997 && profitPercentage <= 0.15) {
        return {
            isFalse: true,
            reason: `rientro sotto livello spunto (${pos.breakoutLevel.toFixed(4)})`
        };
    }

    // 3. Perdita EMA9 5m dopo uno spunto senza tenuta
    if (peakProfitPct >= 0.55 && ema9_5m && currentPrice < ema9_5m && profitPercentage < 0.20) {
        return {
            isFalse: true,
            reason: `perso EMA9 5m dopo spunto +${peakProfitPct.toFixed(2)}%`
        };
    }

    // 4. Spunto fiacco per volumi calanti e momentum debole
    if (peakProfitPct >= 0.60 && volRatio < 0.75 && rsi5m < 48 && profitPercentage < 0.25) {
        return {
            isFalse: true,
            reason: `volume fiacco (${volRatio.toFixed(2)}x) e RSI ${rsi5m.toFixed(0)} dopo spunto`
        };
    }

    // 5. BTC in STOP INGRESSI e spunto non confermato
    if (btcPulse && btcPulse.btcTurningDown && peakProfitPct >= 0.70 && profitPercentage < 0.10) {
        const twoRed = last5m[4] < last5m[1] && prev5m[4] < prev5m[1];
        if (twoRed || (ema9_5m && currentPrice < ema9_5m)) {
            return {
                isFalse: true,
                reason: `BTC in STOP INGRESSI e spunto +${peakProfitPct.toFixed(2)}% smentito`
            };
        }
    }

    return { isFalse: false, reason: "" };
}

// ================= CHIUSURA RAPIDA SU PROFITTO LORDO =================

function evaluatePeakReversalExit(ohlcv5m, currentPrice, profitPercentage, peakProfitPct, bookInfo, btcPulse) {
    const effectiveMinProfit = (btcPulse && btcPulse.btcTurningDown) ? 0.82 : EARLY_REVERSAL_MIN_GROSS_PCT;
    const effectiveMinPeak = (btcPulse && btcPulse.btcTurningDown) ? 0.88 : EARLY_REVERSAL_PEAK_MIN_PCT;
    const effectivePullback = (btcPulse && btcPulse.btcTurningDown) ? 0.08 : EARLY_REVERSAL_PULLBACK_PCT;

    if (profitPercentage < effectiveMinProfit || peakProfitPct < effectiveMinPeak) {
        return { shouldExit: false, reason: "" };
    }

    const pullbackFromPeak = peakProfitPct - profitPercentage;
    if (pullbackFromPeak < effectivePullback) {
        return { shouldExit: false, reason: "" };
    }

    let reversalSignals = 0;
    const reasons = [`profitto +${profitPercentage.toFixed(2)}% (picco +${peakProfitPct.toFixed(2)}%, rientro ${pullbackFromPeak.toFixed(2)}%)`];

    if (pullbackFromPeak >= effectivePullback) {
        reversalSignals += 1.5;
        reasons.push("incasso rapido su ripiegamento");
    }

    if (btcPulse && btcPulse.btcTurningDown) {
        reversalSignals += 1.5;
        reasons.push("BTC in inversione");
    }

    if (ohlcv5m && ohlcv5m.length >= 6) {
        const closes5m = ohlcv5m.map(c => c[4]);
        const last5m = ohlcv5m[ohlcv5m.length - 1];
        const prev5m = ohlcv5m[ohlcv5m.length - 2];

        const lastRed = last5m[4] < last5m[1];
        const prevRed = prev5m[4] < prev5m[1];
        const upperWick = last5m[2] - Math.max(last5m[1], last5m[4]);
        const body = Math.abs(last5m[4] - last5m[1]);

        if (lastRed && prevRed) {
            reversalSignals += 2.0;
            reasons.push("2 candele rosse 5m");
        } else if (lastRed || currentPrice < prev5m[4]) {
            reversalSignals += 1.25;
            reasons.push("candela 5m in ripiegamento");
        }

        if (upperWick > body * 1.2 && upperWick > 0) {
            reversalSignals += 1.0;
            reasons.push("ombra superiore");
        }

        const ema9_5m = calculateEMA(closes5m, 9);
        if (ema9_5m && currentPrice < ema9_5m) {
            reversalSignals += 1.0;
            reasons.push("sotto EMA9 5m");
        }

        const sar5m = calculateParabolicSAR(ohlcv5m, 0.02, 0.2);
        if (sar5m && !sar5m.isLong) {
            reversalSignals += 1.5;
            reasons.push("SAR5m sopra");
        }

        const rsi5m = calculateRSI(closes5m, 14);
        if (rsi5m > 68) {
            reversalSignals += 1.0;
            reasons.push(`RSI5m ${rsi5m.toFixed(0)}`);
        }
    }

    if (bookInfo && bookInfo.nearAskWall) {
        reversalSignals += 1.25;
        reasons.push(`muro ask €${bookInfo.nearAskWallEur.toFixed(0)}`);
    }

    if (reversalSignals >= 1.5) {
        return { shouldExit: true, reason: reasons.join(" + ") };
    }
    return { shouldExit: false, reason: "" };
}

// ================= ORDER BOOK =================

async function evaluateOrderBookForExecution(symbol, side = 'buy') {
    try {
        const book = await exchange.fetchOrderBook(symbol, 15);
        const bids = Array.isArray(book?.bids) ? book.bids : [];
        const asks = Array.isArray(book?.asks) ? book.asks : [];

        if (bids.length === 0 || asks.length === 0) {
            return { ok: false, reason: "Book vuoto" };
        }

        const bestBid = bids[0][0];
        const bestAsk = asks[0][0];
        if (!bestBid || !bestAsk || bestBid <= 0 || bestAsk <= 0 || bestAsk < bestBid) {
            return { ok: false, reason: "Prezzi bid/ask non validi" };
        }

        const midPrice = (bestBid + bestAsk) / 2;
        const spreadPct = ((bestAsk - bestBid) / midPrice) * 100;
        if (spreadPct > MAX_ALLOWED_SPREAD_PCT) {
            return { ok: false, bestBid, bestAsk, spreadPct, reason: `Spread largo (${spreadPct.toFixed(2)}% > ${MAX_ALLOWED_SPREAD_PCT}%)` };
        }

        const levelsToCheck = side === 'buy' ? asks.slice(0, 10
