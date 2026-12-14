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
let lastLog = "Bot Altcoin su BTC avviato: EMA 7/14, SAR e Fibonacci attivi su BTC e su tutta la watchlist.";
let activeWatchlist = [];
let btcState = {
    regime: 'FLAT',
    canBuy: false,
    closeIfInProfit: false,
    closeAllOnDump: false,
    temp: 50,
    chg5mPct: 0,
    chg15mPct: 0,
    ema7_14Status: 'NEUTRO',
    fibSummary: 'ND',
    label: "BTC: IN ATTESA ANALISI"
};

let activePositions = {};
let stoppedSymbolsCooldown = {};

// Escludiamo esplicitamente BTC (XBT) ed ETH (XETH) oltre a EUR e stablecoin
const excludedAssets = new Set([
    'BTC', 'XBT', 'XXBT',
    'ETH', 'XETH',
    'EUR', 'ZEUR', 'USDC', 'EURC', 'USDT', 'DAI', 'PYUSD', 'KFEE', 'ZUSD'
]);

// Watchlist fissa (17 coppie su EUR, senza BTC ed ETH)
const customWatchlistSymbols = [
    'PEPE/EUR', 'SUI/EUR', 'SKI/EUR', 'SOL/EUR', 'HYPE/EUR',
    'AAVE/EUR', 'ALLO/EUR', 'WLD/EUR', 'NEAR/EUR', 'SEI/EUR',
    'LINK/EUR', 'GM/EUR', 'CRO/EUR', 'MNT/EUR', 'GRT/EUR',
    'UNI/EUR', 'ENA/EUR'
];

// Parametri Operativi (nessuna soglia fissa a 10 EUR)
const MIN_EUR_RESERVE = 1.00;
const MIN_PROFIT_TAKE_PCT = 1.35;      // Soglia utile per incassare quando BTC frena
const FIXED_TP_GROSS_PCT = 1.85;       // TP lordo obiettivo
const TRAILING_ARM_GROSS_PCT = 1.25;   // Attiva trailing sopra +1.25%
const TRAILING_FLOOR_GROSS_PCT = 0.85; // Pavimento minimo trailing
const TRAILING_PULLBACK_PCT = 0.35;    // Margine di respiro dal picco
const STOP_LOSS_FAST_CUT_PCT = -1.35;  // Stop loss / fast cut

// Soglie BTC tarate per evitare chiusure premature su correzioni fisiologiche
const BTC_MIN_15M_RISE_PCT = 0.08;     // Spinta 15m per comprare altcoin
const BTC_MIN_5M_RISE_PCT = 0.03;      // Oppure spinta 5m positiva
const BTC_SLOWDOWN_15M_PCT = -0.18;    // Rallentamento moderato: incassa se gia in utile
const BTC_DUMP_5M_PCT = -0.35;         // Scarico rapido su 5m -> chiude posizioni
const BTC_DUMP_15M_PCT = -0.45;        // Scarico netto su 15m -> chiude posizioni

// Order Book & Filtri Altcoin
const MAX_ALLOWED_SPREAD_PCT = 0.55;
const MIN_BOOK_DEPTH_EUR = 80;
const MIN_TRACKED_POSITION_EUR = 1.00;
const MIN_COIN_AMOUNT_FLOOR = 0.0005;
const MIN_ROOM_TO_RESISTANCE_PCT = 1.15;
const SYMBOL_STOP_COOLDOWN_MS = 20 * 60 * 1000;

function renderOpenPositionsHtml() {
    const entries = Object.entries(activePositions);
    if (entries.length === 0) {
        return `<p>Nessuna posizione aperta sopra EUR ${MIN_TRACKED_POSITION_EUR.toFixed(2)}.</p>`;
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
                <td style="padding:8px;border-bottom:1px solid #333;">EUR ${Number(pos.entryPrice || 0).toFixed(6)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">EUR ${Number(curPrice).toFixed(6)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;">EUR ${valEur.toFixed(2)}</td>
                <td style="padding:8px;border-bottom:1px solid #333;color:${pnlColor};"><b>${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%</b></td>
                <td style="padding:8px;border-bottom:1px solid #333;">+${peakPct.toFixed(2)}%</td>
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
                    <th style="padding:8px;">PnL %</th>
                    <th style="padding:8px;">Picco %</th>
                    <th style="padding:8px;">Stato</th>
                    <th style="padding:8px;">Aperta</th>
                </tr>
            </thead>
            <tbody>${rows}</tbody>
        </table>
    `;
}

app.get('/', (req, res) => {
    const semaforoColor = btcState.canBuy ? '#4ade80' : '#f87171';
    res.send(`
        <html>
            <head><title>Cryptobot39 - EMA 7/14, SAR & Fibonacci</title></head>
            <body style="font-family: Arial; padding: 20px; background: #111; color: #fff;">
                <h1>Cryptobot39 (EMA 7/14 + SAR + Fibonacci su Watchlist) - ${botRunning ? 'ATTIVO' : 'FERMO'}</h1>
                <p style="font-size:18px;color:${semaforoColor};"><b>${btcState.label}</b></p>
                <p><b>Ultima attivita:</b> ${lastLog}</p>
                <p><b>Gestione:</b> Acquisti ${btcState.canBuy ? 'ATTIVI' : 'IN ATTESA'} | Soglia Utile: +${MIN_PROFIT_TAKE_PCT}% | TP: +${FIXED_TP_GROSS_PCT}% | Stop: ${STOP_LOSS_FAST_CUT_PCT}% | Riserva EUR: ${MIN_EUR_RESERVE.toFixed(2)}</p>
                <h3>Posizioni Gia Aperte (>= EUR ${MIN_TRACKED_POSITION_EUR.toFixed(2)})</h3>
                ${renderOpenPositionsHtml()}
                <p style="margin-top:16px;"><b>Watchlist Attiva:</b> ${activeWatchlist.length > 0 ? activeWatchlist.join(', ') : 'Sincronizzazione in corso...'}</p>
            </body>
        </html>
    `);
});

app.get('/api/positions', (req, res) => {
    res.json({ success: true, btcState, positions: activePositions });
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

function evaluateEma7_14Cross(closes) {
    if (!closes || closes.length < 16) {
        return { crossBullish: false, crossBearish: false, isBullish: false, isBearish: false, status: 'ND' };
    }
    const prevCloses = closes.slice(0, -1);
    const ema7Prev = calculateEMA(prevCloses, 7);
    const ema14Prev = calculateEMA(prevCloses, 14);
    const ema7Cur = calculateEMA(closes, 7);
    const ema14Cur = calculateEMA(closes, 14);

    if (!ema7Prev || !ema14Prev || !ema7Cur || !ema14Cur) {
        return { crossBullish: false, crossBearish: false, isBullish: false, isBearish: false, status: 'ND' };
    }

    const crossBullish = ema7Prev <= ema14Prev && ema7Cur > ema14Cur;
    const crossBearish = ema7Prev >= ema14Prev && ema7Cur < ema14Cur;
    const isBullish = ema7Cur > ema14Cur;
    const isBearish = ema7Cur < ema14Cur;

    let status = 'EMA7==14';
    if (crossBullish) status = 'INCROCIO_LONG_7>14';
    else if (crossBearish) status = 'INCROCIO_SHORT_7<14';
    else if (isBullish) status = 'EMA7>14';
    else if (isBearish) status = 'EMA7<14';

    return { crossBullish, crossBearish, isBullish, isBearish, status };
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

function calculateFibonacciLevels(ohlcv, lookback = 24) {
    if (!ohlcv || ohlcv.length < 6) return null;
    const slice = ohlcv.slice(-Math.min(lookback, ohlcv.length));
    const highs = slice.map(c => c[2]).filter(v => typeof v === 'number' && v > 0);
    const lows = slice.map(c => c[3]).filter(v => typeof v === 'number' && v > 0);
    if (highs.length === 0 || lows.length === 0) return null;

    const swingHigh = Math.max(...highs);
    const swingLow = Math.min(...lows);
    const diff = swingHigh - swingLow;
    if (diff <= 0) return null;

    // Ritracciamenti dal massimo verso il minimo (0.382, 0.500, 0.618)
    const fib0382 = swingHigh - diff * 0.382;
    const fib0500 = swingHigh - diff * 0.500;
    const fib0618 = swingHigh - diff * 0.618;

    // Estensioni rialziste sopra il massimo (1.272 e 1.618)
    const ext1272 = swingLow + diff * 1.272;
    const ext1618 = swingLow + diff * 1.618;

    const curPrice = slice[slice.length - 1][4];

    // Verifica se il prezzo e vicino a un supporto Fibonacci (entro lo 0.35%)
    const nearSupport =
        Math.abs(curPrice - fib0382) / curPrice <= 0.0035 ||
        Math.abs(curPrice - fib0500) / curPrice <= 0.0035 ||
        Math.abs(curPrice - fib0618) / curPrice <= 0.0035 ||
        (curPrice >= fib0618 && curPrice <= swingHigh);

    // Verifica se il prezzo e schiacciato contro una resistenza Fibonacci senza spazio
    const blockedByExt1272 = curPrice < ext1272 && ((ext1272 - curPrice) / curPrice) * 100 < MIN_ROOM_TO_RESISTANCE_PCT;
    const blockedByExt1618 = curPrice < ext1618 && ((ext1618 - curPrice) / curPrice) * 100 < MIN_ROOM_TO_RESISTANCE_PCT;
    const nearResistanceWall = blockedByExt1272 || blockedByExt1618;

    // Spazio percentuale verso il prossimo livello Fibonacci superiore
    const upperCandidates = [fib0382, swingHigh, ext1272, ext1618].filter(lvl => lvl > curPrice * 1.002);
    const nextUpper = upperCandidates.length > 0 ? Math.min(...upperCandidates) : null;
    const fibUpsidePct = nextUpper ? ((nextUpper - curPrice) / curPrice) * 100 : 999;

    let zoneTag = 'FIB_NEUTRO';
    if (curPrice >= swingHigh) zoneTag = 'FIB_BREAKOUT_HIGH';
    else if (curPrice >= fib0382) zoneTag = 'FIB_0.382+';
    else if (curPrice >= fib0500) zoneTag = 'FIB_0.500';
    else if (curPrice >= fib0618) zoneTag = 'FIB_0.618_GOLD';
    else zoneTag = 'FIB_SOTTO_0.618';

    return {
        swingHigh,
        swingLow,
        fib0382,
        fib0500,
        fib0618,
        ext1272,
        ext1618,
        nearSupport,
        nearResistanceWall,
        fibUpsidePct,
        zoneTag
    };
}

// ================= MOTORE REGOLA BTC CON EMA 7/14, SAR & FIBONACCI =================

async function evaluateBitcoinMasterSignal() {
    const btcSymbol = exchange.markets['BTC/EUR'] ? 'BTC/EUR' : (exchange.markets['XBT/EUR'] ? 'XBT/EUR' : null);
    if (!btcSymbol) {
        return {
            regime: 'FLAT',
            canBuy: false,
            closeIfInProfit: false,
            closeAllOnDump: false,
            temp: 50,
            chg5mPct: 0,
            chg15mPct: 0,
            ema7_14Status: 'ND',
            fibSummary: 'ND',
            label: "BTC: coppia non trovata -> IN ATTESA"
        };
    }

    try {
        const [btc5m, btc15m] = await Promise.all([
            exchange.fetchOHLCV(btcSymbol, '5m', undefined, 30),
            exchange.fetchOHLCV(btcSymbol, '15m', undefined, 30)
        ]);

        if (!btc5m || btc5m.length < 16 || !btc15m || btc15m.length < 16) {
            return {
                regime: 'FLAT',
                canBuy: false,
                closeIfInProfit: false,
                closeAllOnDump: false,
                temp: 50,
                chg5mPct: 0,
                chg15mPct: 0,
                ema7_14Status: 'ND',
                fibSummary: 'ND',
                label: "BTC: dati brevi -> IN ATTESA"
            };
        }

        const closes5m = btc5m.map(c => c[4]);
        const price = closes5m[closes5m.length - 1];
        const prev5mClose = closes5m[closes5m.length - 2];
        const price15mAgo = closes5m[Math.max(0, closes5m.length - 4)] || price;

        const chg5mPct = prev5mClose > 0 ? ((price - prev5mClose) / prev5mClose) * 100 : 0;
        const chg15mPct = price15mAgo > 0 ? ((price - price15mAgo) / price15mAgo) * 100 : 0;

        const ema7_5m = calculateEMA(closes5m, 7);
        const cross5m = evaluateEma7_14Cross(closes5m);
        const sar5m = calculateParabolicSAR(btc5m, 0.02, 0.2);
        const fib5m = calculateFibonacciLevels(btc5m, 24);
        const fibSummary = fib5m ? fib5m.zoneTag : 'ND';

        let temp = 50 + Math.round(chg15mPct * 45) + Math.round(chg5mPct * 60);
        if (cross5m.crossBullish) temp += 10;
        else if (cross5m.isBullish) temp += 6;
        else if (cross5m.crossBearish) temp -= 8;
        else if (cross5m.isBearish) temp -= 5;
        if (fib5m && fib5m.nearSupport) temp += 4;
        temp = Math.max(0, Math.min(100, temp));

        const isBtcDumping =
            chg5mPct <= BTC_DUMP_5M_PCT ||
            chg15mPct <= BTC_DUMP_15M_PCT;

        const isBtcSlowing =
            !isBtcDumping &&
            (chg15mPct <= BTC_SLOWDOWN_15M_PCT || cross5m.crossBearish);

        const isBtcRising =
            !isBtcDumping &&
            !isBtcSlowing &&
            (chg15mPct >= BTC_MIN_15M_RISE_PCT || chg5mPct >= BTC_MIN_5M_RISE_PCT || cross5m.crossBullish) &&
            cross5m.isBullish &&
            (!ema7_5m || price >= ema7_5m * 0.998) &&
            (!sar5m || sar5m.isLong || chg15mPct >= BTC_MIN_15M_RISE_PCT);

        if (isBtcRising) {
            return {
                regime: 'RISING',
                canBuy: true,
                closeIfInProfit: false,
                closeAllOnDump: false,
                temp,
                chg5mPct,
                chg15mPct,
                ema7_14Status: cross5m.status,
                fibSummary,
                label: `BTC SALE (${chg5mPct >= 0 ? '+' : ''}${chg5mPct.toFixed(2)}% 5m | ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}% 15m | ${cross5m.status} | ${fibSummary}) -> COMPRO ALTCOIN`
            };
        }

        if (isBtcDumping) {
            return {
                regime: 'DUMPING',
                canBuy: false,
                closeIfInProfit: true,
                closeAllOnDump: true,
                temp,
                chg5mPct,
                chg15mPct,
                ema7_14Status: cross5m.status,
                fibSummary,
                label: `BTC IN CALO DECISO (${chg5mPct >= 0 ? '+' : ''}${chg5mPct.toFixed(2)}% 5m | ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}% 15m | ${fibSummary}) -> CHIUDO POSIZIONI`
            };
        }

        if (isBtcSlowing) {
            return {
                regime: 'SLOWING',
                canBuy: false,
                closeIfInProfit: true,
                closeAllOnDump: false,
                temp,
                chg5mPct,
                chg15mPct,
                ema7_14Status: cross5m.status,
                fibSummary,
                label: `BTC RALLENTA (${chg5mPct >= 0 ? '+' : ''}${chg5mPct.toFixed(2)}% 5m | ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}% 15m | ${fibSummary}) -> INCASSO SE IN UTILE`
            };
        }

        return {
            regime: 'FLAT',
            canBuy: false,
            closeIfInProfit: false,
            closeAllOnDump: false,
            temp,
            chg5mPct,
            chg15mPct,
            ema7_14Status: cross5m.status,
            fibSummary,
            label: `BTC IN RESPIRO (${chg5mPct >= 0 ? '+' : ''}${chg5mPct.toFixed(2)}% 5m | ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}% 15m | ${cross5m.status} | ${fibSummary}) -> TENGO POSIZIONI`
        };
    } catch (e) {
        return {
            regime: 'FLAT',
            canBuy: false,
            closeIfInProfit: false,
            closeAllOnDump: false,
            temp: 50,
            chg5mPct: 0,
            chg15mPct: 0,
            ema7_14Status: 'ERR',
            fibSummary: 'ERR',
            label: "BTC: errore temporaneo -> IN ATTESA"
        };
    }
}

// ================= SELEZIONE ALTCOIN CON EMA 7/14, SAR & FIBONACCI =================

function evaluateAltcoinFollowSetup(ohlcv5m, ohlcv15m) {
    if (!ohlcv5m || ohlcv5m.length < 16 || !ohlcv15m || ohlcv15m.length < 16) {
        return { valid: false, score: 0, reason: "Dati insufficienti" };
    }

    const closes5m = ohlcv5m.map(c => c[4]);
    const highs5m = ohlcv5m.map(c => c[2]);
    const vols5m = ohlcv5m.map(c => c[5]);
    const highs15m = ohlcv15m.map(c => c[2]);

    const currentPrice = closes5m[closes5m.length - 1];
    const prevClose5m = closes5m[closes5m.length - 2];
    const last5m = ohlcv5m[ohlcv5m.length - 1];

    const chgAlt5mPct = prevClose5m > 0 ? ((currentPrice - prevClose5m) / prevClose5m) * 100 : 0;
    if (last5m[4] < last5m[1] && chgAlt5mPct < -0.25) {
        return { valid: false, score: 0, reason: "Candela 5m in calo" };
    }

    const ema7_5m = calculateEMA(closes5m, 7);
    const cross5m = evaluateEma7_14Cross(closes5m);
    const sar5m = calculateParabolicSAR(ohlcv5m, 0.02, 0.2);
    const fib5m = calculateFibonacciLevels(ohlcv5m, 24);
    const fib15m = calculateFibonacciLevels(ohlcv15m, 20);
    const rsi5m = calculateRSI(closes5m, 14);

    if (rsi5m >= 68) {
        return { valid: false, score: 0, reason: `RSI 5m tirato (${rsi5m.toFixed(0)})` };
    }

    const hasEma7_14Momentum =
        cross5m.crossBullish ||
        (cross5m.isBullish && (!ema7_5m || currentPrice >= ema7_5m * 0.998)) ||
        (last5m[4] > last5m[1] && chgAlt5mPct >= 0.05 && (!ema7_5m || currentPrice >= ema7_5m * 0.995));

    if (!hasEma7_14Momentum) {
        return { valid: false, score: 0, reason: `Nessuna spinta EMA 7/14 (${cross5m.status})` };
    }

    if (sar5m && !sar5m.isLong && chgAlt5mPct < 0.15) {
        return { valid: false, score: 0, reason: "SAR 5m ribassista senza spinta" };
    }

    if (fib5m && fib5m.nearResistanceWall && fib15m && fib15m.nearResistanceWall) {
        return { valid: false, score: 0, reason: `Muro Fibonacci vicino (${fib5m.zoneTag})` };
    }

    const avgVol5m = vols5m.slice(-8, -1).reduce((a, b) => a + b, 0) / 7;
    const curVol = last5m[5] || 0;
    const volRatio = avgVol5m > 0 && curVol > 0 ? curVol / avgVol5m : 1;

    const res5m = Math.max(...highs5m.slice(-12, -1));
    const res15m = Math.max(...highs15m.slice(-12, -1));
    const room5m = res5m > currentPrice ? ((res5m - currentPrice) / currentPrice) * 100 : 999;
    const room15m = res15m > currentPrice ? ((res15m - currentPrice) / currentPrice) * 100 : 999;
    const nearestResPct = Math.min(room5m, room15m);

    if (nearestResPct < MIN_ROOM_TO_RESISTANCE_PCT) {
        return { valid: false, score: 0, reason: `Resistenza troppo vicina (+${nearestResPct.toFixed(2)}%)` };
    }

    let score = 0;
    score += Math.max(0, chgAlt5mPct) * 3.0;
    if (cross5m.crossBullish) score += 3.0;
    else if (cross5m.isBullish) score += 2.0;
    if (sar5m && sar5m.isLong) score += 1.5;
    if (fib5m && fib5m.nearSupport) score += 1.75;
    if (fib5m && fib5m.fibUpsidePct >= 1.5) score += 1.0;
    score += Math.min(2.5, volRatio);
    score += Math.min(2.0, nearestResPct);

    const fibTag = fib5m ? `${fib5m.zoneTag} (spazio Fib +${fib5m.fibUpsidePct === 999 ? 'MAX' : fib5m.fibUpsidePct.toFixed(1)}%)` : 'Fib ND';
    const sarTag = sar5m ? (sar5m.isLong ? 'SAR LONG' : 'SAR SHORT') : 'SAR ND';

    return {
        valid: true,
        score,
        reason: `${cross5m.status} | ${sarTag} | ${fibTag} | Spinta ${chgAlt5mPct >= 0 ? '+' : ''}${chgAlt5mPct.toFixed(2)}% | RSI ${rsi5m.toFixed(0)} | Vol ${volRatio.toFixed(1)}x`
    };
}

// ================= ORDER BOOK =================

async function evaluateOrderBookForExecution(symbol, side = 'buy') {
    try {
        const book = await exchange.fetchOrderBook(symbol, 15);
        const bids = Array.isArray(book?.bids) ? book.bids : [];
        const asks = Array.isArray(book?.asks) ? book.asks : [];

        if (bids.length === 0 || asks.length === 0) return { ok: false, reason: "Book vuoto" };

        const bestBid = bids[0][0];
        const bestAsk = asks[0][0];
        if (!bestBid || !bestAsk || bestBid <= 0 || bestAsk <= 0 || bestAsk < bestBid) {
            return { ok: false, reason: "Prezzi bid/ask non validi" };
        }

        const spreadPct = ((bestAsk - bestBid) / ((bestBid + bestAsk) / 2)) * 100;
        if (spreadPct > MAX_ALLOWED_SPREAD_PCT) {
            return { ok: false, bestBid, bestAsk, spreadPct, reason: `Spread largo (${spreadPct.toFixed(2)}%)` };
        }

        const levelsToCheck = side === 'buy' ? asks.slice(0, 10) : bids.slice(0, 10);
        let depthEur = 0;
        for (const lvl of levelsToCheck) {
            if (typeof lvl[0] === 'number' && typeof lvl[1] === 'number' && lvl[0] > 0 && lvl[1] > 0) {
                depthEur += lvl[0] * lvl[1];
            }
        }

        if (depthEur < MIN_BOOK_DEPTH_EUR) {
            return { ok: false, bestBid, bestAsk, spreadPct, depthEur, reason: `Profondita bassa (EUR ${depthEur.toFixed(0)})` };
        }

        return { ok: true, bestBid, bestAsk, spreadPct, depthEur, reason: `Book OK (spread ${spreadPct.toFixed(2)}%, prof EUR ${depthEur.toFixed(0)})` };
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

                btcState = await evaluateBitcoinMasterSignal();

                const balance = await exchange.fetchBalance();
                let eurBalance = balance.free['EUR'] || balance.free['ZEUR'] || 0;
                console.log(`[${now}] Saldo EUR: ${eurBalance.toFixed(2)} | ${btcState.label}`);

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

                        let shouldClose = false;
                        let closeReason = "";
                        let statusLabel = btcState.canBuy ? "BTC SALE: SPINGO" : "IN CORSA / RESPIRO";
                        let isEmergency = false;

                        if (profitPercentage <= STOP_LOSS_FAST_CUT_PCT) {
                            shouldClose = true;
                            closeReason = `STOP LOSS (${STOP_LOSS_FAST_CUT_PCT}%)`;
                            statusLabel = "STOP LOSS";
                            isEmergency = true;
                        } else if (profitPercentage >= FIXED_TP_GROSS_PCT) {
                            shouldClose = true;
                            closeReason = `TP RAGGIUNTO (+${FIXED_TP_GROSS_PCT}%)`;
                            statusLabel = "TP RAGGIUNTO";
                        } else if (peakProfitPct >= TRAILING_ARM_GROSS_PCT) {
                            const trailingStopLevel = Math.max(TRAILING_FLOOR_GROSS_PCT, peakProfitPct - TRAILING_PULLBACK_PCT);
                            if (profitPercentage <= trailingStopLevel) {
                                shouldClose = true;
                                closeReason = `TRAILING STOP (picco +${peakProfitPct.toFixed(2)}%)`;
                                statusLabel = "TRAILING";
                            }
                        } else if (btcState.closeIfInProfit && profitPercentage >= MIN_PROFIT_TAKE_PCT) {
                            shouldClose = true;
                            closeReason = `BTC RALLENTA -> INCASSO UTILE (+${profitPercentage.toFixed(2)}%)`;
                            statusLabel = "INCASSO UTILE";
                        } else if (btcState.closeAllOnDump) {
                            shouldClose = true;
                            closeReason = `BTC IN CALO DECISO -> CHIUSURA (${profitPercentage >= 0 ? '+' : ''}${profitPercentage.toFixed(2)}%)`;
                            statusLabel = "CHIUSURA CALO BTC";
                            isEmergency = true;
                        }

                        activePositions[symbol] = {
                            entryPrice,
                            currentPrice,
                            amount: freeCoinAmount,
                            pnlPct: profitPercentage,
                            peakProfitPct,
                            exitDecision: statusLabel,
                            time: entryTime
                        };

                        const posEur = freeCoinAmount * currentPrice;
                        openSummaryList.push(`${symbol} (EUR ${posEur.toFixed(2)}, ${profitPercentage >= 0 ? '+' : ''}${profitPercentage.toFixed(2)}%, ${statusLabel})`);

                        if (shouldClose) {
                            const sellBook = await evaluateOrderBookForExecution(symbol, 'sell');
                            if (!sellBook.ok && !isEmergency) {
                                console.log(`[BOOK VENDITA IN ATTESA] ${symbol}: ${sellBook.reason}`);
                                continue;
                            }

                            const sellAmount = Number(exchange.amountToPrecision(symbol, freeCoinAmount));
                            console.log(`[VENDITA IMMEDIATA] ${closeReason} su ${symbol}...`);
                            const sellRes = await exchange.createMarketSellOrder(symbol, sellAmount > 0 ? sellAmount : freeCoinAmount);
                            console.log(`[VENDITA OK] ${symbol} chiusa! ID:`, sellRes.id);
                            lastLog = `Venduto ${symbol} (${closeReason})`;

                            delete activePositions[symbol];
                            if (isEmergency && profitPercentage <= STOP_LOSS_FAST_CUT_PCT) {
                                stoppedSymbolsCooldown[symbol] = Date.now() + SYMBOL_STOP_COOLDOWN_MS;
                            }
                            await new Promise(resolve => setTimeout(resolve, 2000));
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
                    console.log(`[Posizioni Aperte]: ${openSummaryList.join(' | ')}`);
                }

                if (!btcState.canBuy) {
                    lastLog = `${btcState.label}`;
                    await new Promise(resolve => setTimeout(resolve, 15000));
                    continue;
                }

                const availableEurToSpend = eurBalance - MIN_EUR_RESERVE;
                if (availableEurToSpend <= 0) {
                    await new Promise(resolve => setTimeout(resolve, 15000));
                    continue;
                }

                const candidates = [];
                for (const symbol of activeWatchlist) {
                    try {
                        const baseCurrency = symbol.split('/')[0];
                        if (isExcludedAsset(baseCurrency) || !exchange.markets[symbol]) continue;
                        if (stoppedSymbolsCooldown[symbol] && Date.now() < stoppedSymbolsCooldown[symbol]) continue;

                        const [ohlcv5m, ohlcv15m] = await Promise.all([
                            exchange.fetchOHLCV(symbol, '5m', undefined, 35),
                            exchange.fetchOHLCV(symbol, '15m', undefined, 35)
                        ]);
                        if (!ohlcv5m || ohlcv5m.length < 16 || !ohlcv15m || ohlcv15m.length < 16) continue;

                        const currentPrice = ohlcv5m[ohlcv5m.length - 1][4];
                        const matchingKeys = Object.keys(totalBalances).filter(k => normalizeAssetCode(k) === baseCurrency);
                        const existingTotalAmt = matchingKeys.reduce((sum, k) => sum + (totalBalances[k] || 0), 0);
                        if (isMeaningfulHolding(existingTotalAmt, currentPrice)) continue;

                        const setup = evaluateAltcoinFollowSetup(ohlcv5m, ohlcv15m);
                        if (setup.valid) {
                            candidates.push({ symbol, baseCurrency, currentPrice, setup });
                        }
                    } catch (e) {}
                }

                candidates.sort((a, b) => b.setup.score - a.setup.score);

                for (const cand of candidates) {
                    const spendableNow = eurBalance - MIN_EUR_RESERVE;
                    if (spendableNow <= 0) break;

                    const marketMinCost = exchange.markets[cand.symbol]?.limits?.cost?.min || 0;
                    if (marketMinCost > 0 && spendableNow < marketMinCost) {
                        continue;
                    }

                    const bookEval = await evaluateOrderBookForExecution(cand.symbol, 'buy');
                    if (!bookEval.ok) {
                        console.log(`[Book Filtro Buy] ${cand.symbol} saltato: ${bookEval.reason}`);
                        continue;
                    }

                    const targetInvestmentSize = spendableNow;
                    const refPrice = bookEval.bestAsk > 0 ? bookEval.bestAsk : cand.currentPrice;
                    const rawAmount = targetInvestmentSize / refPrice;
                    const formattedAmount = Number(exchange.amountToPrecision(cand.symbol, rawAmount));

                    if (!formattedAmount || formattedAmount <= 0) continue;

                    console.log(`[BTC SALE -> BUY ALTCOIN] EUR ${targetInvestmentSize.toFixed(2)} su ${cand.symbol} (Score ${cand.setup.score.toFixed(1)}) | ${cand.setup.reason}`);

                    try {
                        const buyOrder = await exchange.createMarketBuyOrder(cand.symbol, formattedAmount);
                        const execPrice = (typeof buyOrder?.average === 'number' && buyOrder.average > 0) ? buyOrder.average : refPrice;
                        const execAmount = (typeof buyOrder?.filled === 'number' && buyOrder.filled > 0) ? buyOrder.filled : formattedAmount;
                        const spentEur = execAmount * execPrice;

                        activePositions[cand.symbol] = {
                            entryPrice: execPrice,
                            currentPrice: execPrice,
                            amount: execAmount,
                            pnlPct: 0,
                            peakProfitPct: 0,
                            exitDecision: 'BTC SALE: SPINGO',
                            time: Date.now()
                        };
                        totalBalances[cand.baseCurrency] = (totalBalances[cand.baseCurrency] || 0) + execAmount;
                        eurBalance = Math.max(0, eurBalance - spentEur);

                        console.log(`[BUY MARKET OK] Acquistati EUR ${spentEur.toFixed(2)} di ${cand.symbol} @ EUR ${execPrice}`);
                        lastLog = `BTC in spinta -> Acquistati EUR ${spentEur.toFixed(2)} di ${cand.symbol}`;
                        await new Promise(resolve => setTimeout(resolve, 2000));
                    } catch (orderErr) {
                        console.log(`[ERRORE ORDINE KRAKEN su ${cand.symbol}]:`, orderErr.message);
                    }
                }
            }
        } catch (err) {
            console.log("Errore nel ciclo principale:", err.message);
        }

        await new Promise(resolve => setTimeout(resolve, 15000));
    }
}

app.listen(PORT, () => {
    console.log(`Server EMA 7/14 + SAR + Fibonacci su Watchlist in ascolto sulla porta ${PORT}`);
    setTimeout(() => {
        runBotLoop();
    }, 3000);
});
