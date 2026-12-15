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
let lastLog = "Bot Scanner Kraken avviato: book bilanciato, doppio ingresso (minimi/Fib + spinta volumi) e TP adattivo.";
let scannedSymbolsCount = 0;
let activeMoversCount = 0;

let marketContext = {
    regime: 'LATERALE', // 'FAVOREVOLE' | 'LATERALE' | 'SFAVOREVOLE'
    canBuy: false,
    dynamicTpPct: 1.35,
    trailingArmPct: 0.95,
    trailingFloorPct: 0.60,
    trailingPullbackPct: 0.35,
    label: "MERCATO: IN ANALISI"
};

let activePositions = {};
let stoppedSymbolsCooldown = {};

// Escludiamo BTC, ETH, EUR e stablecoin; le altcoin vengono scelte dinamicamente su Kraken
const excludedAssets = new Set([
    'BTC', 'XBT', 'XXBT',
    'ETH', 'XETH',
    'EUR', 'ZEUR', 'USDC', 'EURC', 'USDT', 'DAI', 'PYUSD', 'KFEE', 'ZUSD'
]);

const MIN_EUR_RESERVE = 1.00;
const STOP_LOSS_PCT = -1.45;
const MAX_ALLOWED_SPREAD_PCT = 1.15;
const MIN_BOOK_DEPTH_EUR = 30;
const MIN_TRACKED_POSITION_EUR = 1.00;
const MIN_COIN_AMOUNT_FLOOR = 0.0005;
const SYMBOL_STOP_COOLDOWN_MS = 15 * 60 * 1000;

// Screening coppie EUR in movimento
const TOP_MOVERS_TO_ANALYZE = 40;
const MIN_RECENT_RANGE_PCT = 0.55;
const MIN_QUOTE_VOLUME_EUR = 1000;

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
    const color = marketContext.regime === 'FAVOREVOLE'
        ? '#4ade80'
        : (marketContext.regime === 'LATERALE' ? '#facc15' : '#f87171');

    res.send(`
        <html>
            <head><title>Cryptobot39 - Scanner Kraken Dinamico</title></head>
            <body style="font-family: Arial; padding: 20px; background: #111; color: #fff;">
                <h1>Cryptobot39 (Auto-Scanner Kraken + Book Bilanciato + TP Dinamico) - ${botRunning ? 'ATTIVO' : 'FERMO'}</h1>
                <p style="font-size:18px;color:${color};"><b>${marketContext.label}</b></p>
                <p><b>Ultima attivita:</b> ${lastLog}</p>
                <p><b>Regime:</b> ${marketContext.regime} | <b>Acquisti:</b> ${marketContext.canBuy ? 'ATTIVI' : 'BLOCCATI'} | <b>TP Dinamico:</b> +${marketContext.dynamicTpPct.toFixed(2)}% | <b>Movers attivi:</b> ${activeMoversCount}/${scannedSymbolsCount}</p>
                <h3>Posizioni Aperte (>= EUR ${MIN_TRACKED_POSITION_EUR.toFixed(2)})</h3>
                ${renderOpenPositionsHtml()}
            </body>
        </html>
    `);
});

app.get('/api/positions', (req, res) => {
    res.json({ success: true, marketContext, positions: activePositions });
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

// ================= SCREENING VELOCE DELLE COPPIE IN MOVIMENTO =================

function selectActiveMoversFromTickers(allEurAltSymbols, tickersMap) {
    const movers = [];

    for (const symbol of allEurAltSymbols) {
        if (stoppedSymbolsCooldown[symbol] && Date.now() < stoppedSymbolsCooldown[symbol]) continue;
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
        const activityScore = rangePct * 1.4 + pct * 1.3 + Math.min(4, quoteVol / 4000);

        if (quoteVol >= MIN_QUOTE_VOLUME_EUR && (rangePct >= MIN_RECENT_RANGE_PCT || pct >= MIN_RECENT_RANGE_PCT)) {
            movers.push({ symbol, activityScore, rangePct, quoteVol });
        }
    }

    movers.sort((a, b) => b.activityScore - a.activityScore);
    return movers.slice(0, TOP_MOVERS_TO_ANALYZE).map(m => m.symbol);
}

// ================= FIBONACCI & CONTESTO MERCATO =================

function computeFibonacciRange(ohlcv, lookback = 36) {
    if (!ohlcv || ohlcv.length < 8) return null;
    const slice = ohlcv.slice(-Math.min(lookback, ohlcv.length));
    const highs = slice.map(c => c[2]).filter(v => typeof v === 'number' && v > 0);
    const lows = slice.map(c => c[3]).filter(v => typeof v === 'number' && v > 0);
    if (highs.length === 0 || lows.length === 0) return null;

    const rangeHigh = Math.max(...highs);
    const rangeLow = Math.min(...lows);
    const span = rangeHigh - rangeLow;
    if (span <= 0) return null;

    const fib0236 = rangeHigh - span * 0.236;
    const fib0382 = rangeHigh - span * 0.382;
    const fib0500 = rangeHigh - span * 0.500;
    const fib0618 = rangeHigh - span * 0.618;
    const fib0786 = rangeHigh - span * 0.786;

    const curPrice = slice[slice.length - 1][4];
    const distToLowPct = ((curPrice - rangeLow) / rangeLow) * 100;
    const upsideToHighPct = rangeHigh > curPrice ? ((rangeHigh - curPrice) / curPrice) * 100 : 0;

    return {
        rangeHigh,
        rangeLow,
        fib0236,
        fib0382,
        fib0500,
        fib0618,
        fib0786,
        distToLowPct,
        upsideToHighPct
    };
}

async function evaluateMarketRegime() {
    const btcSymbol = exchange.markets['BTC/EUR'] ? 'BTC/EUR' : (exchange.markets['XBT/EUR'] ? 'XBT/EUR' : null);
    if (!btcSymbol) {
        return {
            regime: 'LATERALE',
            canBuy: true,
            dynamicTpPct: 1.35,
            trailingArmPct: 0.95,
            trailingFloorPct: 0.60,
            trailingPullbackPct: 0.35,
            label: "MERCATO LATERALE (BTC non rilevato) -> TP +1.35%"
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

        const chg1hPct = p15Prev4 > 0 ? ((p15Now - p15Prev4) / p15Prev4) * 100 : 0;
        const chg3hPct = p1hPrev3 > 0 ? ((p1hNow - p1hPrev3) / p1hPrev3) * 100 : 0;

        if (chg1hPct <= -0.80 || chg3hPct <= -1.50) {
            return {
                regime: 'SFAVOREVOLE',
                canBuy: false,
                dynamicTpPct: 0.95,
                trailingArmPct: 0.65,
                trailingFloorPct: 0.40,
                trailingPullbackPct: 0.25,
                label: `MERCATO SFAVOREVOLE (BTC 1h ${chg1hPct.toFixed(2)}% | 3h ${chg3hPct.toFixed(2)}%) -> NO NUOVI BUY, TP +0.95%`
            };
        }

        if (chg1hPct >= 0.35 && chg3hPct >= 0.40) {
            return {
                regime: 'FAVOREVOLE',
                canBuy: true,
                dynamicTpPct: 3.20,
                trailingArmPct: 1.45,
                trailingFloorPct: 0.95,
                trailingPullbackPct: 0.55,
                label: `MERCATO FAVOREVOLE (BTC 1h +${chg1hPct.toFixed(2)}% | 3h +${chg3hPct.toFixed(2)}%) -> BUY ATTIVI, TP +3.20% / TRAIL LARGO`
            };
        }

        return {
            regime: 'LATERALE',
            canBuy: true,
            dynamicTpPct: 1.35,
            trailingArmPct: 0.95,
            trailingFloorPct: 0.60,
            trailingPullbackPct: 0.35,
            label: `MERCATO LATERALE (BTC 1h ${chg1hPct >= 0 ? '+' : ''}${chg1hPct.toFixed(2)}% | 3h ${chg3hPct >= 0 ? '+' : ''}${chg3hPct.toFixed(2)}%) -> BUY ATTIVI, TP +1.35%`
        };
    } catch (e) {
        return {
            regime: 'LATERALE',
            canBuy: true,
            dynamicTpPct: 1.35,
            trailingArmPct: 0.95,
            trailingFloorPct: 0.60,
            trailingPullbackPct: 0.35,
            label: "MERCATO LATERALE (fallback) -> TP +1.35%"
        };
    }
}

// ================= RICERCA ALTCOIN: MINIMO/FIB + ASSORBIMENTO O SPINTA VOLUMI =================

function scoreAltcoinSetup(ohlcv5m, ohlcv15m, regime) {
    if (!ohlcv5m || ohlcv5m.length < 18 || !ohlcv15m || ohlcv15m.length < 10) {
        return { valid: false, score: 0, reason: "Dati insufficienti" };
    }

    const fib = computeFibonacciRange(ohlcv15m, 28);
    if (!fib) return { valid: false, score: 0, reason: "Range Fibonacci non valido" };

    const lastCandle = ohlcv5m[ohlcv5m.length - 1];
    const prevCandle = ohlcv5m[ohlcv5m.length - 2];

    const [ts, openP, highP, lowP, closeP, volP] = lastCandle;
    const [pTs, pOpenP, pHighP, pLowP, pCloseP, pVolP] = prevCandle;

    if (!closeP || closeP <= 0) return { valid: false, score: 0, reason: "Prezzo non valido" };

    const vols = ohlcv5m.slice(-10, -1).map(c => c[5] || 0);
    const avgVol = vols.reduce((a, b) => a + b, 0) / Math.max(1, vols.length);
    const volRatio = avgVol > 0 ? (volP || 0) / avgVol : 0;

    if (volRatio < 1.10) {
        return { valid: false, score: 0, reason: `Volumi bassi (${volRatio.toFixed(2)}x)` };
    }

    const lows5m = ohlcv5m.map(c => c[3]).filter(v => v > 0);
    const minAbsRecent = Math.min(...lows5m.slice(-24));
    const distFromAbsLowPct = ((closeP - minAbsRecent) / minAbsRecent) * 100;

    const isNearLowOrFib = distFromAbsLowPct <= 2.30 || closeP <= fib.fib0382 * 1.01;

    const isRedCandle = closeP < openP;
    const bodySize = Math.abs(closeP - openP);
    const lowerWick = Math.min(openP, closeP) - lowP;
    const upperWick = highP - Math.max(openP, closeP);
    const totalRange = Math.max(1e-12, highP - lowP);

    const prevIsRed = pCloseP < pOpenP;
    const prevLowerWick = Math.min(pOpenP, pCloseP) - pLowP;

    const redBreakBought =
        (isRedCandle && (lowerWick >= bodySize * 0.65 || (lowerWick / totalRange) >= 0.25)) ||
        (prevIsRed && prevLowerWick >= Math.abs(pCloseP - pOpenP) * 0.65 && closeP >= pLowP * 1.001);

    const setupDipReversal = isNearLowOrFib && redBreakBought;

    const chg5mPct = pCloseP > 0 ? ((closeP - pCloseP) / pCloseP) * 100 : 0;
    const setupMomentumBreak =
        (regime === 'FAVOREVOLE' || regime === 'LATERALE') &&
        closeP > openP &&
        chg5mPct >= 0.35 &&
        volRatio >= 1.45 &&
        fib.upsideToHighPct >= 0.80;

    if (!setupDipReversal && !setupMomentumBreak) {
        return { valid: false, score: 0, reason: "Nessun setup valido (dip o spinta volumi)" };
    }

    let score = 0;
    score += Math.min(4.0, volRatio * 1.4);
    if (setupDipReversal) {
        score += Math.max(0, 2.5 - distFromAbsLowPct) * 1.6;
        score += (lowerWick / totalRange) * 3.5;
        if (closeP <= fib.fib0618 * 1.015) score += 1.5;
    }
    if (setupMomentumBreak) {
        score += Math.min(4.0, chg5mPct * 1.8);
        if (upperWick < bodySize * 0.5) score += 1.0;
    }

    const modeTag = setupDipReversal ? 'DIP+ASSORB' : 'SPINTA+VOL';
    return {
        valid: true,
        score,
        reason: `${modeTag} | Low +${distFromAbsLowPct.toFixed(2)}% | Fib0.618 ${fib.fib0618.toFixed(5)} | Vol ${volRatio.toFixed(2)}x`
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

                // 1. Gestione posizioni aperte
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
                        let peakProfitPct = 0;

                        if (activePositions[symbol] && activePositions[symbol].entryPrice) {
                            entryPrice = activePositions[symbol].entryPrice;
                            entryTime = activePositions[symbol].time || Date.now();
                            peakProfitPct = activePositions[symbol].peakProfitPct || 0;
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

                        const profitPct = ((currentPrice - entryPrice) / entryPrice) * 100;
                        if (profitPct > peakProfitPct) peakProfitPct = profitPct;

                        let shouldClose = false;
                        let closeReason = "";
                        let statusLabel = `${marketContext.regime} (TP +${marketContext.dynamicTpPct.toFixed(2)}%)`;
                        let isEmergency = false;

                        if (profitPct <= STOP_LOSS_PCT) {
                            shouldClose = true;
                            closeReason = `STOP LOSS (${STOP_LOSS_PCT}%)`;
                            statusLabel = "STOP LOSS";
                            isEmergency = true;
                        } else if (profitPct >= marketContext.dynamicTpPct) {
                            shouldClose = true;
                            closeReason = `TP DINAMICO (+${marketContext.dynamicTpPct.toFixed(2)}%)`;
                            statusLabel = "TP RAGGIUNTO";
                        } else if (peakProfitPct >= marketContext.trailingArmPct) {
                            const stopTrail = Math.max(
                                marketContext.trailingFloorPct,
                                peakProfitPct - marketContext.trailingPullbackPct
                            );
                            if (profitPct <= stopTrail) {
                                shouldClose = true;
                                closeReason = `TRAILING STOP (picco +${peakProfitPct.toFixed(2)}%)`;
                                statusLabel = "TRAILING";
                            }
                        } else if (marketContext.regime === 'SFAVOREVOLE' && profitPct >= 0.50) {
                            shouldClose = true;
                            closeReason = `MERCATO SFAVOREVOLE -> INCASSO (+${profitPct.toFixed(2)}%)`;
                            statusLabel = "USCITA SFAVOREVOLE";
                            isEmergency = true;
                        }

                        activePositions[symbol] = {
                            entryPrice,
                            currentPrice,
                            amount: freeAmt,
                            pnlPct: profitPct,
                            peakProfitPct,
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
                            const sellRes = await exchange.createMarketSellOrder(symbol, sellAmt > 0 ? sellAmt : freeAmt);
                            console.log(`[SELL OK] ${symbol} (${closeReason}) ID: ${sellRes.id}`);
                            lastLog = `Venduto ${symbol} (${closeReason})`;

                            delete activePositions[symbol];
                            totalBalances[cleanCurr] = 0;
                            if (isEmergency && profitPct <= STOP_LOSS_PCT) {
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

                // 2. Screening rapido via fetchTickers per analizzare solo chi si muove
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
                    try {
                        const baseCurr = normalizeAssetCode(symbol.split('/')[0]);
                        if (isExcludedAsset(baseCurr)) continue;

                        const [ohlcv5m, ohlcv15m] = await Promise.all([
                            exchange.fetchOHLCV(symbol, '5m', undefined, 30),
                            exchange.fetchOHLCV(symbol, '15m', undefined, 30)
                        ]);
                        if (!ohlcv5m || ohlcv5m.length < 18 || !ohlcv15m || ohlcv15m.length < 10) continue;

                        const curPrice = ohlcv5m[ohlcv5m.length - 1][4];
                        const heldAmt = Object.keys(totalBalances)
                            .filter(k => normalizeAssetCode(k) === baseCurr)
                            .reduce((sum, k) => sum + (totalBalances[k] || 0), 0);

                        if (isMeaningfulHolding(heldAmt, curPrice)) continue;

                        const setup = scoreAltcoinSetup(ohlcv5m, ohlcv15m, marketContext.regime);
                        if (setup.valid) {
                            candidates.push({ symbol, baseCurr, curPrice, setup });
                        }
                    } catch (e) {}
                }

                candidates.sort((a, b) => b.setup.score - a.setup.score);
                console.log(`[${now}] EUR: ${eurBalance.toFixed(2)} | Movers: ${activeMoversCount}/${scannedSymbolsCount} | Candidati: ${candidates.length} | ${marketContext.label}`);

                for (const cand of candidates) {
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

                    const refPrice = buyBook.bestAsk > 0 ? buyBook.bestAsk : cand.curPrice;
                    const rawAmount = availableNow / refPrice;
                    const formattedAmount = Number(exchange.amountToPrecision(cand.symbol, rawAmount));
                    if (!formattedAmount || formattedAmount <= 0) continue;

                    console.log(`[MOVER BUY] ${cand.symbol} EUR ${availableNow.toFixed(2)} (Score ${cand.setup.score.toFixed(1)}) | ${cand.setup.reason}`);

                    try {
                        const order = await exchange.createMarketBuyOrder(cand.symbol, formattedAmount);
                        const execPrice = (typeof order?.average === 'number' && order.average > 0) ? order.average : refPrice;
                        const execAmount = (typeof order?.filled === 'number' && order.filled > 0) ? order.filled : formattedAmount;
                        const spent = execAmount * execPrice;

                        activePositions[cand.symbol] = {
                            entryPrice: execPrice,
                            currentPrice: execPrice,
                            amount: execAmount,
                            pnlPct: 0,
                            peakProfitPct: 0,
                            exitDecision: `${marketContext.regime} (TP +${marketContext.dynamicTpPct.toFixed(2)}%)`,
                            time: Date.now()
                        };
                        totalBalances[cand.baseCurr] = (totalBalances[cand.baseCurr] || 0) + execAmount;
                        eurBalance = Math.max(0, eurBalance - spent);
                        lastLog = `Comprato ${cand.symbol} per EUR ${spent.toFixed(2)} (${cand.setup.reason})`;
                        await new Promise(resolve => setTimeout(resolve, 2000));
                    } catch (buyErr) {
                        console.log(`[ERRORE BUY ${cand.symbol}]:`, buyErr.message);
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
    console.log(`Server Movers Kraken Dinamico in ascolto sulla porta ${PORT}`);
    setTimeout(() => {
        runBotLoop();
    }, 3000);
});
