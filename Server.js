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
let lastLog = "Bot Affinato avviato: Solo Watchlist, No BTC/ETH, Semaforo BTC + Giro di Boa Reattivo (10€).";
let activeWatchlist = [];
let btcGuardStatus = "Verifica BTC...";

let activePositions = {};
let stoppedSymbolsCooldown = {};
let lastBuyTimestamp = 0;

// Escludiamo esplicitamente BTC (XBT) ed ETH (XETH) oltre a EUR e stablecoin (mai acquistati né gestiti)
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

// Parametri Operativi (apertura illimitata fino a TP, giro di boa, trailing o Stop Loss / Fast Cut)
const ORDER_SIZE_EUR = 10;
const FIXED_TP_GROSS_PCT = 1.70;

// Trailing stop allineato agli ordini immediati (sopra commissioni A/R ~0.80%)
const TRAILING_ARM_GROSS_PCT = 1.15;
const TRAILING_FLOOR_GROSS_PCT = 0.88;
const TRAILING_PULLBACK_PCT = 0.22;

// Giro di Boa affinato: appena fa lo spunto sopra soglia commissioni e inizia a tornare indietro, incassa subito
const EARLY_REVERSAL_MIN_GROSS_PCT = 0.90;
const EARLY_REVERSAL_PEAK_MIN_PCT = 1.00;
const EARLY_REVERSAL_PULLBACK_PCT = 0.16;

// Stop loss / fast cut di invalidazione
const STOP_LOSS_FAST_CUT_PCT = -1.35;

// Order Book: controllo spread, profondità e muro in vendita (ask) vicino
const MAX_ALLOWED_
