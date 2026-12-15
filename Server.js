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
                    <th style="padding:8px;">Valore
