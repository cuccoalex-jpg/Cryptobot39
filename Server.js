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
let lastLog = "Bot Opportunità & Profitto avviato: Nessun cooldown acquisti + Termometro BTC + Vista Posizioni Aperte + Watchlist completa (10€).";
let activeWatchlist = [];
let btcThermometer = {
    temp: 50,
    hotMomentum: false,
    coolingDown: false,
    chg15mPct: 0,
    label: "Termometro BTC: 50/100 (NEUTRO)"
};

let activePositions = {};
let stoppedSymbolsCooldown = {};

// Escludiamo esplicitamente BTC (XBT) ed ETH (XETH) oltre a EUR e stablecoin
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

// Parametri Operativi (apertura illimitata fino a TP, trailing o Stop Loss / Fast Cut)
const ORDER_SIZE_EUR = 10;
const FIXED_TP_GROSS_PCT = 1.70;
const TRAILING_ARM_GROSS_PCT = 1.15;
const TRAILING_FLOOR_GROSS_PCT = 0.65;
const TRAILING_PULLBACK_PCT = 0.35;
const STOP_LOSS_FAST_CUT_PCT = -1.35;

// Soglie Ipervenduto (sfruttato sul rimbalzo) / Ipercomprato (evitato sulle punte)
const RSI_OVERSOLD_STRONG = 35;
const RSI_OVERSOLD_SOFT = 42;
const RSI_OVERBOUGHT_WARN = 64;
const RSI_OVERBOUGHT_BLOCK_5M = 70;
const RSI_OVERBOUGHT_BLOCK_15M = 72;

// Order Book: controllo spread e profondità prima dell'ordine immediato
const MAX_ALLOWED_SPREAD_PCT = 0.50;
const MIN_BOOK_DEPTH_EUR = 150;

// Filtro residui / briciole
const MIN_TRACKED_POSITION_EUR = 1.50;
const MIN_COIN_AMOUNT_FLOOR = 0.002;

// Selezione severa su opportunità reale & spazio di profitto (nessun cooldown tra acquisti)
const MIN_ENTRY_SCORE = 7.0;
const MIN_ROOM_TO_RESISTANCE_PCT = 1.35;
const SYMBOL_STOP_COOLDOWN_MS = 25 * 60 * 1000;

function renderOpenPositionsHtml() {
    const entries = Object.entries(activePositions);
    if (entries.length === 0) {
        return `<p>Nessuna posizione aperta sopra €${MIN_TRACKED_POSITION_EUR.toFixed(2)}.</p>`;
    }

    const rows = entries.map(([sym, pos]) => {
        const curPrice = pos.currentPrice || pos.entryPrice || 0;
        const amt = pos.amount || 0;
        const valEur = amt * curPrice;
        const pnlPct = typeof pos.pnlPct === 'number'
            ? pos.pnlPct
            : (pos.entryPrice > 0 ? ((curPrice - pos.entryPrice) / pos.entryPrice) * 100 : 0);
        const peakPct = typeof pos.peakProfitPct === 'number' ? pos.peakProfitPct : 0;
        const mins = pos.time ? Math.floor((Date.now() - pos.time) / 60000) : 0;
        const pnlColor = pnlPct >= 0 ? '#4ade80' : '#f87171';

        return `
            <tr>
                <td style="padding:8px;border-bottom:1px solid #333;"><b>${sym}</b></td>
                <td style="padding:8px;border-bottom:1px solid #333;">${amt}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">€${Number(pos.entryPrice || 0).toFixed(6)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">€${Number(curPrice).toFixed(6)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">€${valEur.toFixed(2)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;color:${pnlColor};"><b>${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%</b></td>
                <td style="padding:8px;border-bottom:1px solid #333;">+${peakPct.toFixed(2)}%</td>
                <td style="padding:8px;border-bottom:1px solid #333;">${mins}m</td>
            </tr>
        `;
    }).join('');

    return `
        <table style="width:100%;border-collapse:collapse;margin-top:10px;background:#1a1a1a;">
            <thead>
                <tr style="background:#242424;text-align:left;">
                    <th style="padding:8px;">Coppia</th>
                    <th style="padding:8px;">Quantità</th>
                    <th style="padding:8px;">Carico</th>
                    <th style="padding:8px;">Attuale</th>
                    <th style="padding:8px;">Valore €</th>
                    <th style="padding:8px;">PnL %</th>
                    <th style="padding:8px;">Picco %</th>
                    <th style="padding:8px;">Aperta</th>
                </tr>
            </thead>
            <tbody>${rows}</tbody>
        </table>
    `;
}

app.get('/', (req, res) => {
    res.send(`
        <html>
            <head><title>Cryptobot39 - Termometro BTC & Posizioni</title></head>
            <body style="font-family: Arial; padding: 20px; background: #111; color: #fff;">
                <h1>Cryptobot39 (Termometro BTC + Posizioni Aperte + Compra Subito) - Stato: ${botRunning ? 'ATTIVO' : 'FERMO'}</h1>
                <p><b>Ultima attività:</b> ${lastLog}</p>
                <p><b>${btcThermometer.label}</b></p>
                <p><b>Filtro Ingresso:</b> Score >= ${MIN_ENTRY_SCORE} | Spazio Res >= +${MIN_ROOM_TO_RESISTANCE_PCT}% | <b>Cooldown Acquisti:</b> Nessuno | <b>TP Lordo:</b> +${FIXED_TP_GROSS_PCT}% | <b>Stop:</b> ${STOP_LOSS_FAST_CUT_PCT}%</p>
                <h3>Posizioni Già Aperte (>= €${MIN_TRACKED_POSITION_EUR.toFixed(2)})</h3>
                ${renderOpenPositionsHtml()}
                <p style="margin-top:16px;"><b>Watchlist Attiva:</b> ${activeWatchlist.length > 0 ? activeWatchlist.join(', ') : 'Sincronizzazione in corso...'}</p>
            </body>
        </html>
    `);
});

app.get('/api/positions', (req, res) => {
    res.json({
        success: true,
        btcThermometer,
        positions: activePositions
    });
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

// ================= TERMOMETRO BTC (COME UN TEMPO + BOOST SPINTA) =================

async function checkBitcoinThermometer() {
    const btcSymbol = exchange.markets['BTC/EUR'] ? 'BTC/EUR' : (exchange.markets['XBT/EUR'] ? 'XBT/EUR' : null);
    if (!btcSymbol) {
        return { temp: 50, hotMomentum: false, coolingDown: false, chg15mPct: 0, label: "Termometro BTC: 50/100 (ND)" };
    }

    try {
        const [btc5m, btc15m] = await Promise.all([
            exchange.fetchOHLCV(btcSymbol, '5m', undefined, 30),
            exchange.fetchOHLCV(btcSymbol, '15m', undefined, 30)
        ]);

        if (!btc5m || btc5m.length < 22 || !btc15m || btc15m.length < 22) {
            return { temp: 50, hotMomentum: false, coolingDown: false, chg15mPct: 0, label: "Termometro BTC: 50/100 (dati brevi)" };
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
        if (chg15mPct >= 0
