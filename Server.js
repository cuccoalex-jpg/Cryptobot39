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
let lastLog = "Bot Kraken avviato: ordini LIMIT aggressivi, uso intero saldo EUR, valori lordi, BTC, incasso utile e rimbalzo.";
let scannedSymbolsCount = 0;
let activeMoversCount = 0;

let marketContext = {
    regime: 'LATERALE', // 'FAVOREVOLE' | 'LATERALE' | 'SFAVOREVOLE'
    canBuy: false,
    baseGrossTpPct: 1.45,
    btcChg1hGrossPct: 0,
    btcChg3hGrossPct: 0,
    btcTrendOk: false,
    label: "MERCATO: IN ANALISI"
};

let activePositions = {};
let stoppedSymbolsCooldown = {};
let blockedBuySymbols = {}; // Coppie che non fanno comprare: { [symbol]: timestampScadenza }

// Escludiamo BTC, ETH, EUR e stablecoin; le altcoin vengono scelte dinamicamente su Kraken
const excludedAssets = new Set([
    'BTC', 'XBT', 'XXBT',
    'ETH', 'XETH',
    'EUR', 'ZEUR', 'USDC', 'EURC', 'USDT', 'DAI', 'PYUSD', 'KFEE', 'ZUSD'
]);

// Parametri operativi (TUTTE LE PERCENTUALI SONO LORDE)
const MIN_EUR_RESERVE = 0.02;            // Riserva minima tecnica per arrotondamenti
const LIMIT_BUY_SLIPPAGE_PCT = 0.10;     // Prezzo limit leggermente sopra bestAsk per esecuzione rapida
const HARD_STOP_LOSS_GROSS_PCT = -1.45;  // Stop loss lordo massimo di protezione
const DEFAULT_GROSS_TP_PCT = 1.45;       // TP lordo base di riferimento
const MIN_LOCK_PROFIT_GROSS_PCT = 0.65;  // Utile lordo minimo per incassare quando rallenta/BTC frena
const MAX_ALLOWED_SPREAD_PCT = 1.20;
const MIN_BOOK_DEPTH_EUR = 30;
const MIN_TRACKED_POSITION_EUR = 0.50;
const MIN_COIN_AMOUNT_FLOOR = 0.0005;
const SYMBOL_STOP_COOLDOWN_MS = 15 * 60 * 1000;
const UNBUYABLE_SYMBOL_COOLDOWN_MS = 60 * 60 * 1000; // 1 ora di esclusione automatica se non fa comprare

// Screening coppie EUR in movimento
const TOP_MOVERS_TO_ANALYZE = 40;
const MIN_RECENT_RANGE_PCT = 0.50;
const MIN_QUOTE_VOLUME_EUR = 800;

function isSymbolBlockedForBuy(symbol) {
    const exp = blockedBuySymbols[symbol];
    if (!exp) return false;
    if (Date.now() >= exp) {
        delete blockedBuySymbols[symbol];
        return false;
    }
    return true;
}

function blockSymbolForBuy(symbol, reason) {
    blockedBuySymbols[symbol] = Date.now() + UNBUYABLE_SYMBOL_COOLDOWN_MS;
    console.log(`[ESCLUSA BUY 60m] ${symbol}: ${reason}`);
}

function renderOpenPositionsHtml() {
    const entries = Object.entries(activePositions);
    if (entries.length === 0) {
        return `<p>Nessuna posizione aperta sopra EUR ${MIN_TRACKED_POSITION_EUR.toFixed(2)}.</p>`;
    }

    const rows = entries.map(([sym, pos]) => {
        const curPrice = pos.currentPrice || pos.entryPrice || 0;
        const amt = pos.amount || 0;
        const valEur = amt * curPrice;
        const pnlGrossPct = typeof pos.pnlGrossPct === 'number'
            ? pos.pnlGrossPct
            : (pos.entryPrice > 0 ? ((curPrice - pos.entryPrice) / pos.entryPrice) * 100 : 0);
        const peakGrossPct = typeof pos.peakGrossPct === 'number' ? pos.peakGrossPct : 0;
        const tpGross = typeof pos.targetGrossTpPct === 'number' ? pos.targetGrossTpPct : DEFAULT_GROSS_TP_PCT;
        const mins = pos.time ? Math.floor((Date.now() - pos.time) / 60000) : 0;
        const pnlColor = pnlGrossPct >= 0 ? '#4ade80' : '#f87171';

        return `
            <tr>
                <td style="padding:8px;border-bottom:1px solid #333;"><b>${sym}</b></td>
                <td style="padding:8px;border-bottom:1px solid #333;">${amt}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">EUR ${Number(pos.entryPrice || 0).toFixed(6)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">EUR ${Number(curPrice).toFixed(6)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">EUR ${valEur.toFixed(2)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;color:${pnlColor};"><b>${pnlGrossPct >= 0 ? '+' : ''}${pnlGrossPct.toFixed(2)}% lordo</b></td>
                <td style="padding:8px;border-bottom:1px solid #333;">+${peakGrossPct.toFixed(2)}% lordo</td>
                <td style="padding:8px;border-bottom:1px solid #333;">TP +${tpGross.toFixed(2)}% lordo</td>
                <td style="padding:8px;border-bottom:1px solid #333;">${pos.exitDecision || 'MONITORAGGIO'}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">${mins}m</td>
            </tr>
        `;
    }).join('');

    return `
        <table style="width:100%;border-collapse:collapse;margin-top:10px;background:#1a1a1a;">
            <thead>
                <tr style="background:#242424;text-align:left;">
                    <th style="padding:8px;">Coppia</th>
                    <th style="padding:8px;">Quantita</th>
                    <th style="padding:8px;">Carico</th>
                    <th style="padding:8px;">Attuale</th>
                    <th style="padding:8px;">Valore EUR</th>
                    <th style="padding:8px;">PnL Lordo %</th>
                    <th style="padding:8px;">Picco Lordo %</th>
                    <th style="padding:8px;">TP Lordo</th>
                    <th style="padding:8px;">Stato / Rimbalzo</th>
                    <th style="padding:8px;">Aperta</th>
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

    const excludedList = Object.keys(blockedBuySymbols).filter(s => isSymbolBlockedForBuy(s));

    res.send(`
        <html>
            <head><title>Cryptobot39 - Ordini LIMIT, Saldo Totale & Gestione Lorda</title></head>
            <body style="font-family: Arial; padding: 20px; background: #111; color: #fff;">
                <h1>Cryptobot39 (Ordini LIMIT + Intero Saldo EUR + Valori Lordi + BTC + Rimbalzo) - ${botRunning ? 'ATTIVO' : 'FERMO'}</h1>
                <p style="font-size:18px;color:${color};"><b>${marketContext.label}</b></p>
                <p><b>Ultima attivita:</b> ${lastLog}</p>
                <p><b>Regime:</b> ${marketContext.regime} | <b>Acquisti LIMIT:</b> ${marketContext.canBuy ? 'ATTIVI' : 'BLOCCATI'} | <b>TP Base Lordo:</b> +${marketContext.baseGrossTpPct.toFixed(2)}% | <b>Stop Lordo:</b> ${HARD_STOP_LOSS_GROSS_PCT.toFixed(2)}% | <b>Movers:</b> ${activeMoversCount}/${scannedSymbolsCount}</p>
                <p><b>Coppie escluse temporaneamente:</b> ${excludedList.length > 0 ? excludedList.join(', ') : 'Nessuna'}</p>
                <h3>Posizioni Aperte (>= EUR ${MIN_TRACKED_POSITION_EUR.toFixed(2)})</h3>
                ${renderOpenPositionsHtml()}
            </body>
        </html>
    `);
});

app.get('/api/positions', (req, res) => {
    res.json({ success: true, marketContext, positions: activePositions, blockedBuySymbols });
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
    return {
        diff: cur - prev,
        pct: ((cur - prev) / prev) * 100
    };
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
    const prevMacdLine = series.length >= 2 ? series[series.length - 2] : macdLine;
    const signalLine = calculateEMA(series, signalPeriod);
    const prevSlice = series.slice(0, -1);
    const prevSignalLine = prevSlice.length >= signalPeriod ? calculateEMA(prevSlice, signalPeriod) : signalLine;

    const hist = signalLine !== null ? macdLine - signalLine : 0;
    const prevHist = prevSignalLine !== null ? prevMacdLine - prevSignalLine : 0;

    return {
        macdLine,
        signalLine,
        hist,
        bullishCross: prevHist <= 0 && hist > 0,
        isBullish: hist > 0 || macdLine > (signalLine || 0)
    };
}

function calculateBollingerAndATR(ohlcv, period = 20, mult = 2) {
    if (!ohlcv || ohlcv.length < period) return null;
    const closes = ohlcv.map(c => c[4]);
    const sma = calculateSMA(closes, period);
    if (!sma) return null;

    const slice = closes.slice(-period);
    const variance = slice.reduce((acc, v) => acc + Math.pow(v - sma, 2), 0) / period;
    const stdDev = Math.sqrt(variance);

    const upperBand = sma + mult * stdDev;
    const lowerBand = sma - mult * stdDev;
    const bandwidthPct = sma > 0 ? ((upperBand - lowerBand) / sma) * 100 : 0;

    let trSum = 0;
    let trCount = 0;
    for (let i = Math.max(1, ohlcv.length - period); i < ohlcv.length; i++) {
        const high = ohlcv[i][2];
        const low = ohlcv[i][3];
        const prevClose = ohlcv[i - 1][4];
        const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
        trSum += tr;
        trCount++;
    }
    const atr = trCount > 0 ? trSum / trCount : stdDev;
    const curClose = closes[closes.length - 1];
    const atrPct = curClose > 0 ? (atr / curClose) * 100 : 0;

    return { sma, upperBand, lowerBand, bandwidthPct, atr, atrPct };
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
                isLong = false;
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
    return { sar, isLong };
}

// Fibonacci usato SOLO come riferimento per leggere come sta andando il trend
function getFibonacciTrendReference(ohlcv, lookback = 36) {
    if (!ohlcv || ohlcv.length < 8) return { trendState: 'ND', positionRatio: 0.5, upsidePct: 1.5 };
    const slice = ohlcv.slice(-Math.min(lookback, ohlcv.length));
    const highs = slice.map(c => c[2]).filter(v => typeof v === 'number' && v > 0);
    const lows = slice.map(c => c[3]).filter(v => typeof v === 'number' && v > 0);
    if (highs.length === 0 || lows.length === 0) return { trendState: 'ND', positionRatio: 0.5, upsidePct: 1.5 };

    const rangeHigh = Math.max(...highs);
    const rangeLow = Math.min(...lows);
    const span = rangeHigh - rangeLow;
    if (span <= 0) return { trendState: 'FLAT_RANGE', positionRatio: 0.5, upsidePct: 1.5 };

    const curPrice = slice[slice.length - 1][4];
    const positionRatio = (curPrice - rangeLow) / span;
    const upsidePct = rangeHigh > curPrice ? ((rangeHigh - curPrice) / curPrice) * 100 : 0;

    let trendState = 'MID_RANGE_FIB';
    if (positionRatio >= 0.786) trendState = 'HIGH_BREAK_FIB';
    else if (positionRatio >= 0.618) trendState = 'UPPER_FIB_0.618';
    else if (positionRatio >= 0.382) trendState = 'MID_FIB_0.382-0.618';
    else trendState = 'LOWER_FIB_BASE';

    return {
        rangeHigh,
        rangeLow,
        fib0382: rangeHigh - span * 0.382,
        fib0500: rangeHigh - span * 0.500,
        fib0618: rangeHigh - span * 0.618,
        positionRatio,
        upsidePct,
        trendState
    };
}

// ================= SCREENING VELOCE DELLE COPPIE IN MOVIMENTO =================

function selectActiveMoversFromTickers(allEurAltSymbols, tickersMap) {
    const movers = [];

    for (const symbol of allEurAltSymbols) {
        if (stoppedSymbolsCooldown[symbol] && Date.now() < stoppedSymbolsCooldown[symbol]) continue;
        if (isSymbolBlockedForBuy(symbol)) continue;
        const t = tickersMap ? tickersMap[symbol] : null;
        if (!t) continue;

        const last = typeof t.last === 'number' && t.last > 0 ? t.last : null;
        const high = typeof t.high === 'number' && t.high > 0 ? t.high : last;
        const low = typeof t.low === 'number' && t.low > 0 ? t.low : last;
        const pct = typeof t.percentage === 'number' ? Math.abs(t.percentage) : 0;

        let quoteVol = typeof t.quoteVolume === 'number' && t.quoteVolume > 0 ? t.quoteVolume : 0;
        if (quoteVol <= 0 && typeof t.baseVolume === 'number' && t.baseVolume > 0 && last) {
            quoteVol = t.baseVolume * last;
        }

        const rangePct = (high && low && low > 0) ? ((high - low) / low) * 100 : pct;
        const activityScore = rangePct * 1.4 + pct * 1.3 + Math.min(4, quoteVol / 3500);

        if (quoteVol >= MIN_QUOTE_VOLUME_EUR && (rangePct >= MIN_RECENT_RANGE_PCT || pct >= MIN_RECENT_RANGE_PCT)) {
            movers.push({ symbol, activityScore, rangePct, quoteVol });
        }
    }

    movers.sort((a, b) => b.activityScore - a.activityScore);
    return movers.slice(0, TOP_MOVERS_TO_ANALYZE).map(m => m.symbol);
}

// ================= REGIME DI MERCATO (BITCOIN) =================

async function evaluateMarketRegime() {
    const btcSymbol = exchange.markets['BTC/EUR'] ? 'BTC/EUR' : (exchange.markets['XBT/EUR'] ? 'XBT/EUR' : null);
    if (!btcSymbol) {
        return {
            regime: 'LATERALE',
            canBuy: true,
            baseGrossTpPct: DEFAULT_GROSS_TP_PCT,
            btcChg1hGrossPct: 0,
            btcChg3hGrossPct: 0,
            btcTrendOk: true,
            label: "MERCATO LATERALE (BTC ND) -> TP LORDO AUTONOMO"
        };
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

        if (chg1hGrossPct <= -0.80 || chg3hGrossPct <= -1.50) {
            return {
                regime: 'SFAVOREVOLE',
                canBuy: false,
                baseGrossTpPct: 1.45,
                btcChg1hGrossPct: chg1hGrossPct,
                btcChg3hGrossPct: chg3hGrossPct,
                btcTrendOk: false,
                label: `BTC SFAVOREVOLE (1h ${chg1hGrossPct.toFixed(2)}% | 3h ${chg3hGrossPct.toFixed(2)}%) -> NO BUY, INCASSO UTILI / VALUTO RIMBALZO`
            };
        }

        if (chg1hGrossPct >= 0.30 && chg3hGrossPct >= 0.35) {
            return {
                regime: 'FAVOREVOLE',
                canBuy: true,
                baseGrossTpPct: 2.40,
                btcChg1hGrossPct: chg1hGrossPct,
                btcChg3hGrossPct: chg3hGrossPct,
                btcTrendOk: true,
                label: `BTC FAVOREVOLE (1h +${chg1hGrossPct.toFixed(2)}% | 3h +${chg3hGrossPct.toFixed(2)}%) -> BUY LIMIT ATTIVI, TP LORDO AMPIO`
            };
        }

        return {
            regime: 'LATERALE',
            canBuy: true,
            baseGrossTpPct: 1.45,
            btcChg1hGrossPct: chg1hGrossPct,
            btcChg3hGrossPct: chg3hGrossPct,
            btcTrendOk,
            label: `BTC LATERALE (1h ${chg1hGrossPct >= 0 ? '+' : ''}${chg1hGrossPct.toFixed(2)}% | 3h ${chg3hGrossPct >= 0 ? '+' : ''}${chg3hGrossPct.toFixed(2)}%) -> BUY LIMIT ATTIVI, TP LORDO AUTONOMO`
        };
    } catch (e) {
        return {
            regime: 'LATERALE',
            canBuy: true,
            baseGrossTpPct: DEFAULT_GROSS_TP_PCT,
            btcChg1hGrossPct: 0,
            btcChg3hGrossPct: 0,
            btcTrendOk: true,
            label: "BTC LATERALE (fallback) -> TP LORDO AUTONOMO"
        };
    }
}

// ================= VALUTAZIONE RIMBALZO SU POSIZIONE IN CALO =================

async function evaluateBouncePotentialOnDip(symbol) {
    try {
        const [ohlcv5m, ohlcv15m] = await Promise.all([
            exchange.fetchOHLCV(symbol, '5m', undefined, 30),
            exchange.fetchOHLCV(symbol, '15m', undefined, 20)
        ]);
        if (!ohlcv5m || ohlcv5m.length < 16) {
            return { canBounce: false, reason: "Dati rimbalzo insufficienti" };
        }

        const closes5m = ohlcv5m.map(c => c[4]);
        const curPrice = closes5m[closes5m.length - 1];
        const prevClose = closes5m[closes5m.length - 2];
        const mom3 = calculateMomentum(closes5m, 3);
        const ema14 = calculateEMA(closes5m, 14);
        const ema25 = calculateEMA(closes5m, 25);
        const sar5m = calculateParabolicSAR(ohlcv5m, 0.02, 0.2);
        const rsi5m = calculateRSI(closes5m, 14);

        const recoveringNow = curPrice >= prevClose * 0.999 || mom3.pct >= -0.15;
        const structureAlive =
            (sar5m && sar5m.isLong) ||
            (ema25 && curPrice >= ema25 * 0.992) ||
            (ema14 && curPrice >= ema14 * 0.992) ||
            (rsi5m <= 42 && recoveringNow);

        if (structureAlive && recoveringNow && rsi5m < 75) {
            return {
                canBounce: true,
                reason: `RIMBALZO POSSIBILE (RSI ${rsi5m.toFixed(0)}, Mom3 ${mom3.pct >= 0 ? '+' : ''}${mom3.pct.toFixed(2)}%, SAR ${sar5m?.isLong ? 'UP' : 'DN'})`
            };
        }

        return {
            canBounce: false,
            reason: `RIMBALZO DEBOLE (RSI ${rsi5m.toFixed(0)}, Mom3 ${mom3.pct >= 0 ? '+' : ''}${mom3.pct.toFixed(2)}%)`
        };
    } catch (e) {
        return { canBounce: false, reason: "Errore check rimbalzo" };
    }
}

// ================= ANALISI INDICATORI + TP LORDO DECISO DAL BOT =================

function analyzeAltcoinIndicatorsAndTp(ohlcv5m, ohlcv15m, regime, baseGrossTpPct) {
    if (!ohlcv5m || ohlcv5m.length < 26 || !ohlcv15m || ohlcv15m.length < 15) {
        return { valid: false, score: 0, targetGrossTpPct: baseGrossTpPct, reason: "Dati insufficienti" };
    }

    const closes5m = ohlcv5m.map(c => c[4]);
    const vols5m = ohlcv5m.map(c => c[5] || 0);
    const closes15m = ohlcv15m.map(c => c[4]);

    const curPrice = closes5m[closes5m.length - 1];
    if (!curPrice || curPrice <= 0) return { valid: false, score: 0, targetGrossTpPct: baseGrossTpPct, reason: "Prezzo non valido" };

    // Fibonacci solo come riferimento per leggere come sta andando il trend
    const fibRef = getFibonacciTrendReference(ohlcv15m, 32);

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
    const bbAtr = calculateBollingerAndATR(ohlcv5m, 20, 2);

    const avgVol = vols5m.slice(-10, -1).reduce((a, b) => a + b, 0) / 9;
    const curVol = vols5m[vols5m.length - 1] || 0;
    const volRatio = avgVol > 0 ? curVol / avgVol : 1;

    let bullSignals = 0;
    let score = 0;

    if (ema7 && ema14 && ema7 > ema14) { bullSignals++; score += 2.0; }
    if (ema25 && curPrice >= ema25) { bullSignals++; score += 1.25; }
    if (sma10 && sma20 && sma10 > sma20) { bullSignals++; score += 1.5; }
    if (ema14_15m && curPrice >= ema14_15m) { bullSignals++; score += 1.25; }
    if (sar5m && sar5m.isLong) { bullSignals++; score += 2.0; }
    if (mom10.pct > 0.15) { bullSignals++; score += Math.min(3.0, mom10.pct * 1.5); }
    if (mom5.pct > 0.10) { bullSignals++; score += Math.min(2.0, mom5.pct * 2.0); }
    if (macd && (macd.isBullish || macd.bullishCross)) { bullSignals++; score += macd.bullishCross ? 2.2 : 1.4; }
    if (rsi14 >= 42 && rsi14 <= 72) { bullSignals++; score += 1.2; }
    if (volRatio >= 1.15) { bullSignals++; score += Math.min(2.5, volRatio * 1.1); }

    const minSignalsRequired = regime === 'FAVOREVOLE' ? 4 : 5;
    if (bullSignals < minSignalsRequired || rsi14 > 76) {
        return {
            valid: false,
            score: 0,
            targetGrossTpPct: baseGrossTpPct,
            reason: `Segnali ${bullSignals}/${minSignalsRequired} | RSI ${rsi14.toFixed(0)}`
        };
    }

    // Il bot decide autonomamente il Take Profit LORDO in base a regime, momentum, ATR e riferimento Fib
    let decidedGrossTp = Math.max(DEFAULT_GROSS_TP_PCT, baseGrossTpPct);
    if (bbAtr && bbAtr.atrPct > 0) {
        decidedGrossTp = decidedGrossTp * 0.60 + bbAtr.atrPct * 1.75;
    }
    if (mom10.pct > 0.90) decidedGrossTp += 0.55;
    else if (mom10.pct > 0.40) decidedGrossTp += 0.25;

    if (fibRef.trendState === 'HIGH_BREAK_FIB' && regime === 'FAVOREVOLE') {
        decidedGrossTp += 0.65;
    } else if (fibRef.trendState === 'MID_FIB_0.382-0.618' && regime === 'LATERALE') {
        decidedGrossTp = Math.min(decidedGrossTp, 1.65);
    }

    const minTpFloor = regime === 'FAVOREVOLE' ? 1.45 : 1.25;
    const maxTpCap = regime === 'FAVOREVOLE' ? 4.20 : 2.30;
    decidedGrossTp = Math.max(minTpFloor, Math.min(maxTpCap, Number(decidedGrossTp.toFixed(2))));

    return {
        valid: true,
        score,
        targetGrossTpPct: decidedGrossTp,
        reason: `Segnali ${bullSignals} | Mom10 ${mom10.pct >= 0 ? '+' : ''}${mom10.pct.toFixed(2)}% | RSI ${rsi14.toFixed(0)} | FibRef:${fibRef.trendState} | TP Lordo +${decidedGrossTp.toFixed(2)}%`
    };
}

// ================= ORDER BOOK =================

async function evaluateOrderBook(symbol, side = 'buy') {
    try {
        const book = await exchange.fetchOrderBook(symbol, 15);
        const bids = Array.isArray(book?.bids) ? book.bids : [];
        const asks = Array.isArray(book?.asks) ? book.asks : [];

        if (bids.length === 0 || asks.length === 0) return { ok: false, reason: "Book vuoto" };

        const bestBid = bids[0][0];
        const bestAsk = asks[0][0];
        if (!bestBid || !bestAsk || bestBid <= 0 || bestAsk <= 0 || bestAsk < bestBid) {
            return { ok: false, reason: "Bid/Ask non validi" };
        }

        const spreadPct = ((bestAsk - bestBid) / ((bestBid + bestAsk) / 2)) * 100;
        if (spreadPct > MAX_ALLOWED_SPREAD_PCT) {
            return { ok: false, bestBid, bestAsk, spreadPct, reason: `Spread ${spreadPct.toFixed(2)}%` };
        }

        const levels = side === 'buy' ? asks.slice(0, 10) : bids.slice(0, 10);
        let depthEur = 0;
        for (const lvl of levels) {
            if (typeof lvl[0] === 'number' && typeof lvl[1] === 'number' && lvl[0] > 0 && lvl[1] > 0) {
                depthEur += lvl[0] * lvl[1];
            }
        }

        if (depthEur < MIN_BOOK_DEPTH_EUR) {
            return { ok: false, bestBid, bestAsk, spreadPct, depthEur, reason: `Depth EUR ${depthEur.toFixed(0)}` };
        }

        return { ok: true, bestBid, bestAsk, spreadPct, depthEur };
    } catch (e) {
        return { ok: false, reason: e.message };
    }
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
                    const parts = sym.split('/');
                    if (parts.length !== 2) return false;
                    const [base, quote] = parts;
                    if (quote !== 'EUR' && quote !== 'ZEUR') return false;
                    if (isExcludedAsset(base)) return false;
                    return true;
                });

                scannedSymbolsCount = allEurAltSymbols.length;
                marketContext = await evaluateMarketRegime();

                const balance = await exchange.fetchBalance();
                let eurBalance = balance.free['EUR'] || balance.free['ZEUR'] || 0;

                // 1. Gestione posizioni aperte (tutto in termini lordi + BTC + incasso utile + valutazione rimbalzo)
                const totalBalances = Object.assign({}, balance.total || {});
                const assetKeys = Object.keys(totalBalances).filter(rawCurr => {
                    if (isExcludedAsset(rawCurr)) return false;
                    const amt = totalBalances[rawCurr] || 0;
                    if (amt <= MIN_COIN_AMOUNT_FLOOR) return false;
                    return !isExcludedAsset(normalizeAssetCode(rawCurr));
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
                        const freeAmt =
                            balance.free[rawCurr] ||
                            balance.free[cleanCurr] ||
                            balance.free[`X${cleanCurr}`] ||
                            balance.free[`Z${cleanCurr}`] ||
                            0;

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
                        let targetGrossTpPct = Math.max(DEFAULT_GROSS_TP_PCT, marketContext.baseGrossTpPct);

                        if (activePositions[symbol]) {
                            if (activePositions[symbol].entryPrice) entryPrice = activePositions[symbol].entryPrice;
                            if (activePositions[symbol].time) entryTime = activePositions[symbol].time;
                            if (typeof activePositions[symbol].peakGrossPct === 'number') peakGrossPct = activePositions[symbol].peakGrossPct;
                            if (typeof activePositions[symbol].targetGrossTpPct === 'number') targetGrossTpPct = activePositions[symbol].targetGrossTpPct;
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

                        const trailArmGrossPct = Math.max(0.85, Number((targetGrossTpPct * 0.68).toFixed(2)));
                        const trailFloorGrossPct = Math.max(0.50, Number((targetGrossTpPct * 0.42).toFixed(2)));
                        const trailPullbackGrossPct = marketContext.regime === 'FAVOREVOLE' ? 0.45 : 0.30;

                        let shouldClose = false;
                        let closeReason = "";
                        let statusLabel = `${marketContext.regime}`;
                        let isEmergency = false;

                        if (pnlGrossPct >= targetGrossTpPct) {
                            shouldClose = true;
                            closeReason = `TP LORDO RAGGIUNTO (+${targetGrossTpPct.toFixed(2)}%)`;
                            statusLabel = "TP LORDO OK";
                        } else if (peakGrossPct >= trailArmGrossPct) {
                            const stopTrail = Math.max(trailFloorGrossPct, peakGrossPct - trailPullbackGrossPct);
                            if (pnlGrossPct <= stopTrail) {
                                shouldClose = true;
                                closeReason = `TRAILING LORDO (picco +${peakGrossPct.toFixed(2)}%)`;
                                statusLabel = "TRAILING LORDO";
                            }
                        } else if (pnlGrossPct >= MIN_LOCK_PROFIT_GROSS_PCT && (!marketContext.btcTrendOk || marketContext.regime === 'SFAVOREVOLE')) {
                            shouldClose = true;
                            closeReason = `INCASSO UTILE LORDO (+${pnlGrossPct.toFixed(2)}%) su debolezza BTC`;
                            statusLabel = "INCASSO UTILE";
                            isEmergency = true;
                        } else if (pnlGrossPct < 0) {
                            if (pnlGrossPct <= HARD_STOP_LOSS_GROSS_PCT) {
                                shouldClose = true;
                                closeReason = `STOP LOSS LORDO (${HARD_STOP_LOSS_GROSS_PCT.toFixed(2)}%)`;
                                statusLabel = "STOP LOSS";
                                isEmergency = true;
                            } else {
                                const bounceEval = await evaluateBouncePotentialOnDip(symbol);
                                if (bounceEval.canBounce && marketContext.regime !== 'SFAVOREVOLE') {
                                    statusLabel = `ATTENDO RIMBALZO (${pnlGrossPct.toFixed(2)}%)`;
                                    console.log(`[RIMBALZO IN VALUTAZIONE] ${symbol}: ${bounceEval.reason}`);
                                } else {
                                    shouldClose = true;
                                    closeReason = `CALO SENZA RIMBALZO (${pnlGrossPct.toFixed(2)}% lordo) - ${bounceEval.reason}`;
                                    statusLabel = "CHIUSURA CALO";
                                    isEmergency = true;
                                }
                            }
                        } else {
                            statusLabel = pnlGrossPct > 0 ? `IN UTILE LORDO +${pnlGrossPct.toFixed(2)}%` : `IN PARI`;
                        }

                        activePositions[symbol] = {
                            entryPrice,
                            currentPrice,
                            amount: freeAmt,
                            pnlGrossPct,
                            peakGrossPct,
                            targetGrossTpPct,
                            exitDecision: statusLabel,
                            time: entryTime
                        };

                        if (shouldClose) {
                            const sellBook = await evaluateOrderBook(symbol, 'sell');
                            if (!sellBook.ok && !isEmergency) {
                                console.log(`[SELL ATTESA BOOK] ${symbol}: ${sellBook.reason}`);
                                continue;
                            }

                            const sellAmt = Number(exchange.amountToPrecision(symbol, freeAmt));
                            const sellRes = await exchange.createOrder(symbol, 'market', 'sell', sellAmt > 0 ? sellAmt : freeAmt);
                            console.log(`[SELL OK] ${symbol} (${closeReason}) ID: ${sellRes?.id || 'n/d'}`);
                            lastLog = `Venduto ${symbol} (${closeReason})`;

                            delete activePositions[symbol];
                            totalBalances[cleanCurr] = 0;
                            if (isEmergency && pnlGrossPct <= HARD_STOP_LOSS_GROSS_PCT) {
                                stoppedSymbolsCooldown[symbol] = Date.now() + SYMBOL_STOP_COOLDOWN_MS;
                            }
                            await new Promise(resolve => setTimeout(resolve, 2000));
                        }
                    } catch (errAsset) {
                        console.log(`Errore posizione ${symbol}:`, errAsset.message);
                    }
                }

                for (const symKey of Object.keys(activePositions)) {
                    if (!trackedSet.has(symKey)) delete activePositions[symKey];
                }

                // 2. Screening rapido via fetchTickers per analizzare solo chi si muove (escludendo coppie bloccate)
                let tickersMap = {};
                try {
                    tickersMap = await exchange.fetchTickers(allEurAltSymbols);
                } catch (tErr) {
                    tickersMap = {};
                }

                const moversToScan = selectActiveMoversFromTickers(allEurAltSymbols, tickersMap);
                activeMoversCount = moversToScan.length;

                const spendableEur = eurBalance - MIN_EUR_RESERVE;
                if (!marketContext.canBuy || spendableEur <= 0) {
                    console.log(`[${now}] EUR: ${eurBalance.toFixed(2)} | Movers: ${activeMoversCount}/${scannedSymbolsCount} | ${marketContext.label}`);
                    await new Promise(resolve => setTimeout(resolve, 15000));
                    continue;
                }

                const candidates = [];
                for (const symbol of moversToScan) {
                    if (isSymbolBlockedForBuy(symbol)) continue;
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
                        if (setup.valid) {
                            candidates.push({ symbol, baseCurr, curPrice, setup });
                        }
                    } catch (e) {}
                }

                candidates.sort((a, b) => b.setup.score - a.setup.score);
                console.log(`[${now}] EUR disp: ${eurBalance.toFixed(2)} | Movers: ${activeMoversCount}/${scannedSymbolsCount} | Candidati: ${candidates.length} | ${marketContext.label}`);

                for (const cand of candidates) {
                    if (isSymbolBlockedForBuy(cand.symbol)) continue;

                    const availableNow = eurBalance - MIN_EUR_RESERVE;
                    if (availableNow <= 0) break;

                    const minCost = exchange.markets[cand.symbol]?.limits?.cost?.min || 0;
                    if (minCost > 0 && availableNow < minCost) {
                        console.log(`[SKIP MIN COST] ${cand.symbol}: disponibili EUR ${availableNow.toFixed(2)} < min ${minCost}`);
                        continue;
                    }

                    const buyBook = await evaluateOrderBook(cand.symbol, 'buy');
                    if (!buyBook.ok) {
                        console.log(`[SKIP BOOK] ${cand.symbol}: ${buyBook.reason}`);
                        continue;
                    }

                    const baseAsk = buyBook.bestAsk > 0 ? buyBook.bestAsk : cand.curPrice;
                    const rawLimitPrice = baseAsk * (1 + LIMIT_BUY_SLIPPAGE_PCT / 100);
                    const limitPrice = Number(exchange.priceToPrecision(cand.symbol, rawLimitPrice)) || rawLimitPrice;

                    const rawAmount = availableNow / limitPrice;
                    const formattedAmount = Number(exchange.amountToPrecision(cand.symbol, rawAmount));
                    const minAmount = exchange.markets[cand.symbol]?.limits?.amount?.min || 0;

                    if (!formattedAmount || formattedAmount <= 0 || (minAmount > 0 && formattedAmount < minAmount)) {
                        console.log(`[SKIP AMOUNT] ${cand.symbol}: qty ${formattedAmount} non valida (min ${minAmount})`);
                        continue;
                    }

                    console.log(`[TENTO LIMIT BUY] ${cand.symbol} | EUR ${availableNow.toFixed(2)} | qty ${formattedAmount} @ limit ${limitPrice} | ${cand.setup.reason}`);

                    try {
                        const orderRes = await exchange.createOrder(cand.symbol, 'limit', 'buy', formattedAmount, limitPrice);
                        console.log(`[LIMIT BUY RESPONSE] ${cand.symbol}:`, JSON.stringify(orderRes));

                        const orderId = orderRes?.id || null;
                        if (!orderId) {
                            blockSymbolForBuy(cand.symbol, 'nessun orderId restituito su limit buy');
                            continue;
                        }

                        await new Promise(resolve => setTimeout(resolve, 2500));
                        let finalOrder = orderRes;
                        try {
                            finalOrder = await exchange.fetchOrder(orderId, cand.symbol);
                        } catch (fetchOrdErr) {}

                        const filledAmt = typeof finalOrder?.filled === 'number' && finalOrder.filled > 0
                            ? finalOrder.filled
                            : (finalOrder?.status === 'closed' ? formattedAmount : 0);

                        if (filledAmt <= 0 && finalOrder?.status === 'open') {
                            try {
                                await exchange.cancelOrder(orderId, cand.symbol);
                            } catch (cancelErr) {}
                            console.log(`[LIMIT NON ESEGUITO SUBITO] ${cand.symbol}: ordine cancellato per passare ad altra coppia`);
                            continue;
                        }

                        const execAmount = filledAmt > 0 ? filledAmt : formattedAmount;
                        const execPrice = (typeof finalOrder?.average === 'number' && finalOrder.average > 0)
                            ? finalOrder.average
                            : ((typeof finalOrder?.price === 'number' && finalOrder.price > 0) ? finalOrder.price : limitPrice);
                        const spent = execAmount * execPrice;

                        activePositions[cand.symbol] = {
                            entryPrice: execPrice,
                            currentPrice: execPrice,
                            amount: execAmount,
                            pnlGrossPct: 0,
                            peakGrossPct: 0,
                            targetGrossTpPct: cand.setup.targetGrossTpPct,
                            exitDecision: `${marketContext.regime} (TP Lordo +${cand.setup.targetGrossTpPct.toFixed(2)}%)`,
                            time: Date.now()
                        };
                        totalBalances[cand.baseCurr] = (totalBalances[cand.baseCurr] || 0) + execAmount;
                        eurBalance = Math.max(0, eurBalance - spent);
                        lastLog = `Comprato LIMIT ${cand.symbol} @ ${execPrice} (ID: ${orderId})`;
                        await new Promise(resolve => setTimeout(resolve, 2000));
                    } catch (buyErr) {
                        const errMsg = buyErr?.message || String(buyErr);
                        console.log(`[ERRORE LIMIT BUY ${cand.symbol}]:`, errMsg);
                        blockSymbolForBuy(cand.symbol, errMsg);
                        lastLog = `Esclusa temporaneamente ${cand.symbol}: ${errMsg}`;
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
    console.log(`Server Ordini LIMIT + Intero Saldo EUR in ascolto sulla porta ${PORT}`);
    setTimeout(() => {
        runBotLoop();
    }, 3000);
}); 
