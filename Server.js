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
let lastLog = "Bot Altcoin su Spinta BTC avviato: Compra altcoin quando BTC spinge, chiude tutto se BTC scende o corregge.";
let activeWatchlist = [];
let btcState = {
    regime: 'CORRECTING',
    canBuy: false,
    closeOpenPositions: true,
    temp: 50,
    chg5mPct: 0,
    chg15mPct: 0,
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

// Tua watchlist (17 coppie su EUR, senza BTC ed ETH)
const customWatchlistSymbols = [
    'PEPE/EUR', 'SUI/EUR', 'SKI/EUR', 'SOL/EUR', 'HYPE/EUR',
    'AAVE/EUR', 'ALLO/EUR', 'WLD/EUR', 'NEAR/EUR', 'SEI/EUR',
    'LINK/EUR', 'GM/EUR', 'CRO/EUR', 'MNT/EUR', 'GRT/EUR',
    'UNI/EUR', 'ENA/EUR'
];

// Parametri Operativi
const ORDER_SIZE_EUR = 10;
const FIXED_TP_GROSS_PCT = 1.85;       // TP tetto massimo durante la spinta BTC
const TRAILING_ARM_GROSS_PCT = 1.25;
const TRAILING_FLOOR_GROSS_PCT = 0.85;
const TRAILING_PULLBACK_PCT = 0.30;
const STOP_LOSS_FAST_CUT_PCT = -1.35;

// Soglie Direzione BTC (spinta rialzista vs discesa/correzione)
const BTC_MIN_15M_RISE_PCT = 0.18;     // Spinta 15m minima di BTC per comprare altcoin
const BTC_MIN_5M_RISE_PCT = 0.04;      // Candela 5m di BTC in salita
const BTC_PULLBACK_5M_PCT = -0.06;     // Correzione/calata immediata su 5m di BTC -> chiude le altcoin
const BTC_PULLBACK_15M_PCT = -0.10;    // Correzione/calata su 15m di BTC -> chiude le altcoin

// Order Book & Filtri Altcoin
const MAX_ALLOWED_SPREAD_PCT = 0.45;
const MIN_BOOK_DEPTH_EUR = 150;
const MIN_TRACKED_POSITION_EUR = 1.50;
const MIN_COIN_AMOUNT_FLOOR = 0.002;
const MIN_ROOM_TO_RESISTANCE_PCT = 1.40;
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
                    <th style="padding:8px;">Quantità</th>
                    <th style="padding:8px;">Carico</th>
                    <th style="padding:8px;">Attuale</th>
                    <th style="padding:8px;">Valore €</th>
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
            <head><title>Cryptobot39 - Altcoin su Trade BTC</title></head>
            <body style="font-family: Arial; padding: 20px; background: #111; color: #fff;">
                <h1>Cryptobot39 (Altcoin su Trade BTC: Sale = Compra / Scende o Corregge = Chiude) - ${botRunning ? 'ATTIVO' : 'FERMO'}</h1>
                <p style="font-size:18px;color:${semaforoColor};"><b>${btcState.label}</b></p>
                <p><b>Ultima attività:</b> ${lastLog}</p>
                <p><b>Regola:</b> Acquisti ${btcState.canBuy ? 'ATTIVI (BTC in spinta)' : 'BLOCCATI'} | Chiusura posizioni se BTC scende/corregge: ${btcState.closeOpenPositions ? 'ATTIVA' : 'NO'} | TP Tetto: +${FIXED_TP_GROSS_PCT}% | Stop: ${STOP_LOSS_FAST_CUT_PCT}%</p>
                <h3>Posizioni Già Aperte (>= €${MIN_TRACKED_POSITION_EUR.toFixed(2)})</h3>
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

// ================= MOTORE REGOLA BTC: SALE = COMPRA ALTCOIN / SCENDE O CORREGGE = CHIUDE =================

async function evaluateBitcoinMasterSignal() {
    const btcSymbol = exchange.markets['BTC/EUR'] ? 'BTC/EUR' : (exchange.markets['XBT/EUR'] ? 'XBT/EUR' : null);
    if (!btcSymbol) {
        return {
            regime: 'CORRECTING',
            canBuy: false,
            closeOpenPositions: true,
            temp: 50,
            chg5mPct: 0,
            chg15mPct: 0,
            label: "BTC: ND -> NON COMPRO / CHIUDE POSIZIONI"
        };
    }

    try {
        const [btc5m, btc15m] = await Promise.all([
            exchange.fetchOHLCV(btcSymbol, '5m', undefined, 30),
            exchange.fetchOHLCV(btcSymbol, '15m', undefined, 30)
        ]);

        if (!btc5m || btc5m.length < 22 || !btc15m || btc15m.length < 22) {
            return {
                regime: 'CORRECTING',
                canBuy: false,
                closeOpenPositions: true,
                temp: 50,
                chg5mPct: 0,
                chg15mPct: 0,
                label: "BTC: Dati brevi -> NON COMPRO / CHIUDE POSIZIONI"
            };
        }

        const closes5m = btc5m.map(c => c[4]);
        const closes15m = btc15m.map(c => c[4]);
        const price = closes5m[closes5m.length - 1];
        const prev5mClose = closes5m[closes5m.length - 2];
        const price15mAgo = closes5m[closes5m.length - 4] || price;

        const chg5mPct = prev5mClose > 0 ? ((price - prev5mClose) / prev5mClose) * 100 : 0;
        const chg15mPct = price15mAgo > 0 ? ((price - price15mAgo) / price15mAgo) * 100 : 0;

        const ema9_5m = calculateEMA(closes5m, 9);
        const ema21_5m = calculateEMA(closes5m, 21);
        const ema9_15m = calculateEMA(closes15m, 9);
        const sar5m = calculateParabolicSAR(btc5m, 0.02, 0.2);
        const rsi5m = calculateRSI(closes5m, 14);

        const last5m = btc5m[btc5m.length - 1];
        const prev5m = btc5m[btc5m.length - 2];
        const isLastGreen = last5m[4] > last5m[1];
        const isLastRed = last5m[4] < last5m[1];
        const twoRed5m = isLastRed && prev5m[4] < prev5m[1];

        let temp = 50;
        if (chg15mPct >= 0.35) temp += 18;
        else if (chg15mPct >= 0.18) temp += 12;
        else if (chg15mPct <= -0.25) temp -= 22;
        else if (chg15mPct < 0) temp -= 12;

        if (ema9_5m && ema21_5m) {
            if (price > ema9_5m && ema9_5m >= ema21_5m) temp += 12;
            else if (price < ema9_5m) temp -= 14;
        }
        if (sar5m) temp += sar5m.isLong ? 8 : -10;
        if (isLastGreen) temp += 5;
        if (isLastRed) temp -= 5;
        if (twoRed5m) temp -= 8;
        temp = Math.max(0, Math.min(100, Math.round(temp)));

        // Rileva qualsiasi discesa o correzione di BTC
        const isBtcFallingOrCorrecting =
            chg5mPct <= BTC_PULLBACK_5M_PCT ||
            chg15mPct <= BTC_PULLBACK_15M_PCT ||
            (isLastRed && ema9_5m && price < ema9_5m) ||
            (sar5m && !sar5m.isLong) ||
            twoRed5m;

        // Condizione per comprare altcoin: BTC sta effettivamente salendo in spinta
        const isBtcRising =
            !isBtcFallingOrCorrecting &&
            chg15mPct >= BTC_MIN_15M_RISE_PCT &&
            chg5mPct >= BTC_MIN_5M_RISE_PCT &&
            isLastGreen &&
            ema9_5m && ema21_5m && price > ema9_5m && ema9_5m >= ema21_5m &&
            ema9_15m && price >= ema9_15m &&
            sar5m && sar5m.isLong &&
            rsi5m >= 52 && rsi5m <= 74;

        if (isBtcRising) {
            return {
                regime: 'RISING',
                canBuy: true,
                closeOpenPositions: false,
                temp,
                chg5mPct,
                chg15mPct,
                label: `BTC SALE (${chg5mPct >= 0 ? '+' : ''}${chg5mPct.toFixed(2)}% 5m | ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}% 15m) -> COMPRO ALTCOIN`
            };
        }

        if (isBtcFallingOrCorrecting) {
            return {
                regime: 'CORRECTING',
                canBuy: false,
                closeOpenPositions: true,
                temp,
                chg5mPct,
                chg15mPct,
                label: `BTC SCENDE/CORREGGE (${chg5mPct >= 0 ? '+' : ''}${chg5mPct.toFixed(2)}% 5m | ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}% 15m) -> CHIUDO POSIZIONI E NON COMPRO`
            };
        }

        // Fase piatta senza spinta: non compra e chiude posizioni se BTC perde supporto/momentum
        return {
            regime: 'FLAT',
            canBuy: false,
            closeOpenPositions: false,
            temp,
            chg5mPct,
            chg15mPct,
            label: `BTC IN PAUSA (${chg5mPct >= 0 ? '+' : ''}${chg5mPct.toFixed(2)}% 5m | ${chg15mPct >= 0 ? '+' : ''}${chg15mPct.toFixed(2)}% 15m) -> NON COMPRO`
        };
    } catch (e) {
        return {
            regime: 'CORRECTING',
            canBuy: false,
            closeOpenPositions: true,
            temp: 50,
            chg5mPct: 0,
            chg15mPct: 0,
            label: "BTC: Errore dati -> CHIUDO POSIZIONI E NON COMPRO"
        };
    }
}

// ================= SELEZIONE ALTCOIN IN SPINTA QUANDO BTC SALE =================

function evaluateAltcoinFollowSetup(ohlcv5m, ohlcv15m) {
    if (!ohlcv5m || ohlcv5m.length < 25 || !ohlcv15m || ohlcv15m.length < 25) {
        return { valid: false, score: 0, reason: "Dati insufficienti" };
    }

    const closes5m = ohlcv5m.map(c => c[4]);
    const highs5m = ohlcv5m.map(c => c[2]);
    const vols5m = ohlcv5m.map(c => c[5]);

    const closes15m = ohlcv15m.map(c => c[4]);
    const highs15m = ohlcv15m.map(c => c[2]);

    const currentPrice = closes5m[closes5m.length - 1];
    const prevClose5m = closes5m[closes5m.length - 2];
    const last5m = ohlcv5m[ohlcv5m.length - 1];

    // La coin deve spingere al rialzo adesso
    const isGreen5m = last5m[4] > last5m[1] && currentPrice > prevClose5m;
    if (!isGreen5m) {
        return { valid: false, score: 0, reason: "Candela 5m non in spinta" };
    }

    const ema9_5m = calculateEMA(closes5m, 9);
    const ema21_5m = calculateEMA(closes5m, 21);
    const ema9_15m = calculateEMA(closes15m, 9);
    const ema21_15m = calculateEMA(closes15m, 21);

    if (!ema9_5m || !ema21_5m || currentPrice <= ema9_5m || ema9_5m < ema21_5m) {
        return { valid: false, score: 0, reason: "EMA 5m non allineate" };
    }
    if (!ema9_15m || !ema21_15m || currentPrice < ema9_15m) {
        return { valid: false, score: 0, reason: "Sotto EMA9 15m" };
    }

    const sar5m = calculateParabolicSAR(ohlcv5m, 0.02, 0.2);
    if (!sar5m || !sar5m.isLong) {
        return { valid: false, score: 0, reason: "SAR 5m non long" };
    }

    const rsi5m = calculateRSI(closes5m, 14);
    const rsi15m = calculateRSI(closes15m, 14);
    if (rsi5m < 48 || rsi5m >= 66 || rsi15m >= 68) {
        return { valid: false, score: 0, reason: `RSI fuori finestra (${rsi5m.toFixed(0)}/${rsi15m.toFixed(0)})` };
    }

    const avgVol5m = vols5m.slice(-8, -1).reduce((a, b) => a + b, 0) / 7;
    const curVol = last5m[5] || 0;
    const volRatio = avgVol5m > 0 ? curVol / avgVol5m : 1;
    if (volRatio < 0.90) {
        return { valid: false, score: 0, reason: `Volumi bassi (${volRatio.toFixed(1)}x)` };
    }

    const res5m = Math.max(...highs5m.slice(-12, -1));
    const res15m = Math.max(...highs15m.slice(-12, -1));
    const room5m = res5m > currentPrice ? ((res5m - currentPrice) / currentPrice) * 100 : 999;
    const room15m = res15m > currentPrice ? ((res15m - currentPrice) / currentPrice) * 100 : 999;
    const nearestResPct = Math.min(room5m, room15m);

    if (nearestResPct < MIN_ROOM_TO_RESISTANCE_PCT) {
        return { valid: false, score: 0, reason: `Resistenza vicina (+${nearestResPct.toFixed(2)}%)` };
    }

    // Spinta relativa recente della coin per dare priorità a quelle che spingono di più
    const chgAlt5mPct = prevClose5m > 0 ? ((currentPrice - prevClose5m) / prevClose5m) * 100 : 0;

    let score = 0;
    score += Math.max(0, chgAlt5mPct) * 2.5;
    score += Math.min(3, volRatio);
    score += (rsi5m >= 52 && rsi5m <= 62) ? 2.0 : 1.0;
    score += (ema9_15m > ema21_15m) ? 2.0 : 1.0;
    score += Math.min(2.5, nearestResPct);

    return {
        valid: true,
        score,
        reason: `Spinta ${chgAlt5mPct >= 0 ? '+' : ''}${chgAlt5mPct.toFixed(2)}% + EMA9>21 + SAR Long + Vol ${volRatio.toFixed(1)}x + Spazio +${nearestResPct.toFixed(1)}%`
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
            return { ok: false, bestBid, bestAsk, spreadPct, depthEur, reason: `Profondità bassa (€${depthEur.toFixed(0)})` };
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

                // 1. CONTROLLO PRIMARIO SU BTC
                btcState = await evaluateBitcoinMasterSignal();

                const balance = await exchange.fetchBalance();
                let eurBalance = balance.free['EUR'] || balance.free['ZEUR'] || 0;
                console.log(`[${now}] Saldo EUR: €${eurBalance.toFixed(2)} | ${btcState.label}`);

                const totalBalances = balance.total || {};
                const assetKeys = Object.keys(totalBalances).filter(rawCurrency => {
                    if (isExcludedAsset(rawCurrency)) return false;
                    const amt = totalBalances[rawCurrency] || 0;
                    if (amt <= MIN_COIN_AMOUNT_FLOOR) return false;
                    return !isExcludedAsset(normalizeAssetCode(rawCurrency));
                });

                // 2. GESTIONE POSIZIONI APERTE: SE BTC SCENDE O CORREGGE -> CHIUDE LE POSIZIONI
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
                        let statusLabel = btcState.canBuy ? "BTC SALE: SPINGO" : "BTC IN PAUSA";
                        let isEmergency = false;

                        if (profitPercentage <= STOP_LOSS_FAST_CUT_PCT) {
                            shouldClose = true;
                            closeReason = `STOP LOSS (${STOP_LOSS_FAST_CUT_PCT}%)`;
                            statusLabel = "STOP LOSS";
                            isEmergency = true;
                        }
                        else if (btcState.closeOpenPositions) {
                            shouldClose = true;
                            closeReason = `BTC SCENDE/CORREGGE -> CHIUDO POSIZIONE (${profitPercentage >= 0 ? '+' : ''}${profitPercentage.toFixed(2)}%)`;
                            statusLabel = "CHIUSURA SU BTC";
                            isEmergency = true;
                        }
                        else if (profitPercentage >= FIXED_TP_GROSS_PCT) {
                            shouldClose = true;
                            closeReason = `TP TETTO (+${FIXED_TP_GROSS_PCT}%)`;
                            statusLabel = "TP RAGGIUNTO";
                        }
                        else if (peakProfitPct >= TRAILING_ARM_GROSS_PCT) {
                            const trailingStopLevel = Math.max(TRAILING_FLOOR_GROSS_PCT, peakProfitPct - TRAILING_PULLBACK_PCT);
                            if (profitPercentage <= trailingStopLevel) {
                                shouldClose = true;
                                closeReason = `TRAILING STOP (picco +${peakProfitPct.toFixed(2)}%)`;
                                statusLabel = "TRAILING";
                            }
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
                        openSummaryList.push(`${symbol} (€${posEur.toFixed(2)}, ${profitPercentage >= 0 ? '+' : ''}${profitPercentage.toFixed(2)}%, ${statusLabel})`);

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

                // 3. COMPRA ALTCOIN SOLO QUANDO BTC SALE
                if (!btcState.canBuy) {
                    lastLog = `${btcState.label}`;
                    await new Promise(resolve => setTimeout(resolve, 15000));
                    continue;
                }

                if (eurBalance < 5) {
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
                        if (!ohlcv5m || ohlcv5m.length < 25 || !ohlcv15m || ohlcv15m.length < 25) continue;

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

                // Ordina per spinta e qualità per privilegiare le altcoin che spingono di più
                candidates.sort((a, b) => b.setup.score - a.setup.score);

                for (const cand of candidates) {
                    if (eurBalance < 5) break;

                    const bookEval = await evaluateOrderBookForExecution(cand.symbol, 'buy');
                    if (!bookEval.ok) {
                        console.log(`[Book Filtro Buy] ${cand.symbol} saltato: ${bookEval.reason}`);
                        continue;
                    }

                    const targetInvestmentSize = Math.min(ORDER_SIZE_EUR, eurBalance);
                    const refPrice = bookEval.bestAsk > 0 ? bookEval.bestAsk : cand.currentPrice;
                    const rawAmount = targetInvestmentSize / refPrice;
                    const formattedAmount = Number(exchange.amountToPrecision(cand.symbol, rawAmount));

                    if (!formattedAmount || formattedAmount <= 0) continue;

                    console.log(`[BTC SALE -> BUY ALTCOIN] ~€${targetInvestmentSize} su ${cand.symbol} (Score ${cand.setup.score.toFixed(1)}) | ${cand.setup.reason}`);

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

                        console.log(`[BUY MARKET OK] Acquistati ~€${spentEur.toFixed(2)} di ${cand.symbol} @ €${execPrice}`);
                        lastLog = `BTC in spinta -> Acquistati ~€${spentEur.toFixed(2)} di ${cand.symbol}`;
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
    console.log(`Server Altcoin su Trade BTC in ascolto sulla porta ${PORT}`);
    setTimeout(() => {
        runBotLoop();
    }, 3000);
});
