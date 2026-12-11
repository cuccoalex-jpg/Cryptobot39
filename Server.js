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
let lastLog = "Bot Opportunità & Profitto avviato: Uscita dinamica (forza vs esaurimento) + Termometro BTC + Nessun cooldown acquisti.";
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

// Parametri Operativi (uscita dinamica sopra soglia utile + TP tetto + Stop Loss / Fast Cut)
const ORDER_SIZE_EUR = 10;
const MIN_PROFIT_TAKE_PCT = 1.35;      // Soglia minima da cui valuta: incassare subito o lasciar correre
const FIXED_TP_GROSS_PCT = 1.85;       // Tetto massimo di incasso automatico
const TRAILING_ARM_GROSS_PCT = 1.25;   // Attivazione trailing dinamico
const TRAILING_FLOOR_GROSS_PCT = 0.85; // Pavimento protettivo quando armato
const TRAILING_PULLBACK_PCT = 0.30;    // Ritracciamento ammesso dal picco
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
        const modeLabel = pos.exitDecision || 'MONITORAGGIO';

        return `
            <tr>
                <td style="padding:8px;border-bottom:1px solid #333;"><b>${sym}</b></td>
                <td style="padding:8px;border-bottom:1px solid #333;">${amt}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">€${Number(pos.entryPrice || 0).toFixed(6)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">€${Number(curPrice).toFixed(6)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">€${valEur.toFixed(2)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;color:${pnlColor};"><b>${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%</b></td>
                <td style="padding:8px;border-bottom:1px solid #333;">+${peakPct.toFixed(2)}%</td>
                <td style="padding:8px;border-bottom:1px solid #333;">${modeLabel}</td>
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
                    <th style="padding:8px;">Stato Uscita</th>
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
            <head><title>Cryptobot39 - Uscita Dinamica & Termometro BTC</title></head>
            <body style="font-family: Arial; padding: 20px; background: #111; color: #fff;">
                <h1>Cryptobot39 (Uscita Dinamica + Termometro BTC + Posizioni Aperte) - Stato: ${botRunning ? 'ATTIVO' : 'FERMO'}</h1>
                <p><b>Ultima attività:</b> ${lastLog}</p>
                <p><b>${btcThermometer.label}</b></p>
                <p><b>Uscita Dinamica:</b> Valuta da +${MIN_PROFIT_TAKE_PCT}% (incassa se perde forza, corre se ha spinta) | Tetto TP: +${FIXED_TP_GROSS_PCT}% | Stop: ${STOP_LOSS_FAST_CUT_PCT}%</p>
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
        return { label: "VOL_ND", scoreDelta: 0, toxic: false, ratio: 1, isGreen: true, highWick: false };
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
    const highWick = upperWickRatio >= 0.45 && ratio >= 1.3;

    if (!isGreen && ratio >= 1.2 && close < (prevCandle ? prevCandle[4] : open)) {
        return { label: `SCARICO_VOL(${ratio.toFixed(1)}x)`, scoreDelta: -1.5, toxic: true, ratio, isGreen, highWick };
    }
    if (ratio >= 2.2 && upperWickRatio >= 0.45) {
        return { label: `WICK_VOL(${ratio.toFixed(1)}x)`, scoreDelta: -0.75, toxic: false, ratio, isGreen, highWick };
    }
    if (isGreen && ratio >= 1.15) {
        return { label: `SPINTA_VOL(${ratio.toFixed(1)}x)`, scoreDelta: 1.0, toxic: false, ratio, isGreen, highWick };
    }
    if (ratio < 0.75 && isGreen) {
        return { label: `BASSO_ORDINATO(${ratio.toFixed(1)}x)`, scoreDelta: 0.25, toxic: false, ratio, isGreen, highWick };
    }
    return { label: `VOL(${ratio.toFixed(1)}x)`, scoreDelta: isGreen ? 0.4 : -0.2, toxic: false, ratio, isGreen, highWick };
}

// ================= VALUTAZIONE DINAMICA: INCASSARE SUBITO O LASCIAR CORRERE =================

async function evaluateDynamicExit(symbol, profitPercentage, peakProfitPct, currentPrice, btcThermo) {
    if (profitPercentage <= STOP_LOSS_FAST_CUT_PCT) {
        return {
            shouldClose: true,
            statusLabel: `STOP LOSS (${profitPercentage.toFixed(2)}%)`,
            reason: `STOP LOSS / FAST CUT (${STOP_LOSS_FAST_CUT_PCT}%)`,
            isEmergency: true
        };
    }

    if (profitPercentage >= FIXED_TP_GROSS_PCT) {
        return {
            shouldClose: true,
            statusLabel: `TP TETTO (+${FIXED_TP_GROSS_PCT}%)`,
            reason: `TP TETTO RAGGIUNTO (+${FIXED_TP_GROSS_PCT}%)`,
            isEmergency: false
        };
    }

    // Arma il trailing stop dinamico appena supera la soglia di attivazione
    if (peakProfitPct >= TRAILING_ARM_GROSS_PCT) {
        const trailingStopLevel = Math.max(TRAILING_FLOOR_GROSS_PCT, peakProfitPct - TRAILING_PULLBACK_PCT);
        if (profitPercentage <= trailingStopLevel) {
            return {
                shouldClose: true,
                statusLabel: `TRAILING (+${profitPercentage.toFixed(2)}%)`,
                reason: `TRAILING DINAMICO (picco +${peakProfitPct.toFixed(2)}%, soglia +${trailingStopLevel.toFixed(2)}%)`,
                isEmergency: false
            };
        }
    }

    // Sotto la soglia minima di guadagno utile non incassa per stanchezza, attende che ci arrivi
    if (profitPercentage < MIN_PROFIT_TAKE_PCT) {
        return {
            shouldClose: false,
            statusLabel: `IN ATTESA SOGLIA (+${MIN_PROFIT_TAKE_PCT}%)`,
            reason: null,
            isEmergency: false
        };
    }

    // Sopra MIN_PROFIT_TAKE_PCT: legge i grafici 5m/15m per capire se c'è ancora forza o se sta perdendo spinta
    try {
        const [ohlcv5m, ohlcv15m] = await Promise.all([
            exchange.fetchOHLCV(symbol, '5m', undefined, 30),
            exchange.fetchOHLCV(symbol, '15m', undefined, 25)
        ]);

        if (!ohlcv5m || ohlcv5m.length < 22 || !ohlcv15m || ohlcv15m.length < 22) {
            return {
                shouldClose: false,
                statusLabel: `CORRE (+${profitPercentage.toFixed(2)}%)`,
                reason: null,
                isEmergency: false
            };
        }

        const closes5m = ohlcv5m.map(c => c[4]);
        const highs5m = ohlcv5m.map(c => c[2]);
        const vols5m = ohlcv5m.map(c => c[5]);
        const closes15m = ohlcv15m.map(c => c[4]);
        const highs15m = ohlcv15m.map(c => c[2]);

        const ema9_5m = calculateEMA(closes5m, 9);
        const ema21_5m = calculateEMA(closes5m, 21);
        const sar5m = calculateParabolicSAR(ohlcv5m, 0.02, 0.2);
        const bb5m = calculateBollingerBands(closes5m, 20, 2);
        const rsi5m = calculateRSI(closes5m, 14);
        const rsi15m = calculateRSI(closes15m, 14);

        const last5m = ohlcv5m[ohlcv5m.length - 1];
        const prev5m = ohlcv5m[ohlcv5m.length - 2];
        const avgVol5m = vols5m.slice(-8, -1).reduce((a, b) => a + b, 0) / 7;
        const volCtx = interpretVolume(last5m, prev5m, avgVol5m);

        const res5m = Math.max(...highs5m.slice(-10, -1));
        const res15m = Math.max(...highs15m.slice(-10, -1));
        const nearestResPct = Math.min(
            res5m > currentPrice ? ((res5m - currentPrice) / currentPrice) * 100 : 999,
            res15m > currentPrice ? ((res15m - currentPrice) / currentPrice) * 100 : 999
        );

        let strengthPoints = 0;
        let exhaustionPoints = 0;
        const exhaustionReasons = [];

        if (ema9_5m && ema21_5m && currentPrice >= ema9_5m && ema9_5m >= ema21_5m) {
            strengthPoints += 2;
        } else if (ema9_5m && currentPrice < ema9_5m) {
            exhaustionPoints += 2;
            exhaustionReasons.push("sotto EMA9 5m");
        }

        if (sar5m && sar5m.isLong) {
            strengthPoints += 2;
        } else if (sar5m && !sar5m.isLong) {
            exhaustionPoints += 2;
            exhaustionReasons.push("SAR5m girato");
        }

        if (rsi5m >= 48 && rsi5m < 66) {
            strengthPoints += 1;
        } else if (rsi5m >= 68 || rsi15m >= 70) {
            exhaustionPoints += 2;
            exhaustionReasons.push(`RSI tirato (${rsi5m.toFixed(0)}/${rsi15m.toFixed(0)})`);
        }

        if (volCtx.isGreen && volCtx.ratio >= 1.0 && !volCtx.toxic) {
            strengthPoints += 1;
        } else if (volCtx.toxic || (!volCtx.isGreen && volCtx.ratio >= 1.1) || volCtx.highWick) {
            exhaustionPoints += 2;
            exhaustionReasons.push(volCtx.label);
        }

        if (bb5m && currentPrice >= bb5m.upper && rsi5m >= 64) {
            exhaustionPoints += 2;
            exhaustionReasons.push("respinta BB alta");
        }

        if (nearestResPct < 0.45) {
            exhaustionPoints += 2;
            exhaustionReasons.push(`res vicina (+${nearestResPct.toFixed(2)}%)`);
        } else if (nearestResPct >= 1.10) {
            strengthPoints += 1;
        }

        if (btcThermo && btcThermo.coolingDown) {
            exhaustionPoints += 1;
            exhaustionReasons.push("BTC in raffreddamento");
        } else if (btcThermo && btcThermo.hotMomentum) {
            strengthPoints += 1;
        }

        // Se c'è ancora forza netta e non siamo in esaurimento evidente, lascia correre verso il TP tetto o il trailing
        const hasStrongMomentum = strengthPoints >= exhaustionPoints + 2 && exhaustionPoints <= 1;
        if (hasStrongMomentum) {
            return {
                shouldClose: false,
                statusLabel: `FORZA ATTIVA (+${profitPercentage.toFixed(2)}%)`,
                reason: null,
                isEmergency: false
            };
        }

        // Se la spinta cala o incontra resistenza/eccesso sopra la soglia minima, incassa subito
        if (exhaustionPoints >= 2 || !hasStrongMomentum) {
            const detail = exhaustionReasons.length > 0 ? exhaustionReasons.join(", ") : "spinta in calo";
            return {
                shouldClose: true,
                statusLabel: `INCASSO DINAMICO (+${profitPercentage.toFixed(2)}%)`,
                reason: `INCASSO DINAMICO sopra soglia (+${profitPercentage.toFixed(2)}%): ${detail}`,
                isEmergency: false
            };
        }

        return {
            shouldClose: false,
            statusLabel: `CORRE (+${profitPercentage.toFixed(2)}%)`,
            reason: null,
            isEmergency: false
        };
    } catch (e) {
        return {
            shouldClose: false,
            statusLabel: `CORRE (+${profitPercentage.toFixed(2)}%)`,
            reason: null,
            isEmergency: false
        };
    }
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
        if (ema9_15m) temp += price >= ema9_15m ? 5 : -6;
        if (sar5m) temp += sar5m.isLong ? 6 : -8;
        if (rsi5m >= 58 && rsi5m <= 74) temp += 4;
        else if (rsi5m <= 36) temp -= 8;

        if (twoGreen5m) temp += 4;
        if (twoRed5m) temp -= 6;

        temp = Math.max(0, Math.min(100, Math.round(temp)));

        const hotMomentum = temp >= 62 || chg15mPct >= 0.15;
        const coolingDown = temp <= 35 || twoRed5m;

        let stato = "NEUTRO";
        if (temp >= 65) stato = "CALDO / IN SPINTA";
        else if (temp >= 55) stato = "TIEPIDO / POSITIVO";
        else if (temp <= 35) stato = "FREDDO / IN CALO";
        else if (temp <= 45) stato = "DEBOLE";

        const label = `Termometro BTC: ${temp}/100 (${stato} | 15m ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}%)`;

        return {
            temp,
            hotMomentum,
            coolingDown,
            chg15mPct,
            chg30mPct,
            label
        };
    } catch (e) {
        return { temp: 50, hotMomentum: false, coolingDown: false, chg15mPct: 0, label: "Termometro BTC: 50/100 (ND)" };
    }
}

// ================= VALUTAZIONE SETUP TECNICO (OPPORTUNITÀ REALE & SPAZIO DI PROFITTO) =================

function evaluateAssetOpportunity(ohlcv5m, ohlcv15m, ohlcv30m, btcThermo) {
    if (!ohlcv5m || ohlcv5m.length < 25 || !ohlcv15m || ohlcv15m.length < 25 || !ohlcv30m || ohlcv30m.length < 20) {
        return { valid: false, score: 0, reason: "Dati insufficienti" };
    }

    const closes5m = ohlcv5m.map(c => c[4]);
    const lows5m = ohlcv5m.map(c => c[3]);
    const highs5m = ohlcv5m.map(c => c[2]);
    const vols5m = ohlcv5m.map(c => c[5]);

    const closes15m = ohlcv15m.map(c => c[4]);
    const lows15m = ohlcv15m.map(c => c[3]);
    const highs15m = ohlcv15m.map(c => c[2]);

    const lows30m = ohlcv30m.map(c => c[3]);
    const highs30m = ohlcv30m.map(c => c[2]);

    const currentPrice = closes5m[closes5m.length - 1];
    const prevClose5m = closes5m[closes5m.length - 2];
    const last5m = ohlcv5m[ohlcv5m.length - 1];
    const isRebounding5m = currentPrice >= prevClose5m && last5m[4] >= last5m[1] * 0.998;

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

    if (rsi5m >= RSI_OVERBOUGHT_BLOCK_5M || rsi15m >= RSI_OVERBOUGHT_BLOCK_15M) {
        return {
            valid: false,
            score: 0,
            reason: `Ipercomprato (RSI5m ${rsi5m.toFixed(0)}, RSI15m ${rsi15m.toFixed(0)})`
        };
    }

    const avgVol5m = vols5m.slice(-8, -1).reduce((a, b) => a + b, 0) / 7;
    const volCtx = interpretVolume(last5m, ohlcv5m[ohlcv5m.length - 2], avgVol5m);
    if (volCtx.toxic) {
        return { valid: false, score: -2, reason: volCtx.label };
    }

    const sup5m = Math.min(...lows5m.slice(-16, -1));
    const sup15m = Math.min(...lows15m.slice(-16, -1));
    const sup30m = Math.min(...lows30m.slice(-16, -1));

    const res5m = Math.max(...highs5m.slice(-12, -1));
    const res15m = Math.max(...highs15m.slice(-12, -1));
    const res30m = Math.max(...highs30m.slice(-12));

    const room5m = res5m > currentPrice ? ((res5m - currentPrice) / currentPrice) * 100 : 999;
    const room15m = res15m > currentPrice ? ((res15m - currentPrice) / currentPrice) * 100 : 999;
    const room30m = res30m > currentPrice ? ((res30m - currentPrice) / currentPrice) * 100 : 999;
    const nearestResPct = Math.min(room5m, room15m, room30m);

    if (nearestResPct < MIN_ROOM_TO_RESISTANCE_PCT) {
        return {
            valid: false,
            score: 0,
            reason: `Spazio profitto scarso (res a +${nearestResPct.toFixed(2)}% < +${MIN_ROOM_TO_RESISTANCE_PCT}%)`
        };
    }

    let score = 0;
    const reasons = [];

    if (btcThermo && btcThermo.hotMomentum) {
        score += 0.85;
        reasons.push(`Boost BTC ${btcThermo.temp}/100`);
    }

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

    if (bb5m && currentPrice <= bb5m.middle && currentPrice >= bb5m.lower * 0.995 && isRebounding5m) {
        score += 1.4;
        reasons.push("Rimbalzo BB bassa/media 5m");
    } else if (bb5m && currentPrice > bb5m.middle && currentPrice < bb5m.upper && currentPrice >= prevClose5m) {
        score += 0.75;
        reasons.push("BB 5m spinta");
    }
    if (bb15m && currentPrice >= bb15m.lower * 0.995 && currentPrice <= bb15m.upper) {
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

    if (rsi5m <= RSI_OVERSOLD_STRONG) {
        if (isRebounding5m) {
            score += 2.2;
            reasons.push(`RIMBALZO IPERVENDUTO RSI5m ${rsi5m.toFixed(0)}`);
        } else {
            score -= 0.5;
            reasons.push(`Ipervenduto in calo RSI5m ${rsi5m.toFixed(0)}`);
        }
    } else if (rsi5m <= RSI_OVERSOLD_SOFT) {
        if (isRebounding5m) {
            score += 1.5;
            reasons.push(`Rimbalzo zona bassa RSI5m ${rsi5m.toFixed(0)}`);
        } else {
            score += 0.3;
            reasons.push(`Zona bassa RSI5m ${rsi5m.toFixed(0)}`);
        }
    } else if (rsi5m > RSI_OVERSOLD_SOFT && rsi5m < RSI_OVERBOUGHT_WARN) {
        score += 1.0;
        reasons.push(`RSI5m ${rsi5m.toFixed(0)}`);
    } else if (rsi5m >= RSI_OVERBOUGHT_WARN) {
        score -= 2.2;
        reasons.push(`Quasi ipercomprato RSI5m ${rsi5m.toFixed(0)}`);
    }

    if (rsi15m <= RSI_OVERSOLD_SOFT && isRebounding5m) {
        score += 0.6;
        reasons.push(`RSI15m rimbalzo ${rsi15m.toFixed(0)}`);
    } else if (rsi15m >= 66) {
        score -= 1.2;
        reasons.push(`RSI15m alto ${rsi15m.toFixed(0)}`);
    }

    if (bb5m && currentPrice > bb5m.upper && rsi5m >= RSI_OVERBOUGHT_WARN) {
        score -= 1.5;
        reasons.push("Sopra BB alta in eccesso");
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

    if (nearestResPct >= FIXED_TP_GROSS_PCT) {
        score += 0.75;
        reasons.push(`Spazio ampia res +${nearestResPct.toFixed(1)}%`);
    }

    const valid = isRebounding5m && score >= MIN_ENTRY_SCORE;
    return {
        valid,
        score,
        reason: reasons.join(" + ")
    };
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

        const spreadPct = ((bestAsk - bestBid) / ((bestBid + bestAsk) / 2)) * 100;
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

        return { ok: true, bestBid, bestAsk, spreadPct, depthEur, reason: `Book OK (spread ${spreadPct.toFixed(2)}%, prof €${depthEur.toFixed(0)})` };
    } catch (e) {
        return { ok: false, reason: `Errore book: ${e.message}` };
    }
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

                btcThermometer = await checkBitcoinThermometer();

                const balance = await exchange.fetchBalance();
                let eurBalance = balance.free['EUR'] || balance.free['ZEUR'] || 0;
                console.log(`[${now}] Saldo EUR: €${eurBalance.toFixed(2)} | Watchlist: ${activeWatchlist.length} coppie | ${btcThermometer.label}`);

                const totalBalances = balance.total || {};

                const assetKeys = Object.keys(totalBalances).filter(rawCurrency => {
                    if (isExcludedAsset(rawCurrency)) return false;
                    const amt = totalBalances[rawCurrency] || 0;
                    if (amt <= MIN_COIN_AMOUNT_FLOOR) return false;
                    return !isExcludedAsset(normalizeAssetCode(rawCurrency));
                });

                const trackedSymbolsSet = new Set();
                const openSummaryList = [];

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
                        }

                        const profitPercentage = ((currentPrice - entryPrice) / entryPrice) * 100;
                        if (profitPercentage > peakProfitPct) {
                            peakProfitPct = profitPercentage;
                        }

                        const exitEval = await evaluateDynamicExit(symbol, profitPercentage, peakProfitPct, currentPrice, btcThermometer);

                        activePositions[symbol] = {
                            entryPrice,
                            currentPrice,
                            amount: freeCoinAmount,
                            pnlPct: profitPercentage,
                            peakProfitPct,
                            exitDecision: exitEval.statusLabel,
                            time: entryTime
                        };

                        const posEur = freeCoinAmount * currentPrice;
                        const minutesOpen = (Date.now() - entryTime) / (1000 * 60);
                        openSummaryList.push(`${symbol} (€${posEur.toFixed(2)}, ${profitPercentage >= 0 ? '+' : ''}${profitPercentage.toFixed(2)}%, ${exitEval.statusLabel})`);

                        console.log(`[Posizione Aperta] ${symbol} | Qta: ${freeCoinAmount} | Carico: €${entryPrice.toFixed(6)} | Attuale: €${currentPrice.toFixed(6)} | Valore: €${posEur.toFixed(2)} | PnL: ${profitPercentage >= 0 ? '+' : ''}${profitPercentage.toFixed(2)}% | Picco: +${peakProfitPct.toFixed(2)}% | Stato: ${exitEval.statusLabel} | Aperta: ${minutesOpen.toFixed(0)}m`);

                        if (exitEval.shouldClose) {
                            const sellBook = await evaluateOrderBookForExecution(symbol, 'sell');
                            if (!sellBook.ok && !exitEval.isEmergency) {
                                console.log(`[BOOK VENDITA IN ATTESA] ${symbol}: ${sellBook.reason}. Rimando chiusura.`);
                                continue;
                            }

                            const sellAmount = Number(exchange.amountToPrecision(symbol, freeCoinAmount));
                            console.log(`[VENDITA IMMEDIATA] ${exitEval.reason} su ${symbol} (PnL: ${profitPercentage.toFixed(2)}%)...`);
                            const sellRes = await exchange.createMarketSellOrder(symbol, sellAmount > 0 ? sellAmount : freeCoinAmount);
                            console.log(`[VENDITA OK] ${symbol} chiusa! ID:`, sellRes.id);
                            lastLog = `Chiuso ${symbol} (${exitEval.reason}) - PnL: ${profitPercentage.toFixed(2)}%`;

                            delete activePositions[symbol];
                            if (exitEval.isEmergency) {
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

                if (openSummaryList.length > 0) {
                    console.log(`[Riepilogo Posizioni Aperte]: ${openSummaryList.join(' | ')}`);
                } else {
                    console.log(`[Riepilogo Posizioni Aperte]: Nessuna`);
                }

                // 2. SCANNER OPPORTUNITÀ SOLO SULLA TUA WATCHLIST (COMPRA SUBITO SENZA COOLDOWN TRA ACQUISTI)
                for (const symbol of activeWatchlist) {
                    try {
                        if (eurBalance < 5) break;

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

                        const setup = evaluateAssetOpportunity(ohlcv5m, ohlcv15m, ohlcv30m, btcThermometer);
                        if (!setup.valid) continue;

                        const bookEval = await evaluateOrderBookForExecution(symbol, 'buy');
                        if (!bookEval.ok) {
                            console.log(`[Book Filtro Buy] ${symbol} saltato: ${bookEval.reason}`);
                            continue;
                        }

                        let targetInvestmentSize = ORDER_SIZE_EUR;
                        if (eurBalance < targetInvestmentSize) targetInvestmentSize = eurBalance;

                        if (eurBalance >= ORDER_SIZE_EUR || eurBalance >= 5) {
                            const refPrice = bookEval.bestAsk > 0 ? bookEval.bestAsk : currentPrice;
                            const rawAmount = targetInvestmentSize / refPrice;
                            const formattedAmount = Number(exchange.amountToPrecision(symbol, rawAmount));

                            if (!formattedAmount || formattedAmount <= 0) continue;

                            console.log(`[Buy Immediato] Mercato ~€${targetInvestmentSize} su ${symbol} (Score ${setup.score.toFixed(1)}) | ${setup.reason} | ${bookEval.reason}...`);

                            try {
                                const buyOrder = await exchange.createMarketBuyOrder(symbol, formattedAmount);
                                const execPrice = (typeof buyOrder?.average === 'number' && buyOrder.average > 0)
                                    ? buyOrder.average
                                    : refPrice;
                                const execAmount = (typeof buyOrder?.filled === 'number' && buyOrder.filled > 0)
                                    ? buyOrder.filled
                                    : formattedAmount;
                                const spentEur = execAmount * execPrice;

                                activePositions[symbol] = {
                                    entryPrice: execPrice,
                                    currentPrice: execPrice,
                                    amount: execAmount,
                                    pnlPct: 0,
                                    peakProfitPct: 0,
                                    exitDecision: 'IN ATTESA SOGLIA',
                                    time: Date.now()
                                };
                                totalBalances[baseCurrency] = (totalBalances[baseCurrency] || 0) + execAmount;
                                eurBalance = Math.max(0, eurBalance - spentEur);

                                console.log(`[BUY MARKET OK] Acquistati ~€${spentEur.toFixed(2)} di ${symbol} @ €${execPrice} | ${setup.reason}`);
                                lastLog = `Acquistati ~€${spentEur.toFixed(2)} di ${symbol} (Market)`;
                                await new Promise(resolve => setTimeout(resolve, 2000));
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
    console.log(`Server Opportunità & Profitto + Uscita Dinamica + Termometro BTC in ascolto sulla porta ${PORT}`);
    setTimeout(() => {
        runBotLoop();
    }, 3000);
});
