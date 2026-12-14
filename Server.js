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
let lastLog = "Bot Altcoin su BTC avviato: Tolleranza correzioni fisiologiche per puntare al profitto, chiusura su discesa reale BTC o perdita spinta in utile.";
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

// Tua watchlist (17 coppie su EUR, senza BTC ed ETH)
const customWatchlistSymbols = [
    'PEPE/EUR', 'SUI/EUR', 'SKI/EUR', 'SOL/EUR', 'HYPE/EUR',
    'AAVE/EUR', 'ALLO/EUR', 'WLD/EUR', 'NEAR/EUR', 'SEI/EUR',
    'LINK/EUR', 'GM/EUR', 'CRO/EUR', 'MNT/EUR', 'GRT/EUR',
    'UNI/EUR', 'ENA/EUR'
];

// Parametri Operativi (tollera le normali correzioni per arrivare a target)
const MIN_EUR_RESERVE = 1.00;
const MIN_PROFIT_TAKE_PCT = 1.35;      // Soglia utile per incassare quando BTC frena/corregge
const FIXED_TP_GROSS_PCT = 1.85;       // TP lordo obiettivo
const TRAILING_ARM_GROSS_PCT = 1.25;   // Attiva trailing sopra +1.25%
const TRAILING_FLOOR_GROSS_PCT = 0.85; // Pavimento minimo trailing
const TRAILING_PULLBACK_PCT = 0.35;    // Margine di respiro dal picco
const STOP_LOSS_FAST_CUT_PCT = -1.35;  // Stop loss / fast cut

// Soglie BTC tarate per non chiudere su micro-correzioni normali
const BTC_MIN_15M_RISE_PCT = 0.
