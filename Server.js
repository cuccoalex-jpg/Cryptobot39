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
let lastLog = "Bot Solo ENA/EUR (Indipendente da BTC + Limit/Market + Giro di Boa) avviato (10€).";
let activeWatchlist = [];
let btcThermometerLabel = "Termometro BTC: solo info (non blocca ENA/EUR)";

let activePositions = {};
let stoppedSymbolsCooldown = {};
let lastBuyTimestamp = 0;

// Escludiamo esplicitamente BTC (XBT) ed ETH (XETH) oltre a EUR e stablecoin
const excludedAssets = new Set([
    'BTC', 'XBT', 'XXBT',
    'ETH', 'XETH',
    'EUR', 'ZEUR', 'USDC', 'EURC', 'USDT', 'DAI', 'PYUSD', 'KFEE', 'ZUSD'
]);

// Watchlist impostata su sola ENA/EUR
const customWatchlistSymbols = [
    'ENA/EUR'
];

// Parametri Operativi (apertura illimitata fino a TP, giro di boa, trailing o Stop Loss / Fast Cut)
const ORDER_SIZE_EUR = 10;
const FIXED_TP_GROSS_PCT = 1.70;

// Trailing stop allineato ai movimenti su ENA/EUR
const TRAILING_ARM_GROSS_PCT = 1.20;
const TRAILING_FLOOR_GROSS_PCT = 0.90;
const TRAILING_PULLBACK_PCT = 0.30;

// Incasso anticipato quando un picco (sotto +1.70%) inizia a girare, ma è già in utile reale
const EARLY_REVERSAL_MIN_GROSS_PCT = 1.00;
const EARLY_REVERSAL_PEAK_MIN_PCT = 1.10;
const EARLY_REVERSAL_PULLBACK_PCT = 0.25;

// Stop loss / fast cut di invalidazione
const STOP_LOSS_FAST_CUT_PCT = -1.35;

// Modalità ordini intelligenti (Limit quando conviene, Market quando serve velocità o stop)
const USE_SMART_LIMIT_ORDERS = true;
const LIMIT_ENTRY_MAX_WAIT_MS = 45 * 1000;
const LIMIT_EXIT_MAX_WAIT_MS = 25 * 1000;
const LIMIT_SELL_BUMP_PCT = 0.08;

// Order Book: controllo spread, profondità e muro in vendita (ask) vicino
const MAX_ALLOWED_SPREAD_PCT = 0.50;
const MIN_BOOK_DEPTH_EUR = 150;
const ASK_WALL_MIN_EUR = 1200;
const ASK_WALL_MAX_DIST_PCT = 0.95;

// Filtro residui / briciole
const MIN_TRACKED_POSITION_EUR = 1.50;
const MIN_COIN_AMOUNT_FLOOR = 0.002;

// Selezione & ritmo ingressi
const MIN_ENTRY_SCORE = 6.0;
const BUY_COOLDOWN_MS = 4 * 60 * 1000;
const SYMBOL_STOP_COOLDOWN_MS = 25 * 60 * 1000;

app.get('/', (req, res) => {
    res.send(`
        <html>
            <head><title>Cryptobot39 - Solo ENA/EUR (No filtro BTC)</title></head>
            <body style="font-family: Arial; padding: 20px; background: #111; color: #fff;">
                <h1>Cryptobot39 (Solo ENA/EUR Indipendente da BTC + Limit/Market) - Stato: ${botRunning ? 'ATTIVO' : 'FERMO'}</h1>
                <p><b>Ultima attività:</b> ${lastLog}</p>
                <p><b>${btcThermometerLabel}</b></p>
                <p><b>Ordini:</b> Smart Limit + Market Fallback | <b>TP Lordo:</b> +${FIXED_TP_GROSS_PCT}% | <b>Giro di Boa >=:</b> +${EARLY_REVERSAL_MIN_GROSS_PCT}% | <b>Stop:</b> ${STOP_LOSS_FAST_CUT_PCT}%</p>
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
    const aboveAfterCross = ema9Cur > ema21Cur && closes[closes.length - 1] >= ema9Cur * 0.999;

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
        return { ok: true, score: 0, zone: "FIB_ND" };
    }
    const slice = ohlcv.slice(-24);
    const swingLow = Math.min(...slice.map(c => c[3]));
    const swingHigh = Math.max(...slice.map(c => c[2]));
    const diff = swingHigh - swingLow;
    if (!swingLow || !swingHigh || diff <= 0) {
        return { ok: true, score: 0, zone: "FIB_PIATTO" };
    }

    const fib0236 = swingHigh - diff * 0.236;
    const fib0382 = swingHigh - diff * 0.382;
    const fib0500 = swingHigh - diff * 0.500;
    const fib0618 = swingHigh - diff * 0.618;
    const fib0786 = swingHigh - diff * 0.786;

    if (currentPrice < fib0786 * 0.997) {
        return { ok: false, score: -1.5, zone: "FIB_ROTTO_0.786" };
    }
    if (currentPrice >= fib0382) {
        return { ok: true, score: 1.0, zone: currentPrice >= fib0236 ? "FIB_0.236" : "FIB_0.382" };
    }
    if (currentPrice >= fib0618) {
        return { ok: true, score: 1.35, zone: currentPrice >= fib0500 ? "FIB_0.50" : "FIB_0.618" };
    }
    return { ok: true, score: 0.4, zone: "FIB_0.618-0.786" };
}

function interpretVolume(lastCandle, prevCandle, avgVol) {
    if (!lastCandle || !avgVol || avgVol <= 0) {
        return { label: "VOL_ND", scoreDelta: 0, toxic: false };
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

    if (!isGreen && ratio >= 1.2 && close < (prevCandle ? prevCandle[4] : open)) {
        return { label: `SCARICO_VOL(${ratio.toFixed(1)}x)`, scoreDelta: -1.5, toxic: true };
    }
    if (ratio >= 2.2 && upperWickRatio >= 0.45) {
        return { label: `WICK_VOL(${ratio.toFixed(1)}x)`, scoreDelta: -0.75, toxic: false };
    }
    if (isGreen && ratio >= 1.15) {
        return { label: `SPINTA_VOL(${ratio.toFixed(1)}x)`, scoreDelta: 1.0, toxic: false };
    }
    if (ratio < 0.75 && isGreen) {
        return { label: `BASSO_ORDINATO(${ratio.toFixed(1)}x)`, scoreDelta: 0.25, toxic: false };
    }
    return { label: `VOL(${ratio.toFixed(1)}x)`, scoreDelta: isGreen ? 0.4 : -0.2, toxic: false };
}

// ================= TERMOMETRO BTC (SOLO INFORMATIVO, NON BLOCCA ENA) =================

async function checkBitcoinThermometer() {
    const btcSymbol = exchange.markets['BTC/EUR'] ? 'BTC/EUR' : (exchange.markets['XBT/EUR'] ? 'XBT/EUR' : null);
    if (!btcSymbol) {
        return { temp: 50, allowNewEntries: true, coolingDown: false, hotMomentum: false, label: "Termometro BTC: 50/100 (solo info)" };
    }

    try {
        const [btc5m, btc15m] = await Promise.all([
            exchange.fetchOHLCV(btcSymbol, '5m', undefined, 30),
            exchange.fetchOHLCV(btcSymbol, '15m', undefined, 30)
        ]);

        if (!btc5m || btc5m.length < 22 || !btc15m || btc15m.length < 22) {
            return { temp: 50, allowNewEntries: true, coolingDown: false, hotMomentum: false, label: "Termometro BTC: 50/100 (solo info)" };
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
        const rsi5m = calculateRSI(closes5m, 14);

        const last5m = btc5m[btc5m.length - 1];
        const prev5m = btc5m[btc5m.length - 2];
        const twoRed5m = last5m[4] < last5m[1] && prev5m[4] < prev5m[1];
        const twoGreen5m = last5m[4] > last5m[1] && prev5m[4] > prev5m[1];

        let temp = 50;

        if (chg15mPct >= 0.40) temp += 14;
        else if (chg15mPct >= 0.15) temp += 8;
        else if (chg15mPct <= -0.40) temp -= 18;
        else if (chg15mPct <= -0.15) temp -= 9;

        if (chg30mPct >= 0.60) temp += 10;
        else if (chg30mPct <= -0.60) temp -= 14;

        if (ema9_5m && ema21_5m) {
            if (price > ema9_5m && ema9_5m > ema21_5m) temp += 10;
            else if (price < ema9_5m && ema9_5m < ema21_5m) temp -= 14;
        }
        if (ema9_15m) {
            temp += price >= ema9_15m ? 5 : -6;
        }
        if (sar5m) {
            temp += sar5m.isLong ? 6 : -8;
        }
        if (rsi5m >= 58 && rsi5m <= 74) temp += 4;
        else if (rsi5m <= 36) temp -= 8;

        if (twoGreen5m) temp += 4;
        if (twoRed5m) temp -= 6;

        temp = Math.max(0, Math.min(100, Math.round(temp)));

        const label = `Termometro BTC: ${temp}/100 (solo info | 15m ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}%)`;

        return {
            temp,
            allowNewEntries: true,
            coolingDown: false,
            hotMomentum: false,
            chg15mPct,
            chg30mPct,
            label
        };
    } catch (e) {
        return { temp: 50, allowNewEntries: true, coolingDown: false, hotMomentum: false, label: `Termometro BTC: 50/100 (solo info)` };
    }
}

// ================= VALUTAZIONE SETUP TECNICO SU ENA/EUR =================

function evaluateAssetOpportunity(ohlcv5m, ohlcv15m, ohlcv30m) {
    if (!ohlcv5m || ohlcv5m.length < 25 || !ohlcv15m || ohlcv15m.length < 25 || !ohlcv30m || ohlcv30m.length < 20) {
        return { valid: false, score: 0, reason: "Dati insufficienti" };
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
        return { valid: false, score: -1, reason: "Fibonacci rotto su 5m e 15m" };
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
        return { valid: false, score: -2, reason: volCtx.label };
    }

    const sup5m = Math.min(...lows5m.slice(-16, -1));
    const sup15m = Math.min(...lows15m.slice(-16, -1));
    const sup30m = Math.min(...lows30m.slice(-16, -1));
    const res30m = Math.max(...highs30m.slice(-12));
    const roomToResPct = currentPrice > 0 ? ((res30m - currentPrice) / currentPrice) * 100 : 0;

    let score = 0;
    const reasons = [];

    score += fib5m.score + (fib15m.score * 0.6);
    reasons.push(fib5m.zone);

    if (maCross5m.crossBullish || maCross15m.crossBullish) {
        score += 2.0;
        reasons.push(maCross5m.crossBullish ? maCross5m.label : maCross15m.label);
    } else if (maCross5m.aboveAfterCross || (ema9_5m && ema21_5m && currentPrice >= ema9_5m && ema9_5m >= ema21_5m * 0.998)) {
        score += 1.25;
        reasons.push("EMA9>21");
    }
    if (sma50_15m && currentPrice >= sma50_15m * 0.996) {
        score += 0.75;
        reasons.push("Sopra MA15m");
    }

    if (bb5m && currentPrice <= bb5m.middle && currentPrice >= bb5m.lower * 0.996 && currentPrice >= prevClose5m) {
        score += 1.25;
        reasons.push("BB 5m rimbalzo");
    } else if (bb5m && currentPrice > bb5m.middle && currentPrice < bb5m.upper && currentPrice >= prevClose5m) {
        score += 0.75;
        reasons.push("BB 5m spinta");
    }
    if (bb15m && currentPrice >= bb15m.lower * 0.996 && currentPrice <= bb15m.upper) {
        score += 0.5;
        reasons.push("BB 15m OK");
    }

    if (sar5m && sar5m.isLong) {
        score += sar5m.flippedNow ? 1.5 : 1.0;
        reasons.push(sar5m.flippedNow ? "SAR5m GIRATO LONG" : "SAR5m sotto");
    } else if (sar5m && !sar5m.isLong) {
        score -= 1.0;
        reasons.push("SAR5m sopra");
    }
    if (sar15m && sar15m.isLong) {
        score += 0.75;
        reasons.push("SAR15m sotto");
    }

    if (rsi5m >= 28 && rsi5m <= 62 && currentPrice >= prevClose5m) {
        score += 1.25;
        reasons.push(`RSI5m ${rsi5m.toFixed(0)}`);
    } else if (rsi5m > 70 || rsi15m > 72) {
        score -= 2.0;
        reasons.push(`RSI tirato ${rsi5m.toFixed(0)}`);
    }

    score += volCtx.scoreDelta;
    reasons.push(volCtx.label);

    const nearSupport =
        (sup5m > 0 && ((currentPrice - sup5m) / sup5m) * 100 <= 1.0) ||
        (sup15m > 0 && ((currentPrice - sup15m) / sup15m) * 100 <= 1.35) ||
        (sup30m > 0 && ((currentPrice - sup30m) / sup30m) * 100 <= 1.65);

    if (nearSupport) {
        score += 1.0;
        reasons.push("Su supporto");
    }
    if (roomToResPct < 1.1) {
        score -= 1.25;
        reasons.push(`Res vicina +${roomToResPct.toFixed(1)}%`);
    }

    const valid = currentPrice >= prevClose5m && score >= MIN_ENTRY_SCORE;
    return {
        valid,
        score,
        reason: reasons.join(" + ")
    };
}

// ================= RILEVAMENTO GIRO DI BOA DOPO UN PICCO (SOLO SU ENA) =================

function evaluatePeakReversalExit(ohlcv5m, currentPrice, profitPercentage, peakProfitPct, bookInfo) {
    if (profitPercentage < EARLY_REVERSAL_MIN_GROSS_PCT || peakProfitPct < EARLY_REVERSAL_PEAK_MIN_PCT) {
        return { shouldExit: false, reason: "" };
    }

    const pullbackFromPeak = peakProfitPct - profitPercentage;
    if (pullbackFromPeak < EARLY_REVERSAL_PULLBACK_PCT) {
        return { shouldExit: false, reason: "" };
    }

    let reversalSignals = 0;
    const reasons = [`picco +${peakProfitPct.toFixed(2)}% -> calo ${pullbackFromPeak.toFixed(2)}%`];

    if (ohlcv5m && ohlcv5m.length >= 6) {
        const closes5m = ohlcv5m.map(c => c[4]);
        const last5m = ohlcv5m[ohlcv5m.length - 1];
        const prev5m = ohlcv5m[ohlcv5m.length - 2];

        const lastRed = last5m[4] < last5m[1];
        const prevRed = prev5m[4] < prev5m[1];
        if (lastRed && prevRed) {
            reversalSignals += 2;
            reasons.push("2 candele rosse 5m");
        } else if (lastRed && currentPrice < prev5m[4]) {
            reversalSignals += 1;
            reasons.push("candela rossa sotto min prec");
        }

        const ema9_5m = calculateEMA(closes5m, 9);
        if (ema9_5m && currentPrice < ema9_5m) {
            reversalSignals += 1;
            reasons.push("sotto EMA9 5m");
        }

        const sar5m = calculateParabolicSAR(ohlcv5m, 0.02, 0.2);
        if (sar5m && !sar5m.isLong) {
            reversalSignals += 1.5;
            reasons.push("SAR5m sopra il prezzo");
        }

        const rsi5m = calculateRSI(closes5m, 14);
        if (rsi5m > 72) {
            reversalSignals += 1;
            reasons.push(`RSI5m ipercomprato ${rsi5m.toFixed(0)}`);
        }
    }

    if (bookInfo && bookInfo.nearAskWall) {
        reversalSignals += 1.5;
        reasons.push(`muro ask €${bookInfo.nearAskWallEur.toFixed(0)} a +${bookInfo.nearAskWallDistPct.toFixed(2)}%`);
    }

    if (reversalSignals >= 2.0) {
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

        const levelsToCheck = side === 'buy' ? asks.slice(0, 10) : bids.slice(0, 10);
        let depthEur = 0;
        for (const lvl of levelsToCheck) {
            if (typeof lvl[0] === 'number' && typeof lvl[1] === 'number' && lvl[0] > 0 && lvl[1] > 0) {
                depthEur += lvl[0] * lvl[1];
            }
        }

        if (depthEur < MIN_BOOK_DEPTH_EUR) {
            return { ok: false, bestBid, bestAsk, spreadPct, depthEur, reason: `Profondità bassa (€${depthEur.toFixed(0)} < €${MIN_BOOK_DEPTH_EUR})` };
        }

        let nearAskWall = false;
        let nearAskWallEur = 0;
        let nearAskWallDistPct = 999;

        for (const lvl of asks.slice(0, 12)) {
            const p = lvl[0];
            const q = lvl[1];
            if (typeof p === 'number' && typeof q === 'number' && p > bestAsk && q > 0) {
                const distPct = ((p - bestAsk) / bestAsk) * 100;
                const valEur = p * q;
                if (distPct <= ASK_WALL_MAX_DIST_PCT && valEur >= ASK_WALL_MIN_EUR && valEur > nearAskWallEur) {
                    nearAskWall = true;
                    nearAskWallEur = valEur;
                    nearAskWallDistPct = distPct;
                }
            }
        }

        return {
            ok: true,
            bestBid,
            bestAsk,
            spreadPct,
            depthEur,
            nearAskWall,
            nearAskWallEur,
            nearAskWallDistPct,
            reason: `Book OK (spread ${spreadPct.toFixed(2)}%, prof €${depthEur.toFixed(0)})`
        };
    } catch (e) {
        return { ok: false, reason: `Errore book: ${e.message}` };
    }
}

// ================= ESECUZIONE IBRIDA LIMIT / MARKET =================

async function waitAndResolveLimitOrder(symbol, orderId, fallbackAmount, maxWaitMs) {
    const start = Date.now();
    let lastOrder = null;

    while (Date.now() - start < maxWaitMs) {
        await new Promise(resolve => setTimeout(resolve, 4000));
        try {
            lastOrder = await exchange.fetchOrder(orderId, symbol);
            const filled = Number(lastOrder?.filled || 0);
            const remaining = Number(lastOrder?.remaining || 0);
            const status = lastOrder?.status;

            if (status === 'closed' || (filled > 0 && remaining <= 0)) {
                return {
                    completed: true,
                    partialAmount: filled,
                    avgPrice: Number(lastOrder?.average || lastOrder?.price || 0)
                };
            }
            if (status === 'canceled' || status === 'expired') {
                return {
                    completed: false,
                    partialAmount: filled,
                    avgPrice: Number(lastOrder?.average || lastOrder?.price || 0)
                };
            }
        } catch (errPoll) {
            console.log(`[Poll Ordine Limit ${symbol}]:`, errPoll.message);
        }
    }

    let partialAmount = Number(lastOrder?.filled || 0);
    let avgPrice = Number(lastOrder?.average || lastOrder?.price || 0);
    try {
        await exchange.cancelOrder(orderId, symbol);
        await new Promise(resolve => setTimeout(resolve, 1500));
        const finalOrder = await exchange.fetchOrder(orderId, symbol);
        partialAmount = Number(finalOrder?.filled || partialAmount || 0);
        avgPrice = Number(finalOrder?.average || finalOrder?.price || avgPrice || 0);
    } catch (errCancel) {
        try {
            const check = await exchange.fetchOrder(orderId, symbol);
            partialAmount = Number(check?.filled || partialAmount || 0);
            avgPrice = Number(check?.average || check?.price || avgPrice || 0);
        } catch (_) {}
    }

    const remainingAmount = Math.max(0, Number(exchange.amountToPrecision(symbol, fallbackAmount - partialAmount)));
    return {
        completed: remainingAmount <= MIN_COIN_AMOUNT_FLOOR,
        partialAmount,
        remainingAmount,
        avgPrice
    };
}

async function executeSmartBuy(symbol, targetInvestmentSize, bookEval, currentPrice, setup) {
    const refPrice = bookEval.bestAsk > 0 ? bookEval.bestAsk : currentPrice;
    const rawAmount = targetInvestmentSize / refPrice;
    const formattedAmount = Number(exchange.amountToPrecision(symbol, rawAmount));
    if (!formattedAmount || formattedAmount <= 0) return null;

    const preferMarketNow = !USE_SMART_LIMIT_ORDERS || setup.score >= MIN_ENTRY_SCORE + 2.0;

    if (preferMarketNow) {
        console.log(`[Buy Market] ~€${targetInvestmentSize} su ${symbol} (Score ${setup.score.toFixed(1)}) | ${setup.reason} | ${bookEval.reason}...`);
        const buyOrder = await exchange.createMarketBuyOrder(symbol, formattedAmount);
        const execPrice = (typeof buyOrder?.average === 'number' && buyOrder.average > 0) ? buyOrder.average : refPrice;
        const execAmount = (typeof buyOrder?.filled === 'number' && buyOrder.filled > 0) ? buyOrder.filled : formattedAmount;
        return {
            price: execPrice,
            amount: execAmount,
            modeLabel: 'Market'
        };
    }

    const limitCandidate = bookEval.bestBid > 0 ? bookEval.bestBid : currentPrice;
    const limitPrice = Number(exchange.priceToPrecision(symbol, limitCandidate));
    if (!limitPrice || limitPrice <= 0) {
        const buyOrder = await exchange.createMarketBuyOrder(symbol, formattedAmount);
        const execPrice = (typeof buyOrder?.average === 'number' && buyOrder.average > 0) ? buyOrder.average : refPrice;
        const execAmount = (typeof buyOrder?.filled === 'number' && buyOrder.filled > 0) ? buyOrder.filled : formattedAmount;
        return { price: execPrice, amount: execAmount, modeLabel: 'Market' };
    }

    console.log(`[Buy Limit] Provo limit @ €${limitPrice} (~€${targetInvestmentSize}) su ${symbol} (Score ${setup.score.toFixed(1)})...`);
    const limitOrder = await exchange.createLimitBuyOrder(symbol, formattedAmount, limitPrice);
    const resolved = await waitAndResolveLimitOrder(symbol, limitOrder.id, formattedAmount, LIMIT_ENTRY_MAX_WAIT_MS);

    if (resolved.completed && resolved.partialAmount > 0) {
        return {
            price: resolved.avgPrice > 0 ? resolved.avgPrice : limitPrice,
            amount: resolved.partialAmount,
            modeLabel: 'Limit'
        };
    }

    const remAmt = resolved.remainingAmount || 0;
    if (remAmt > 0 && (remAmt * refPrice) >= 3) {
        const freshBook = await evaluateOrderBookForExecution(symbol, 'buy');
        if (freshBook.ok) {
            console.log(`[Buy Fallback Market] Completo residuo ${remAmt} di ${symbol} a mercato...`);
            const mktOrder = await exchange.createMarketBuyOrder(symbol, remAmt);
            const mktPrice = (typeof mktOrder?.average === 'number' && mktOrder.average > 0) ? mktOrder.average : (freshBook.bestAsk || refPrice);
            const mktAmt = (typeof mktOrder?.filled === 'number' && mktOrder.filled > 0) ? mktOrder.filled : remAmt;
            const totalAmt = resolved.partialAmount + mktAmt;
            const weightedPrice = totalAmt > 0
                ? (((resolved.partialAmount * (resolved.avgPrice || limitPrice)) + (mktAmt * mktPrice)) / totalAmt)
                : mktPrice;
            return {
                price: weightedPrice,
                amount: totalAmt,
                modeLabel: resolved.partialAmount > 0 ? 'Limit+Market' : 'Market'
            };
        }
    }

    if (resolved.partialAmount > 0 && (resolved.partialAmount * (resolved.avgPrice || limitPrice)) >= MIN_TRACKED_POSITION_EUR) {
        return {
            price: resolved.avgPrice > 0 ? resolved.avgPrice : limitPrice,
            amount: resolved.partialAmount,
            modeLabel: 'Limit parziale'
        };
    }

    return null;
}

async function executeSmartSell(symbol, freeCoinAmount, currentPrice, sellBook, isStopLossHit, isTpHit, isReversalHit) {
    const sellAmount = Number(exchange.amountToPrecision(symbol, freeCoinAmount));
    const amountToSell = sellAmount > 0 ? sellAmount : freeCoinAmount;

    if (!USE_SMART_LIMIT_ORDERS || isStopLossHit || isReversalHit || !sellBook?.ok) {
        return await exchange.createMarketSellOrder(symbol, amountToSell);
    }

    const baseBid = sellBook.bestBid > 0 ? sellBook.bestBid : currentPrice;
    const targetFactor = isTpHit ? (1 + (LIMIT_SELL_BUMP_PCT / 100)) : (1 + ((LIMIT_SELL_BUMP_PCT * 0.5) / 100));
    const limitPrice = Number(exchange.priceToPrecision(symbol, baseBid * targetFactor));

    if (!limitPrice || limitPrice <= 0) {
        return await exchange.createMarketSellOrder(symbol, amountToSell);
    }

    console.log(`[Vendita Limit] Provo limit @ €${limitPrice} su ${symbol}...`);
    const limitSell = await exchange.createLimitSellOrder(symbol, amountToSell, limitPrice);
    const resolved = await waitAndResolveLimitOrder(symbol, limitSell.id, amountToSell, LIMIT_EXIT_MAX_WAIT_MS);

    if (resolved.completed) {
        return limitSell;
    }

    const remAmt = resolved.remainingAmount || 0;
    if (remAmt > 0) {
        console.log(`[Vendita Fallback Market] Chiudo residuo ${remAmt} di ${symbol} a mercato...`);
        return await exchange.createMarketSellOrder(symbol, remAmt);
    }

    return limitSell;
}

// ================= CICLO PRINCIPALE =================

async function runBotLoop() {
    while (true) {
        try {
            if (botRunning) {
                const now = new Date().toLocaleString();
                await exchange.loadMarkets();

                activeWatchlist = customWatchlistSymbols.filter(sym => {
                    const base = sym.split('/')[0];
                    return !isExcludedAsset(base) && exchange.markets[sym] && exchange.markets[sym].active;
                });

                const btcThermo = await checkBitcoinThermometer();
                btcThermometerLabel = btcThermo.label;

                const balance = await exchange.fetchBalance();
                const eurBalance = balance.free['EUR'] || balance.free['ZEUR'] || 0;
                console.log(`[${now}] Saldo EUR: €${eurBalance.toFixed(2)} | Watchlist: ${activeWatchlist.length} | ${btcThermo.label}`);

                const totalBalances = balance.total || {};

                // Filtra solo asset NON esclusi (esclude sempre BTC e ETH)
                const assetKeys = Object.keys(totalBalances).filter(rawCurrency => {
                    if (isExcludedAsset(rawCurrency)) return false;
                    const amt = totalBalances[rawCurrency] || 0;
                    if (amt <= MIN_COIN_AMOUNT_FLOOR) return false;
                    return !isExcludedAsset(normalizeAssetCode(rawCurrency));
                });

                // 1. GESTIONE POSIZIONI APERTE (ESCLUSI BTC E ETH)
                const trackedSymbolsSet = new Set();

                for (const rawCurrency of assetKeys) {
                    const cleanCurrency = normalizeAssetCode(rawCurrency);
                    if (isExcludedAsset(cleanCurrency)) continue;

                    let symbol = `${cleanCurrency}/EUR`;
                    if (!exchange.markets[symbol]) {
                        symbol = `${rawCurrency}/EUR`;
                        if (!exchange.markets[symbol]) continue;
                    }
                    if (symbol === 'BTC/EUR' || symbol === 'XBT/EUR' || symbol === 'ETH/EUR' || symbol === 'XETH/EUR') {
                        continue;
                    }

                    try {
                        const totalAmt = totalBalances[rawCurrency] || 0;
                        const freeCoinAmount = balance.free[rawCurrency] || balance.free[cleanCurrency] || balance.free[`X${cleanCurrency}`] || balance.free[`Z${cleanCurrency}`] || 0;

                        const ticker = await exchange.fetchTicker(symbol);
                        const currentPrice = ticker.last;

                        if (!isMeaningfulHolding(totalAmt, currentPrice) || !isMeaningfulHolding(freeCoinAmount, currentPrice)) {
                            if (activePositions[symbol]) delete activePositions[symbol];
                            continue;
                        }

                        trackedSymbolsSet.add(symbol);

                        let entryPrice = currentPrice;
                        let entryTime = Date.now();
                        let peakProfitPct = 0;

                        if (activePositions[symbol] && activePositions[symbol].entryPrice) {
                            entryPrice = activePositions[symbol].entryPrice;
                            entryTime = activePositions[symbol].time || Date.now();
                            peakProfitPct = activePositions[symbol].peakProfitPct || 0;
                        } else {
                            try {
                                const myTrades = await exchange.fetchMyTrades(symbol, undefined, 10);
                                const lastBuy = myTrades.reverse().find(t => t.side === 'buy');
                                if (lastBuy && lastBuy.price) {
                                    entryPrice = lastBuy.price;
                                    entryTime = lastBuy.timestamp || Date.now();
                                }
                            } catch (e) {}
                            activePositions[symbol] = { entryPrice, time: entryTime, peakProfitPct: 0 };
                        }

                        const profitPercentage = ((currentPrice - entryPrice) / entryPrice) * 100;
                        if (profitPercentage > peakProfitPct) {
                            peakProfitPct = profitPercentage;
                            activePositions[symbol].peakProfitPct = peakProfitPct;
                        }

                        const minutesOpen = (Date.now() - entryTime) / (1000 * 60);

                        let isTrailingHit = false;
                        if (peakProfitPct >= TRAILING_ARM_GROSS_PCT) {
                            const trailingStopLevel = Math.max(TRAILING_FLOOR_GROSS_PCT, peakProfitPct - TRAILING_PULLBACK_PCT);
                            if (profitPercentage <= trailingStopLevel) {
                                isTrailingHit = true;
                            }
                        }

                        let ohlcv5mForExit = null;
                        try {
                            ohlcv5mForExit = await exchange.fetchOHLCV(symbol, '5m', undefined, 30);
                        } catch (e) {}

                        const sellBook = await evaluateOrderBookForExecution(symbol, 'sell');
                        const reversalExit = evaluatePeakReversalExit(
                            ohlcv5mForExit,
                            currentPrice,
                            profitPercentage,
                            peakProfitPct,
                            sellBook.ok ? sellBook : null
                        );

                        const isTpHit = profitPercentage >= FIXED_TP_GROSS_PCT;
                        const isStopLossHit = profitPercentage <= STOP_LOSS_FAST_CUT_PCT;

                        console.log(`[Posizione] ${symbol} (€${(freeCoinAmount * currentPrice).toFixed(2)}) | PnL: ${profitPercentage.toFixed(2)}% | Picco: +${peakProfitPct.toFixed(2)}% | TP: +${FIXED_TP_GROSS_PCT}% | Aperta: ${minutesOpen.toFixed(0)}m`);

                        if (isTpHit || reversalExit.shouldExit || isTrailingHit || isStopLossHit) {
                            let reasonType = `TP LORDO (+${FIXED_TP_GROSS_PCT}%)`;
                            if (isStopLossHit) reasonType = `STOP LOSS / FAST CUT (${STOP_LOSS_FAST_CUT_PCT}%)`;
                            else if (reversalExit.shouldExit) reasonType = `GIRO DI BOA (${reversalExit.reason})`;
                            else if (isTrailingHit) reasonType = `TRAILING PROTETTIVO (picco +${peakProfitPct.toFixed(2)}%, floor +${TRAILING_FLOOR_GROSS_PCT}%)`;

                            if (!sellBook.ok && !isStopLossHit) {
                                console.log(`[BOOK VENDITA IN ATTESA] ${symbol}: ${sellBook.reason}. Rimando chiusura.`);
                                continue;
                            }

                            console.log(`[CHIUSURA POSIZIONE] ${reasonType} su ${symbol} (PnL: ${profitPercentage.toFixed(2)}%)...`);
                            const sellRes = await executeSmartSell(
                                symbol,
                                freeCoinAmount,
                                currentPrice,
                                sellBook.ok ? sellBook : null,
                                isStopLossHit,
                                isTpHit,
                                reversalExit.shouldExit
                            );
                            console.log(`[VENDITA OK] ${symbol} chiusa! ID:`, sellRes.id);
                            lastLog = `Chiuso ${symbol} (${reasonType}) - PnL: ${profitPercentage.toFixed(2)}%`;

                            delete activePositions[symbol];
                            if (isStopLossHit) {
                                lastBuyTimestamp = Date.now();
                                stoppedSymbolsCooldown[symbol] = Date.now() + SYMBOL_STOP_COOLDOWN_MS;
                            }
                            await new Promise(resolve => setTimeout(resolve, 3000));
                        }
                    } catch (errPort) {
                        console.log(`Errore asset ${symbol}:`, errPort.message);
                    }
                }

                for (const keySym of Object.keys(activePositions)) {
                    if (!trackedSymbolsSet.has(keySym)) {
                        delete activePositions[keySym];
                    }
                }

                if (Date.now() - lastBuyTimestamp < BUY_COOLDOWN_MS) {
                    const waitMin = Math.ceil((BUY_COOLDOWN_MS - (Date.now() - lastBuyTimestamp)) / 60000);
                    console.log(`[Cooldown] Attesa ${waitMin}m prima del prossimo ingresso da €${ORDER_SIZE_EUR}.`);
                    await new Promise(resolve => setTimeout(resolve, 20000));
                    continue;
                }

                // 2. SCANNER OPPORTUNITÀ SOLO SU ENA/EUR (A PRESCINDERE DA BTC)
                for (const symbol of activeWatchlist) {
                    try {
                        const baseCurrency = symbol.split('/')[0];
                        if (isExcludedAsset(baseCurrency) || !exchange.markets[symbol]) continue;
                        if (stoppedSymbolsCooldown[symbol] && Date.now() < stoppedSymbolsCooldown[symbol]) continue;

                        const [ohlcv5m, ohlcv15m, ohlcv30m] = await Promise.all([
                            exchange.fetchOHLCV(symbol, '5m', undefined, 55),
                            exchange.fetchOHLCV(symbol, '15m', undefined, 55),
                            exchange.fetchOHLCV(symbol, '30m', undefined, 30)
                        ]);
                        if (!ohlcv5m || ohlcv5m.length < 25 || !ohlcv15m || ohlcv15m.length < 25 || !ohlcv30m || ohlcv30m.length < 20) continue;

                        const currentPrice = ohlcv5m[ohlcv5m.length - 1][4];
                        const matchingKeys = Object.keys(totalBalances).filter(k => normalizeAssetCode(k) === baseCurrency);
                        const existingTotalAmt = matchingKeys.reduce((sum, k) => sum + (totalBalances[k] || 0), 0);
                        if (isMeaningfulHolding(existingTotalAmt, currentPrice)) continue;

                        const setup = evaluateAssetOpportunity(ohlcv5m, ohlcv15m, ohlcv30m);
                        if (!setup.valid) continue;

                        const bookEval = await evaluateOrderBookForExecution(symbol, 'buy');
                        if (!bookEval.ok) {
                            console.log(`[Book Filtro Buy] ${symbol} saltato: ${bookEval.reason}`);
                            continue;
                        }

                        let targetInvestmentSize = ORDER_SIZE_EUR;
                        if (eurBalance < targetInvestmentSize) targetInvestmentSize = eurBalance;

                        if (eurBalance >= ORDER_SIZE_EUR || eurBalance >= 5) {
                            try {
                                const bought = await executeSmartBuy(symbol, targetInvestmentSize, bookEval, currentPrice, setup);
                                if (bought && bought.amount > 0) {
                                    activePositions[symbol] = {
                                        entryPrice: bought.price,
                                        amount: bought.amount,
                                        time: Date.now(),
                                        peakProfitPct: 0
                                    };
                                    lastBuyTimestamp = Date.now();
                                    console.log(`[BUY ${bought.modeLabel.toUpperCase()} OK] Acquistati ~€${(bought.amount * bought.price).toFixed(2)} di ${symbol} @ €${bought.price} | ${setup.reason}`);
                                    lastLog = `Acquistati ~€${(bought.amount * bought.price).toFixed(2)} di ${symbol} (${bought.modeLabel})`;
                                    await new Promise(resolve => setTimeout(resolve, 5000));
                                    break;
                                }
                            } catch (orderErr) {
                                console.log(`[ERRORE ORDINE KRAKEN su ${symbol}]:`, orderErr.message);
                            }
                        }
                    } catch (altErr) {
                        console.log(`[Errore ciclo watchlist]:`, altErr.message);
                    }
                }
            }
        } catch (err) {
            console.log("Errore nel ciclo principale:", err.message);
        }

        await new Promise(resolve => setTimeout(resolve, 20000));
    }
}

app.listen(PORT, () => {
    console.log(`Server Solo ENA/EUR (No filtro BTC) + Giro di Boa in ascolto sulla porta ${PORT}`);
    setTimeout(() => {
        runBotLoop();
    }, 3000);
});
