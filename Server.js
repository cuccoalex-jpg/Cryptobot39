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
let lastLog = "Bot Altcoin su BTC avviato: EMA 7/14, saldo EUR dinamico e tolleranza correzioni fisiologiche.";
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
            <head><title>Cryptobot39 - EMA 7/14 & BTC</title></head>
            <body style="font-family: Arial; padding: 20px; background: #111; color: #fff;">
                <h1>Cryptobot39 (EMA 7/14 + Regola BTC + Target Profitto) - ${botRunning ? 'ATTIVO' : 'FERMO'}</h1>
                <p style="font-size:18px;color:${semaforoColor};"><b>${btcState.label}</b></p>
                <p><b>Ultima attivita:</b> ${lastLog}</p>
                <p><b>Gestione:</b> Acquisti ${btcState.canBuy ? 'ATTIVI' : 'IN ATTESA'} | Soglia Utile: +${MIN_PROFIT_TAKE_PCT}\% \vert{} TP: +${FIXED_TP_GROSS_PCT}% | Stop: ${STOP_LOSS_FAST_CUT_PCT}\% \vert{} Riserva EUR:${MIN_EUR_RESERVE.toFixed(2)}</p>
                <h3>Posizioni Gia Aperte (>= EUR ${MIN_TRACKED_POSITION_EUR.toFixed(2)})</h3>${renderOpenPositionsHtml()}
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

// ================= MOTORE REGOLA BTC BILANCIATO =================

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

        let temp = 50 + Math.round(chg15mPct * 45) + Math.round(chg5mPct * 60);
        if (cross5m.crossBullish) temp += 10;
        else if (cross5m.isBullish) temp += 6;
        else if (cross5m.crossBearish) temp -= 8;
        else if (cross5m.isBearish) temp -= 5;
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
                label: `BTC SALE (${chg5mPct >= 0 ? '+' : ''}${chg5mPct.toFixed(2)}\% 5m \vert{}${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}\% 15m \vert{}${cross5m.status}) -> COMPRO ALTCOIN`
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
                label: `BTC IN CALO DECISO (${chg5mPct >= 0 ? '+' : ''}${chg5mPct.toFixed(2)}% 5m | ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}% 15m) -> CHIUDO POSIZIONI`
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
                label: `BTC RALLENTA (${chg5mPct >= 0 ? '+' : ''}${chg5mPct.toFixed(2)}% 5m | ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}% 15m) -> INCASSO SE IN UTILE`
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
            label: `BTC IN RESPIRO (${chg5mPct >= 0 ? '+' : ''}${
