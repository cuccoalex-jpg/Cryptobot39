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
            exchange.fetchOHLCV(btcSymbol, '15m
