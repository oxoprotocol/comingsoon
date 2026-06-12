// server.js - OXO Relayer (BTC <-> ETH Köprü)
// ✅ GÜVENLİK PAKETİ: Webhook auth, retryFailed auth, BTC TX doğrulama eklendi.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { Low } = require('lowdb');
const { JSONFile } = require('lowdb/node');
const ethers = require("ethers");
const { JsonRpcProvider, Wallet, Contract, toBigInt } = ethers;
const arrayify = ethers.getBytes;
const hashMessage = ethers.hashMessage;
const recoverAddress = ethers.recoverAddress;

const axios = require("axios");
const crypto = require('crypto');
const WebSocket = require('ws');
const bitcoin = require('bitcoinjs-lib');
const { ECPairFactory } = require('ecpair');
const ecc = require('@bitcoinerlab/secp256k1');
const tinysecp = require('tiny-secp256k1');

const db = require('./db');
const {
    BRIDGE_V3_ABI,
    computeDepositId,
    confirmationsFromStatus,
    satoshisToOxoBtcUnits,
    txidToBytes32,
} = require('./lib/bridgeV3');
const { deriveDepositAddress } = require('./lib/btcDepositAddress');
const { getMissingProductionConfig } = require('./lib/productionConfig');
const { createClient } = require('@supabase/supabase-js');
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY)
    : null;

function loadDeploymentManifest() {
    const network = process.env.DEPLOYMENT_NETWORK || process.env.NETWORK || 'sepolia';
    const file = path.join(__dirname, '..', 'deployments', `${network}.json`);
    try {
        const manifest = JSON.parse(require('fs').readFileSync(file, 'utf8'));
        return {
            contracts: manifest.contracts || {},
            config: manifest.config || {},
        };
    } catch {
        return { contracts: {}, config: {} };
    }
}

const DEPLOYMENT = loadDeploymentManifest();
const DEPLOYMENT_CONTRACTS = DEPLOYMENT.contracts;

const ECPair = ECPairFactory(ecc);
bitcoin.initEccLib(ecc);

const app = express();
app.set('trust proxy', 1); // Ngrok / reverse proxy desteği
const PORT = process.env.PORT || 3001;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);

app.use(cors({
    origin(origin, callback) {
        if (!origin) return callback(null, true);
        if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
        return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
}));

// =================================================================================
// ✅ RATE LIMITING — Brute force ve spam koruması
// =================================================================================

// /login: IP başına 15 dakikada max 20 istek
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: { error: 'Çok fazla istek. 15 dakika sonra tekrar deneyin.' },
    standardHeaders: true,
    legacyHeaders: false,
});

// /deposit-status: 1 dakikada max 120 istek (frontend 30s'de bir poll eder)
const statusLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    message: { error: 'Çok fazla istek.' },
    standardHeaders: true,
    legacyHeaders: false,
});

// /webhook: 1 dakikada max 60 istek (BlockCypher yoğun gönderebilir)
const webhookLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    message: { error: 'Webhook rate limit aşıldı.' },
    standardHeaders: true,
    legacyHeaders: false,
});

// /retryFailed: 1 saatte max 10 istek (admin endpoint, seyrek kullanılır)
const retryLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 10,
    message: { error: 'Retry rate limit aşıldı.' },
    standardHeaders: true,
    legacyHeaders: false,
});

// /api/waitlist: IP başına 1 saatte max 5 kayıt
const waitlistLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 5,
    message: { error: 'Çok fazla kayıt denemesi. 1 saat sonra tekrar deneyin.' },
    standardHeaders: true,
    legacyHeaders: false,
});

// =================================================================================
// ✅ GÜVENLİK: Webhook endpoint'i için raw body lazım (imza doğrulaması için)
// Diğer endpoint'ler için JSON parser kullan
// =================================================================================
app.use((req, res, next) => {
    if (req.path === '/webhook') {
        express.raw({ type: 'application/json' })(req, res, next);
    } else {
        express.json()(req, res, next);
    }
});

app.get('/', (req, res) => res.status(200).send("Relayer Server Aktif."));

// =================================================================================
// LOWDB FALLBACK KURULUMU
// (Yalnızca DATABASE_URL tanımlı değilse / db.connect() başarısız olursa kullanılır)
// =================================================================================
let usersDB, processedTXsDB, failedTXsDB, waitlistDB, redeemTXsDB;
const inFlight    = new Set();
const mintQueue = [];
const mintQueued = new Map();
const confirmationPolls = new Set();
let mintActiveCount = 0;
const redeemInFlight = new Set(); // çift execution koruması (redeemHash bazlı)
let mempoolWS = null;

// ── Redeem watchdog: block checkpoint ve metrikler ────────────────
const CHECKPOINT_PATH = path.join(__dirname, 'redeem_checkpoint.json');
let lastRedeemBlock = 0; // kalıcı checkpoint'ten yüklenir

const redeemMetrics = {
    lastSuccessfulAt: null,    // son başarılı redeem timestamp
    totalProcessed:   0,       // toplam başarılı redeem sayısı
    totalFailed:      0,       // toplam başarısız redeem sayısı
    scanCount:        0,       // kaç kez tarama yapıldı
};

function loadCheckpoint() {
    try {
        const raw = require('fs').readFileSync(CHECKPOINT_PATH, 'utf8');
        const parsed = JSON.parse(raw);
        lastRedeemBlock = parsed.lastBlock || 0;
        console.log(`[WATCHDOG] Checkpoint yüklendi: block ${lastRedeemBlock}`);
    } catch {
        lastRedeemBlock = 0;
        console.log('[WATCHDOG] Checkpoint dosyası yok, 0\'dan başlıyor.');
    }
}

function saveCheckpoint(blockNumber) {
    try {
        require('fs').writeFileSync(CHECKPOINT_PATH, JSON.stringify({ lastBlock: blockNumber }));
    } catch (e) {
        console.warn('[WATCHDOG] Checkpoint yazılamadı:', e.message);
    }
}
let wsReconnectDelay = 5000;
const WS_MAX_DELAY = 60000;

async function setupLowDB() {
    if (IS_PRODUCTION) {
        console.error('Production requires DATABASE_URL/PostgreSQL; LowDB fallback is disabled.');
        process.exit(1);
    }

    const usersAdapter = new JSONFile(path.join(__dirname, 'users.json'));
    usersDB = new Low(usersAdapter, { users: [] });
    await usersDB.read();

    const processedTXsAdapter = new JSONFile(path.join(__dirname, 'processed_txs.json'));
    processedTXsDB = new Low(processedTXsAdapter, { processedTXs: [] });
    await processedTXsDB.read();

    const failedTXsAdapter = new JSONFile(path.join(__dirname, 'failed_txs.json'));
    failedTXsDB = new Low(failedTXsAdapter, { failedTXs: [] });
    await failedTXsDB.read();

    const waitlistAdapter = new JSONFile(path.join(__dirname, 'waitlist.json'));
    waitlistDB = new Low(waitlistAdapter, { emails: [] });
    await waitlistDB.read();

    const redeemTXsAdapter = new JSONFile(path.join(__dirname, 'redeem_txs.json'));
    redeemTXsDB = new Low(redeemTXsAdapter, { redeemTXs: [] });
    await redeemTXsDB.read();

    console.log("💾 LowDB veritabanları başarıyla yüklendi.");
}

// =================================================================================
// DB ABSTRACTION HELPERS
// Postgres bağlıysa db.* kullan, değilse lowdb fallback.
// =================================================================================

function normalizeEthAddress(ethAddress) {
    return String(ethAddress || '').toLowerCase();
}

function nextLowDbDepositIndex() {
    const indexes = usersDB.data.users
        .map(u => u.depositIndex ?? u.deposit_index)
        .filter(v => Number.isSafeInteger(Number(v)))
        .map(Number);
    return indexes.length > 0 ? Math.max(...indexes) + 1 : usersDB.data.users.length;
}

async function dbGetUser(ethAddress) {
    const normalized = normalizeEthAddress(ethAddress);
    if (db.isConnected()) {
        return await db.getUser(normalized);
    }
    await usersDB.read();
    const u = usersDB.data.users.find(u => normalizeEthAddress(u.metamaskAddress) === normalized);
    if (!u) return null;
    return { eth_address: normalizeEthAddress(u.metamaskAddress), btc_address: u.btcAddress, deposit_index: u.depositIndex ?? u.deposit_index };
}

async function dbGetUserByBtc(btcAddress) {
    if (db.isConnected()) {
        return await db.getUserByBtc(btcAddress);
    }
    await usersDB.read();
    const u = usersDB.data.users.find(u => u.btcAddress === btcAddress);
    if (!u) return null;
    return { eth_address: u.metamaskAddress, btc_address: u.btcAddress };
}

async function dbCreateUser(ethAddress) {
    const normalized = normalizeEthAddress(ethAddress);
    if (db.isConnected()) {
        return await db.createUserWithDepositAddress(normalized, getDepositAddressForIndex);
    }
    await usersDB.read();
    const existing = usersDB.data.users.find(u => normalizeEthAddress(u.metamaskAddress) === normalized);
    if (!existing) {
        const depositIndex = nextLowDbDepositIndex();
        const btcAddress = getDepositAddressForIndex(depositIndex);
        usersDB.data.users.push({
            metamaskAddress: normalized,
            btcAddress,
            depositIndex,
            createdAt: new Date(),
        });
        await usersDB.write();
        return { eth_address: normalized, btc_address: btcAddress, deposit_index: depositIndex };
    }
    return { eth_address: normalizeEthAddress(existing.metamaskAddress), btc_address: existing.btcAddress, deposit_index: existing.depositIndex ?? existing.deposit_index };
}

async function dbEnsureUserDepositAddress(user) {
    if (!user) return null;
    const normalized = normalizeEthAddress(user.eth_address || user.metamaskAddress);
    if (db.isConnected()) {
        return await db.ensureUserDepositAddress(normalized, getDepositAddressForIndex);
    }

    await usersDB.read();
    const existing = usersDB.data.users.find(u => normalizeEthAddress(u.metamaskAddress) === normalized);
    if (!existing) return null;

    let depositIndex = existing.depositIndex ?? existing.deposit_index;
    if (!Number.isSafeInteger(Number(depositIndex))) {
        depositIndex = nextLowDbDepositIndex();
    } else {
        depositIndex = Number(depositIndex);
    }

    const expectedAddress = getDepositAddressForIndex(depositIndex);
    if (existing.btcAddress !== expectedAddress || Number(existing.depositIndex ?? existing.deposit_index) !== depositIndex) {
        existing.btcAddress = expectedAddress;
        existing.depositIndex = depositIndex;
        await usersDB.write();
    }

    return { eth_address: normalized, btc_address: expectedAddress, deposit_index: depositIndex };
}

async function dbGetAllUsers() {
    if (db.isConnected()) {
        const users = await db.getAllUsers();
        return users.map(u => ({ metamaskAddress: u.eth_address, btcAddress: u.btc_address }));
    }
    await usersDB.read();
    return usersDB.data.users;
}

async function dbGetProcessedTx(txid, vout = null) {
    if (db.isConnected()) {
        return await db.getProcessedTx(txid, vout);
    }
    await processedTXsDB.read();
    const t = processedTXsDB.data.processedTXs.find(t =>
        t.txid === txid && (vout === null || Number(t.vout || 0) === Number(vout))
    );
    if (!t) return null;
    return {
        txid: t.txid,
        vout: t.vout || 0,
        deposit_address: t.depositAddress,
        deposit_id: t.depositId,
        state: t.state || 'completed',
        eth_address: t.ethAddress,
        btc_amount: t.btcAmount,
        eth_tx_hash: t.ethTxHash,
        error: t.error,
        created_at: t.timestamp,
        updated_at: t.updatedAt || t.timestamp,
    };
}

async function dbGetProcessedDeposit({ txid, vout, depositId }) {
    if (db.isConnected()) {
        return await db.getProcessedDeposit({ txid, vout, depositId });
    }
    await processedTXsDB.read();
    const t = processedTXsDB.data.processedTXs.find(t =>
        (t.txid === txid && Number(t.vout || 0) === Number(vout)) ||
        (depositId && t.depositId === depositId)
    );
    if (!t) return null;
    return {
        txid: t.txid,
        vout: t.vout || 0,
        deposit_address: t.depositAddress,
        deposit_id: t.depositId,
        state: t.state || 'completed',
        eth_address: t.ethAddress,
        btc_amount: t.btcAmount,
        eth_tx_hash: t.ethTxHash,
        error: t.error,
        created_at: t.timestamp,
        updated_at: t.updatedAt || t.timestamp,
    };
}

async function dbAddProcessedTx({ txid, vout = 0, depositAddress = null, depositId = null, state = 'completed', ethAddress, btcAmount, ethTxHash }) {
    if (db.isConnected()) {
        return await db.addProcessedTx({ txid, vout, depositAddress, depositId, state, ethAddress, btcAmount, ethTxHash });
    }
    await processedTXsDB.read();
    const existing = processedTXsDB.data.processedTXs.find(t =>
        (t.txid === txid && Number(t.vout || 0) === Number(vout)) ||
        (depositId && t.depositId === depositId)
    );
    if (existing) {
        existing.depositAddress = existing.depositAddress || depositAddress;
        existing.depositId = existing.depositId || depositId;
        existing.state = state;
        existing.ethAddress = ethAddress;
        existing.btcAmount = btcAmount;
        existing.ethTxHash = ethTxHash || existing.ethTxHash;
        existing.error = null;
        existing.updatedAt = new Date();
        await processedTXsDB.write();
        return existing;
    }
    processedTXsDB.data.processedTXs.push({
        txid, vout, depositAddress, depositId, state, ethAddress, btcAmount, timestamp: new Date(), updatedAt: new Date(), ethTxHash, error: null
    });
    await processedTXsDB.write();
}

async function dbUpsertMintProcessing({ txid, vout = 0, depositAddress = null, depositId = null, ethAddress, btcAmount }) {
    if (db.isConnected()) {
        return await db.upsertMintProcessing({ txid, vout, depositAddress, depositId, ethAddress, btcAmount });
    }
    await processedTXsDB.read();
    let tx = processedTXsDB.data.processedTXs.find(t =>
        (t.txid === txid && Number(t.vout || 0) === Number(vout)) ||
        (depositId && t.depositId === depositId)
    );
    if (!tx) {
        tx = {
            txid, vout, depositAddress, depositId,
            state: 'minting',
            ethAddress,
            btcAmount,
            ethTxHash: null,
            error: null,
            timestamp: new Date(),
            updatedAt: new Date(),
        };
        processedTXsDB.data.processedTXs.push(tx);
    } else {
        tx.depositAddress = tx.depositAddress || depositAddress;
        tx.depositId = tx.depositId || depositId;
        tx.ethAddress = ethAddress;
        tx.btcAmount = btcAmount;
        tx.updatedAt = new Date();
    }
    await processedTXsDB.write();
    return tx;
}

async function dbMarkMintEthSent({ txid, vout = 0, ethTxHash }) {
    if (db.isConnected()) return await db.markMintEthSent({ txid, vout, ethTxHash });
    await processedTXsDB.read();
    const tx = processedTXsDB.data.processedTXs.find(t => t.txid === txid && Number(t.vout || 0) === Number(vout));
    if (!tx) return null;
    tx.state = 'eth_sent';
    tx.ethTxHash = ethTxHash;
    tx.error = null;
    tx.updatedAt = new Date();
    await processedTXsDB.write();
    return tx;
}

async function dbMarkMintCompleted({ txid, vout = 0, ethTxHash = null }) {
    if (db.isConnected()) return await db.markMintCompleted({ txid, vout, ethTxHash });
    await processedTXsDB.read();
    const tx = processedTXsDB.data.processedTXs.find(t => t.txid === txid && Number(t.vout || 0) === Number(vout));
    if (!tx) return null;
    tx.state = 'completed';
    tx.ethTxHash = ethTxHash || tx.ethTxHash;
    tx.error = null;
    tx.updatedAt = new Date();
    await processedTXsDB.write();
    return tx;
}

async function dbMarkMintFailed({ txid, vout = 0, error }) {
    if (db.isConnected()) return await db.markMintFailed({ txid, vout, error });
    await processedTXsDB.read();
    const tx = processedTXsDB.data.processedTXs.find(t => t.txid === txid && Number(t.vout || 0) === Number(vout));
    if (!tx) return null;
    tx.state = 'failed';
    tx.error = error;
    tx.updatedAt = new Date();
    await processedTXsDB.write();
    return tx;
}

async function dbGetRecentMints(ethAddress, hours = 2) {
    if (db.isConnected()) {
        return await db.getRecentMints(ethAddress, hours);
    }
    await processedTXsDB.read();
    const cutoff = Date.now() - hours * 60 * 60 * 1000;
    return processedTXsDB.data.processedTXs
        .filter(tx => tx.ethAddress === ethAddress)
        .map(tx => ({
            txid: tx.txid,
            eth_address: tx.ethAddress,
            btc_amount: tx.btcAmount,
            eth_tx_hash: tx.ethTxHash,
            state: tx.state || 'completed',
            created_at: tx.timestamp,
        }))
        .filter(tx => new Date(tx.created_at).getTime() >= cutoff)
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

async function dbGetAllProcessedTxids() {
    if (db.isConnected()) {
        return await db.getAllProcessedTxids();
    }
    await processedTXsDB.read();
    return new Set(processedTXsDB.data.processedTXs.flatMap(t =>
        [t.txid, `${t.txid}:${t.vout || 0}`, t.depositId].filter(Boolean)
    ));
}

async function dbGetFailedTx(txid) {
    if (db.isConnected()) {
        return await db.getFailedTx(txid);
    }
    await failedTXsDB.read();
    const t = failedTXsDB.data.failedTXs.find(t => t.txid === txid);
    if (!t) return null;
    return {
        txid: t.txid,
        vout: t.vout || 0,
        deposit_address: t.depositAddress,
        deposit_id: t.depositId,
        eth_address: t.ethAddress,
        btc_amount: t.btcAmount,
        error: t.error,
        retried: t.retried || false,
    };
}

async function dbAddFailedTx({ txid, ethAddress, btcAmount, error }) {
    if (db.isConnected()) {
        return await db.addFailedTx(arguments[0]);
    }
    await failedTXsDB.read();
    if (!failedTXsDB.data.failedTXs.some(t => t.txid === txid)) {
        failedTXsDB.data.failedTXs.push({
            ...arguments[0], timestamp: new Date(),
            error, ethTxHash: 'Yok', retried: false
        });
        await failedTXsDB.write();
    }
}

async function dbGetUnretriedFailed() {
    if (db.isConnected()) {
        const rows = await db.getUnretriedFailed();
        return rows.map(r => ({
            txid: r.txid,
            vout: r.vout || 0,
            depositAddress: r.deposit_address,
            depositId: r.deposit_id,
            ethAddress: r.eth_address,
            btcAmount: r.btc_amount,
            error: r.error,
        }));
    }
    await failedTXsDB.read();
    return failedTXsDB.data.failedTXs
        .filter(t => !t.retried)
        .map(t => ({
            txid: t.txid,
            vout: t.vout || 0,
            depositAddress: t.depositAddress,
            depositId: t.depositId,
            ethAddress: t.ethAddress,
            btcAmount: t.btcAmount,
            error: t.error,
        }));
}

async function dbMarkRetried(txid) {
    if (db.isConnected()) {
        return await db.markRetried(txid);
    }
    await failedTXsDB.read();
    const t = failedTXsDB.data.failedTXs.find(t => t.txid === txid);
    if (t) {
        t.retried = true;
        await failedTXsDB.write();
    }
}

async function dbGetRedeemTx(redeemHash) {
    if (db.isConnected()) {
        return await db.getRedeemTx(redeemHash);
    }
    await redeemTXsDB.read();
    return redeemTXsDB.data.redeemTXs.find(r => r.redeemHash === redeemHash || r.redeem_hash === redeemHash) || null;
}

async function dbUpsertRedeemProcessing({ redeemHash, ethAddress, btcAddress, amountSats }) {
    if (db.isConnected()) {
        return await db.upsertRedeemProcessing({ redeemHash, ethAddress, btcAddress, amountSats });
    }
    await redeemTXsDB.read();
    let row = redeemTXsDB.data.redeemTXs.find(r => r.redeemHash === redeemHash || r.redeem_hash === redeemHash);
    const now = new Date().toISOString();
    if (!row) {
        row = {
            redeemHash,
            redeem_hash: redeemHash,
            ethAddress,
            eth_address: ethAddress,
            btcAddress,
            btc_address: btcAddress,
            amountSats,
            amount_sats: amountSats,
            state: 'processing',
            btcTxHash: null,
            btc_tx_hash: null,
            error: null,
            createdAt: now,
            updatedAt: now,
        };
        redeemTXsDB.data.redeemTXs.push(row);
    } else {
        row.ethAddress = row.ethAddress || ethAddress;
        row.eth_address = row.eth_address || ethAddress;
        row.btcAddress = btcAddress;
        row.btc_address = btcAddress;
        row.amountSats = amountSats;
        row.amount_sats = amountSats;
        row.updatedAt = now;
    }
    await redeemTXsDB.write();
    return row;
}

async function dbMarkRedeemBtcSent(redeemHash, btcTxHash) {
    if (db.isConnected()) {
        return await db.markRedeemBtcSent(redeemHash, btcTxHash);
    }
    await redeemTXsDB.read();
    const row = redeemTXsDB.data.redeemTXs.find(r => r.redeemHash === redeemHash || r.redeem_hash === redeemHash);
    if (!row) return null;
    row.btcTxHash = btcTxHash;
    row.btc_tx_hash = btcTxHash;
    row.state = 'btc_sent';
    row.error = null;
    row.updatedAt = new Date().toISOString();
    await redeemTXsDB.write();
    return row;
}

async function dbMarkRedeemCompleted(redeemHash) {
    if (db.isConnected()) {
        return await db.markRedeemCompleted(redeemHash);
    }
    await redeemTXsDB.read();
    const row = redeemTXsDB.data.redeemTXs.find(r => r.redeemHash === redeemHash || r.redeem_hash === redeemHash);
    if (!row) return null;
    row.state = 'completed';
    row.error = null;
    row.updatedAt = new Date().toISOString();
    await redeemTXsDB.write();
    return row;
}

async function dbMarkRedeemFailed(redeemHash, state, error) {
    if (db.isConnected()) {
        return await db.markRedeemFailed(redeemHash, state, error);
    }
    await redeemTXsDB.read();
    const row = redeemTXsDB.data.redeemTXs.find(r => r.redeemHash === redeemHash || r.redeem_hash === redeemHash);
    if (!row) return null;
    row.state = state;
    row.error = error;
    row.updatedAt = new Date().toISOString();
    await redeemTXsDB.write();
    return row;
}

// =================================================================================
// KONFİGÜRASYON
// =================================================================================
const SEPOLIA_RPC_URL         = process.env.SEPOLIA_RPC_URL;
const BLOCKCYPHER_TOKEN       = process.env.BLOCKCYPHER_TOKEN;
const BLOCKCYPHER_WEBHOOK_URL = "https://api.blockcypher.com/v1/btc/test3/hooks";
const BTC_API_URL             = "https://api.blockcypher.com/v1/btc/test3";

const BRIDGE_CONTRACT_ADDRESS = process.env.BRIDGE_CONTRACT_ADDRESS || DEPLOYMENT_CONTRACTS.bridge;
const OXOBTC_CONTRACT_ADDRESS = process.env.OXOBTC_TOKEN_ADDRESS || process.env.OXOBTC_ADDRESS || DEPLOYMENT_CONTRACTS.oxoBTC;
const IS_PRODUCTION           = process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';
const SIGNER_PRIVATE_KEY      = process.env.SIGNER_PRIVATE_KEY; // Geriye uyumluluk için (tek relayer)
const NGROK_PUBLIC_URL        = process.env.NGROK_PUBLIC_URL;

// ── Multisig relayer yapılandırması ───────────────────────────────
// RELAYER_KEYS: virgülle ayrılmış private key listesi (ör: key1,key2,key3)
// Tanımlı değilse SIGNER_PRIVATE_KEY'e fallback (tek relayer modu)
const RELAYER_KEYS_RAW   = process.env.RELAYER_KEYS || SIGNER_PRIVATE_KEY || '';
const SIGNER_THRESHOLD   = parseInt(process.env.SIGNER_THRESHOLD || '3', 10);
const BTC_REQUIRED_CONFIRMATIONS = parseInt(process.env.BTC_REQUIRED_CONFIRMATIONS || '3', 10);
const MINT_WORKER_CONCURRENCY = Math.max(1, parseInt(process.env.MINT_WORKER_CONCURRENCY || '1', 10));

const KEY_1_WIF = process.env.KEY_1_WIF;
const KEY_2_WIF = process.env.KEY_2_WIF;
const KEY_3_WIF = process.env.KEY_3_WIF;
const KEY_4_WIF = process.env.KEY_4_WIF;
const KEY_5_WIF = process.env.KEY_5_WIF;
const BTC_MULTISIG_THRESHOLD = parseInt(process.env.BTC_MULTISIG_THRESHOLD || '3', 10);
const REQUIRE_BTC_3_OF_5 = process.env.REQUIRE_BTC_3_OF_5 === 'true';
const BTC_DEPOSIT_XPUB = process.env.BTC_DEPOSIT_XPUB || '';
const BTC_DEPOSIT_DERIVATION = process.env.BTC_DEPOSIT_DERIVATION || '0';
const BTC_DEPOSIT_ADDRESS_TYPE = process.env.BTC_DEPOSIT_ADDRESS_TYPE || 'p2sh-p2wpkh';
const BTC_NETWORK = process.env.BTC_NETWORK || 'testnet';

// ✅ YENİ: Webhook ve admin işlemleri için secret'lar
const WEBHOOK_SECRET   = process.env.WEBHOOK_SECRET;    // BlockCypher webhook doğrulama
const ADMIN_API_SECRET = process.env.ADMIN_API_SECRET;  // /retryFailed koruması

const DUST_LIMIT_SATS = 546;

// ── Güvenlik limitleri ────────────────────────────────────────────
const MAX_MINT_PER_TX_SATS = parseInt(process.env.MAX_MINT_PER_TX_SATS || '100000000'); // default 1 BTC

// ── Emergency kill switch ─────────────────────────────────────────
// MINT_PAUSED=true ile başlatılabilir; çalışırken /admin/toggle-mint-pause ile değiştirilebilir.
let mintPaused = process.env.MINT_PAUSED === 'true';
if (mintPaused) console.warn('⛔  UYARI: MINT_PAUSED=true — mint işlemleri durduruldu.');

// Başlangıçta kritik env değişkenlerini kontrol et
function checkEnvVars() {
    if (IS_PRODUCTION) {
        const prodMissing = [];
        if (!process.env.DATABASE_URL) prodMissing.push('DATABASE_URL');
        if (!SEPOLIA_RPC_URL) prodMissing.push('RPC_URL/SEPOLIA_RPC_URL');
        if (!BRIDGE_CONTRACT_ADDRESS) prodMissing.push('BRIDGE_ADDRESS/BRIDGE_CONTRACT_ADDRESS');
        if (!OXOBTC_CONTRACT_ADDRESS) prodMissing.push('OXOBTC_ADDRESS/OXOBTC_TOKEN_ADDRESS');
        if (!WEBHOOK_SECRET) prodMissing.push('WEBHOOK_SECRET');
        if (!ADMIN_API_SECRET) prodMissing.push('ADMIN_API_SECRET');
        if (!NGROK_PUBLIC_URL) prodMissing.push('NGROK_PUBLIC_URL');
        if (prodMissing.length > 0) {
            console.error(`Production config missing: ${prodMissing.join(', ')}`);
            process.exit(1);
        }
    }

    const required = [
        'SEPOLIA_RPC_URL',
        'KEY_1_WIF', 'KEY_2_WIF', 'KEY_3_WIF', 'NGROK_PUBLIC_URL'
    ];
    const missing = required.filter(k => !process.env[k]);
    if (!BRIDGE_CONTRACT_ADDRESS) missing.push('BRIDGE_CONTRACT_ADDRESS');
    if (missing.length > 0) {
        console.error(`❌ KRİTİK: Eksik env değişkenleri: ${missing.join(', ')}`);
        process.exit(1);
    }
    // RELAYER_KEYS veya SIGNER_PRIVATE_KEY'den en az biri olmalı
    if (!process.env.RELAYER_KEYS && !process.env.SIGNER_PRIVATE_KEY) {
        console.error('❌ KRİTİK: RELAYER_KEYS veya SIGNER_PRIVATE_KEY tanımlı değil.');
        process.exit(1);
    }
    if (!WEBHOOK_SECRET) {
        console.warn("⚠️  UYARI: WEBHOOK_SECRET tanımlı değil! Webhook'lar doğrulanamayacak.");
    }
    const btcKeyCount = [KEY_1_WIF, KEY_2_WIF, KEY_3_WIF, KEY_4_WIF, KEY_5_WIF].filter(Boolean).length;
    if (REQUIRE_BTC_3_OF_5 && (btcKeyCount < 5 || BTC_MULTISIG_THRESHOLD !== 3)) {
        console.error('❌ KRİTİK: REQUIRE_BTC_3_OF_5=true iken KEY_1..KEY_5 ve BTC_MULTISIG_THRESHOLD=3 gerekli.');
        process.exit(1);
    }
    if (btcKeyCount < 5 || BTC_MULTISIG_THRESHOLD !== 3) {
        console.warn(`⚠️  UYARI: BTC custody ${BTC_MULTISIG_THRESHOLD}-of-${btcKeyCount} çalışıyor. Public iddia 3-of-5 ise KEY_1..KEY_5 ve BTC_MULTISIG_THRESHOLD=3 kullan.`);
    }
    if (!ADMIN_API_SECRET) {
        console.warn("⚠️  UYARI: ADMIN_API_SECRET tanımlı değil! Admin endpointleri kapalı kalacak.");
    }
    if (!BTC_DEPOSIT_XPUB) {
        console.error('❌ KRİTİK: BTC_DEPOSIT_XPUB tanımlı değil. Public ETH adresinden BTC private key türeten eski model kaldırıldı.');
        process.exit(1);
    }
    try {
        const sampleDepositAddress = getDepositAddressForIndex(0);
        console.log(`✅ BTC deposit xpub doğrulandı. Örnek index 0 adresi: ${sampleDepositAddress}`);
    } catch (e) {
        console.error(`❌ KRİTİK: BTC_DEPOSIT_XPUB/BTC_DEPOSIT_DERIVATION geçersiz: ${e.message}`);
        process.exit(1);
    }
}

const BRIDGE_ABI = BRIDGE_V3_ABI;

const provider = new JsonRpcProvider(SEPOLIA_RPC_URL);

// Multisig relayer walletları yükle
const relayerWallets = RELAYER_KEYS_RAW
    .split(',')
    .map(k => k.trim())
    .filter(k => k.length > 0)
    .map(k => new Wallet(k, provider));

if (relayerWallets.length === 0) {
    console.error('❌ KRİTİK: Hiç relayer key tanımlı değil. RELAYER_KEYS veya SIGNER_PRIVATE_KEY gerekli.');
    process.exit(1);
}
if (relayerWallets.length < SIGNER_THRESHOLD) {
    console.error(`❌ KRİTİK: SIGNER_THRESHOLD=${SIGNER_THRESHOLD} ama sadece ${relayerWallets.length} relayer key var.`);
    process.exit(1);
}

// Geriye uyumluluk: signerWallet = ilk relayer (flash exit vb. için)
const signerWallet   = relayerWallets[0];
const bridgeContract = new Contract(BRIDGE_CONTRACT_ADDRESS, BRIDGE_ABI, signerWallet);

// =================================================================================
// ⚡ GAS OPTİMİZASYONU — EIP-1559 akıllı gas fiyatı
// =================================================================================

// Önbellek: 15 saniyede bir güncellenir
let gasCache = { data: null, updatedAt: 0 };

async function getOptimalGas(priority = 'normal') {
    const now = Date.now();
    // 15 saniyeden eski cache'i yenile
    if (!gasCache.data || now - gasCache.updatedAt > 15_000) {
        try {
            const feeData = await provider.getFeeData();
            gasCache = { data: feeData, updatedAt: now };
        } catch {
            // Hata olursa mevcut cache'i kullan, yoksa null döner
        }
    }

    const feeData = gasCache.data;
    if (!feeData?.maxFeePerGas) return {}; // EIP-1559 desteklenmiyorsa ethers default'a düş

    // Priority tier'a göre tip ayarla
    const tips = {
        low:    500_000_000n,   // 0.5 gwei — ucuz, yavaş
        normal: 1_500_000_000n, // 1.5 gwei — dengeli
        fast:   3_000_000_000n, // 3.0 gwei — hızlı
    };
    const tip = tips[priority] ?? tips.normal;

    // maxFeePerGas = baseFee * 1.2 + tip (ağ spike'larında da geçer)
    const baseFee   = feeData.lastBaseFeePerGas ?? feeData.gasPrice ?? 1_000_000_000n;
    const maxFee    = (baseFee * 12n / 10n) + tip;

    return {
        maxPriorityFeePerGas: tip,
        maxFeePerGas: maxFee,
    };
}

// Mint işlemleri için gas tahmini + %20 buffer
async function estimateGasWithBuffer(contract, method, args) {
    try {
        const estimated = await contract[method].estimateGas(...args);
        return estimated * 12n / 10n; // %20 buffer
    } catch {
        return undefined; // ethers default'a düş
    }
}

// =================================================================================
// ✅ GÜVENLİK MİDDLEWARE: /retryFailed için admin auth
// =================================================================================
function adminAuth(req, res, next) {
    // ADMIN_API_SECRET tanımlı değilse admin endpointleri fail-closed kalır.
    if (!ADMIN_API_SECRET) {
        console.error('[AUTH] ADMIN_API_SECRET tanımlı değil; admin isteği reddedildi.');
        return res.status(503).json({ error: 'Admin API secret yapılandırılmamış.' });
    }

    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // "Bearer <token>"

    if (!token || token !== ADMIN_API_SECRET) {
        console.warn(`[AUTH] /retryFailed'e yetkisiz erişim denemesi. IP: ${req.ip}`);
        return res.status(401).json({ error: 'Yetkisiz erişim.' });
    }
    next();
}

// =================================================================================
// ✅ GÜVENLİK: BlockCypher webhook imza doğrulama
// =================================================================================
function verifyBlockCypherWebhook(req) {
    // WEBHOOK_SECRET tanımlı değilse doğrulamayı atla (uyarı zaten verildi)
    if (!WEBHOOK_SECRET) return true;

    const urlSecret = req.query?.secret;
    if (typeof urlSecret === 'string') {
        try {
            return crypto.timingSafeEqual(
                Buffer.from(urlSecret),
                Buffer.from(WEBHOOK_SECRET)
            );
        } catch {
            return false;
        }
    }

    // x-eventid bir HMAC imzası değil, BlockCypher'ın event UUID'sidir.
    // BlockCypher HMAC imzası ancak webhook kaydında 'secret' alanı verilirse
    // x-blockcypher-signature header'ıyla gelir.
    const signature = req.headers['x-blockcypher-signature'];
    if (!signature || typeof signature !== 'string') return false;

    const rawBody = req.body; // raw buffer
    const expectedSig = crypto
        .createHmac('sha256', WEBHOOK_SECRET)
        .update(rawBody)
        .digest('hex');

    try {
        if (signature.length !== expectedSig.length) return false;
        return crypto.timingSafeEqual(
            Buffer.from(signature, 'hex'),
            Buffer.from(expectedSig, 'hex')
        );
    } catch {
        return false;
    }
}

// =================================================================================
// ✅ GÜVENLİK: BTC TX'i BlockCypher'dan bağımsız olarak doğrula
// Webhook'taki veriyi körü körüne kabul etme — blockchain'den teyit et
// =================================================================================
async function getMempoolTipHeight() {
    const response = await axios.get('https://mempool.space/testnet/api/blocks/tip/height', { timeout: 5000 });
    return Number(response.data);
}

async function verifyBtcTransaction(txHash, expectedVout, expectedBtcAddress, expectedAmountSats, requiredConfirmations = BTC_REQUIRED_CONFIRMATIONS) {
    try {
        const url = `https://mempool.space/testnet/api/tx/${txHash}`;
        const response = await axios.get(url);
        const tx = response.data;

        const tipHeight = await getMempoolTipHeight();
        const confirmations = confirmationsFromStatus(tx.status, tipHeight);
        if (confirmations < requiredConfirmations) {
            console.warn(`[VERIFY] TX ${txHash}: Yeterli onay yok (${confirmations}/${requiredConfirmations})`);
            return false;
        }

        // İlgili output gerçekten o adreste o miktarda mı?
        const matchingOutput = tx.vout?.[expectedVout];

        if (
            !matchingOutput ||
            matchingOutput.scriptpubkey_address !== expectedBtcAddress ||
            matchingOutput.value !== expectedAmountSats
        ) {
            console.warn(`[VERIFY] TX ${txHash}:${expectedVout}: Beklenen output bulunamadı. Adres: ${expectedBtcAddress}, Miktar: ${expectedAmountSats}`);
            return false;
        }

        console.log(`✅ [VERIFY] TX ${txHash}:${expectedVout} blockchain'den ${confirmations} onayla doğrulandı.`);
        return true;
    } catch (err) {
        console.error(`[VERIFY HATA] TX ${txHash} doğrulanamadı:`, err.message);
        return false;
    }
}

// =================================================================================
// MULTI-SIG KURULUMU
// =================================================================================
let multiSigAddress, redeemScript, witnessScript, p2shScript;

function deriveMultiSigAddress() {
    const validateWIF = (wif) => {
        try { ECPair.fromWIF(wif, bitcoin.networks.testnet); }
        catch { throw new Error(`Geçersiz WIF Anahtarı: ${wif}`); }
    };

    const btcWifs = [KEY_1_WIF, KEY_2_WIF, KEY_3_WIF, KEY_4_WIF, KEY_5_WIF].filter(Boolean);
    if (!Number.isInteger(BTC_MULTISIG_THRESHOLD) || BTC_MULTISIG_THRESHOLD < 1) {
        throw new Error(`Geçersiz BTC_MULTISIG_THRESHOLD: ${BTC_MULTISIG_THRESHOLD}`);
    }
    if (BTC_MULTISIG_THRESHOLD > btcWifs.length) {
        throw new Error(`BTC_MULTISIG_THRESHOLD ${BTC_MULTISIG_THRESHOLD}, key sayısından büyük: ${btcWifs.length}`);
    }

    btcWifs.forEach(validateWIF);
    const keyPairs = btcWifs.map(wif => ECPair.fromWIF(wif, bitcoin.networks.testnet));

    const pubkeys = keyPairs.map(k => k.publicKey).sort((a, b) => a.compare(b));
    const p2ms  = bitcoin.payments.p2ms({ m: BTC_MULTISIG_THRESHOLD, pubkeys, network: bitcoin.networks.testnet });
    const p2wsh = bitcoin.payments.p2wsh({ redeem: p2ms, network: bitcoin.networks.testnet });
    const p2sh  = bitcoin.payments.p2sh({ redeem: p2wsh, network: bitcoin.networks.testnet });

    multiSigAddress = p2sh.address;
    redeemScript    = p2wsh.output;
    witnessScript   = p2ms.output;
    p2shScript      = p2sh.output;

    console.log(`\n===================================================================`);
    console.log(`🔐 MULTI-SIG KASA  : ${multiSigAddress}`);
    console.log(`₿  BTC CUSTODY     : ${BTC_MULTISIG_THRESHOLD}-of-${btcWifs.length}`);
    console.log(`🔑 RELAYER SAYISI  : ${relayerWallets.length} (threshold: ${SIGNER_THRESHOLD})`);
    relayerWallets.forEach((w, i) =>
        console.log(`   Relayer #${i + 1}      : ${w.address}`)
    );
    console.log(`===================================================================\n`);
}

// =================================================================================
// BTC DEPOSIT ADRESİ TÜRETİMİ
// =================================================================================
function getDepositAddressForIndex(index) {
    return deriveDepositAddress({
        xpub: BTC_DEPOSIT_XPUB,
        index,
        networkName: BTC_NETWORK,
        path: BTC_DEPOSIT_DERIVATION,
        addressType: BTC_DEPOSIT_ADDRESS_TYPE,
    });
}

// =================================================================================
// WEBHOOK KAYIT
// =================================================================================
async function registerWebhook(btcAddress) {
    if (!NGROK_PUBLIC_URL) {
        console.error("❌ NGROK_PUBLIC_URL tanımlı değil. Webhook kaydı atlandı.");
        return;
    }
    const callbackUrl = WEBHOOK_SECRET
        ? `${NGROK_PUBLIC_URL}/webhook?secret=${encodeURIComponent(WEBHOOK_SECRET)}`
        : `${NGROK_PUBLIC_URL}/webhook`;

    // Mevcut webhook'ları kontrol et — zaten kayıtlıysa tekrar kayıt yapma
    try {
        const existing = await axios.get(
            BLOCKCYPHER_WEBHOOK_URL + (BLOCKCYPHER_TOKEN ? `?token=${BLOCKCYPHER_TOKEN}` : '')
        );
        const hooks = existing.data || [];
        const alreadyRegistered = hooks.some(h =>
            h.address === btcAddress &&
            h.url === callbackUrl &&
            h.callback_errors === 0
        );
        if (alreadyRegistered) {
            console.log(`✅ [WEBHOOK] ${btcAddress} için webhook zaten kayıtlı, atlanıyor.`);
            return;
        }
    } catch (err) {
        console.warn("[WEBHOOK] Mevcut hook'lar kontrol edilemedi:", err.message);
    }

    const hookData = {
        event: "tx-confirmation",
        address: btcAddress,
        url: callbackUrl,
        confirmations: 1
    };
    try {
        const response = await axios.post(
            BLOCKCYPHER_WEBHOOK_URL + (BLOCKCYPHER_TOKEN ? `?token=${BLOCKCYPHER_TOKEN}` : ''),
            hookData
        );
        console.log(`🔔 [WEBHOOK] ${btcAddress} için kayıt yapıldı. Hook ID: ${response.data.id}`);
    } catch (error) {
        if (error.response?.status !== 400) {
            console.error(`[WEBHOOK HATA]`, error.response?.data?.error || error.message);
        }
    }
}

// =================================================================================
// LOGIN ENDPOINT
// =================================================================================
app.post('/login', loginLimiter, async (req, res) => {
    const { metamaskAddress } = req.body;
    if (!metamaskAddress || !/^0x[a-fA-F0-9]{40}$/.test(metamaskAddress)) {
        return res.status(400).json({ error: 'Geçersiz Ethereum adresi.' });
    }

    const existingUser = await dbGetUser(metamaskAddress);

    if (existingUser) {
        const activeUser = await dbEnsureUserDepositAddress(existingUser);
        registerWebhook(activeUser.btc_address);
        trackAddressOnWS(activeUser.btc_address);
        return res.json({ btcAddress: activeUser.btc_address });
    }

    const created = await dbCreateUser(metamaskAddress);
    registerWebhook(created.btc_address);
    trackAddressOnWS(created.btc_address);
    res.json({ btcAddress: created.btc_address });
});

// =================================================================================
// DEPOSIT STATUS ENDPOINT — Frontend tracker için
// =================================================================================
app.get('/deposit-status/:ethAddress', statusLimiter, async (req, res) => {
    const { ethAddress } = req.params;
    if (!/^0x[a-fA-F0-9]{40}$/.test(ethAddress)) {
        return res.status(400).json({ error: 'Geçersiz adres' });
    }

    const user = await dbGetUser(ethAddress);
    if (!user) return res.json({ status: 'no_address', currentTx: null, lastMinted: null });

    const btcAddress = user.btc_address;

    // Recent mints (last 2 hours)
    const recentMints = await dbGetRecentMints(ethAddress, 2);
    const lastMintedRow = recentMints[0] || null;
    const lastMinted = lastMintedRow ? {
        txid: lastMintedRow.txid,
        btcAmount: lastMintedRow.btc_amount,
        ethTxHash: lastMintedRow.eth_tx_hash,
        state: lastMintedRow.state || 'completed',
        timestamp: lastMintedRow.created_at,
    } : null;

    // Also get all processed txids for the unprocessed check below
    const processedTxids = await dbGetAllProcessedTxids();

    let status = 'waiting';
    let currentTx = null;

    try {
        // 1. Mempool'da bekleyen tx var mı?
        const mempoolRes = await axios.get(
            `https://mempool.space/testnet/api/address/${btcAddress}/txs/mempool`,
            { timeout: 4000 }
        );
        if (mempoolRes.data.length > 0) {
            const tx = mempoolRes.data[0];
            const out = tx.vout.find(o => o.scriptpubkey_address === btcAddress);
            if (out) {
                status = 'mempool';
                currentTx = { txid: tx.txid, confirmations: 0, amount: out.value };
            }
        }

        // 2. Confirmed ama henüz işlenmemiş tx var mı?
        if (!currentTx) {
            const confirmedRes = await axios.get(
                `https://mempool.space/testnet/api/address/${btcAddress}/txs`,
                { timeout: 4000 }
            );
            for (const tx of confirmedRes.data.slice(0, 10)) {
                if (processedTxids.has(tx.txid)) continue;
                if (!tx.status?.confirmed) continue;
                const out = tx.vout.find(o => o.scriptpubkey_address === btcAddress);
                if (out) {
                    status = 'processing';
                    currentTx = { txid: tx.txid, confirmations: tx.status.block_height ? 1 : 0, amount: out.value };
                    break;
                }
            }
        }
    } catch { /* mempool.space erişilemez, sadece DB'den dön */ }

    // 3. Son mint ledger kaydı varsa ve 2 saatten yeniyse durumunu göster, yoksa waiting
    if (!currentTx && lastMinted) {
        const ageMs = Date.now() - new Date(lastMinted.timestamp).getTime();
        if (ageMs < 2 * 60 * 60 * 1000) { // 2 saat içindeyse
            status = lastMinted.state === 'completed' ? 'complete' : 'processing';
            currentTx = { txid: lastMinted.txid, amount: lastMinted.btcAmount, ethTxHash: lastMinted.ethTxHash, state: lastMinted.state };
        }
        // 2 saatten eskiyse status 'waiting' kalır — yeni deposit bekleniyor
    }

    res.json({ status, currentTx, btcAddress, lastMinted });
});

// =================================================================================
// BTC MULTI-SIG'DEN GÖNDER (ETH → BTC Redeem)
// =================================================================================
async function sendBtcFromMultiSig(btcAddress, amountInSatoshi) {
    try {
        console.log(`[BTC Redeem] ${amountInSatoshi} satoshi → ${btcAddress}`);
        const utxosResponse = await axios.get(
            `${BTC_API_URL}/addrs/${multiSigAddress}?unspentOnly=true${BLOCKCYPHER_TOKEN ? `&token=${BLOCKCYPHER_TOKEN}` : ''}`
        );
        const utxos = utxosResponse.data.txrefs || [];

        if (utxos.length === 0) {
            console.error("[HATA] Multi-Sig kasasında UTXO yok.");
            return false;
        }

        const psbt = new bitcoin.Psbt({ network: bitcoin.networks.testnet });
        let totalInput = 0;

        for (const utxo of utxos) {
            psbt.addInput({
                hash: utxo.tx_hash,
                index: utxo.tx_output_n,
                redeemScript,
                witnessScript,
                witnessUtxo: { script: p2shScript, value: utxo.value },
            });
            totalInput += utxo.value;
        }

        const fee    = 500;
        const change = totalInput - amountInSatoshi - fee;

        if (change < 0) {
            console.error(`[BTC HATA] Yetersiz bakiye. Gerekli: ${amountInSatoshi + fee}, Toplam: ${totalInput}`);
            return false;
        }

        psbt.addOutput({ address: btcAddress, value: amountInSatoshi });
        if (change > 500) psbt.addOutput({ address: multiSigAddress, value: change });

        const signingWifs = [KEY_1_WIF, KEY_2_WIF, KEY_3_WIF, KEY_4_WIF, KEY_5_WIF]
            .filter(Boolean)
            .slice(0, BTC_MULTISIG_THRESHOLD);
        for (const wif of signingWifs) {
            psbt.signAllInputs(ECPair.fromWIF(wif, bitcoin.networks.testnet));
        }
        psbt.finalizeAllInputs();

        const txHex = psbt.extractTransaction().toHex();
        const broadcastResponse = await axios.post(
            `${BTC_API_URL}/txs/push${BLOCKCYPHER_TOKEN ? `?token=${BLOCKCYPHER_TOKEN}` : ''}`,
            { tx: txHex }
        );
        const btcTxHash = broadcastResponse.data.tx.hash;
        console.log(`✅ [BTC TX YAYINLANDI] TXID: ${btcTxHash}`);
        return btcTxHash;
    } catch (error) {
        console.error("[BTC Gönderim Hatası]", error.response?.data || error.message);
        return null;
    }
}

// =================================================================================
// MINT YÜRÜTÜCÜ
// =================================================================================
function mintJobKey(txid, vout = 0) {
    return `${txid}:${Number(vout || 0)}`;
}

function normalizeMintError(error) {
    return error?.revert?.args?.[0] || error?.reason || error?.message || String(error);
}

async function recordMintFailure(job, error) {
    const errorMessage = normalizeMintError(error);
    console.error(`[${job.source || 'MINT'} HATA] TXID: ${job.txid}:${job.vout}`, errorMessage);
    const existingFailed = await dbGetFailedTx(job.txid);
    if (!existingFailed) {
        await dbAddFailedTx({
            txid: job.txid,
            vout: job.vout,
            depositAddress: job.depositAddress,
            depositId: job.depositId,
            ethAddress: job.ethAddress,
            btcAmount: job.btcAmount,
            error: errorMessage,
        });
    }
}

async function runMintJob(job) {
    const alreadyProcessed = await dbGetProcessedDeposit({
        txid: job.txid,
        vout: job.vout,
        depositId: job.depositId,
    });
    if ((alreadyProcessed?.state || null) === 'completed') {
        console.log(`[MINT QUEUE] Zaten tamamlanmış, atlanıyor: ${mintJobKey(job.txid, job.vout)}`);
        return getLedgerEthTxHash(alreadyProcessed);
    }

    try {
        return await executeMint(
            job.txid,
            job.vout,
            job.depositAddress,
            job.ethAddress,
            job.btcAmount,
            Boolean(job.isRetry),
        );
    } catch (error) {
        if (normalizeMintError(error) !== 'Dust Limiti Altında') {
            await recordMintFailure(job, error);
        }
        throw error;
    }
}

function pumpMintQueue() {
    while (mintActiveCount < MINT_WORKER_CONCURRENCY && mintQueue.length > 0) {
        const job = mintQueue.shift();
        const key = mintJobKey(job.txid, job.vout);
        mintActiveCount++;
        inFlight.add(key);

        runMintJob(job)
            .then((txHash) => job.resolve(txHash))
            .catch((error) => job.reject(error))
            .finally(() => {
                mintActiveCount--;
                inFlight.delete(key);
                mintQueued.delete(key);
                setImmediate(pumpMintQueue);
            });
    }
}

function enqueueMintJob(job) {
    const normalizedJob = {
        ...job,
        txid: String(job.txid),
        vout: Number(job.vout || 0),
    };
    const key = mintJobKey(normalizedJob.txid, normalizedJob.vout);
    if (mintQueued.has(key)) {
        console.log(`[MINT QUEUE] Zaten kuyrukta/aktif: ${key}`);
        return mintQueued.get(key).promise;
    }

    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    const queuedJob = { ...normalizedJob, resolve, reject };
    mintQueued.set(key, { promise, job: queuedJob });
    mintQueue.push(queuedJob);
    console.log(`[MINT QUEUE] Eklendi: ${key} (${normalizedJob.source || 'unknown'}) | bekleyen=${mintQueue.length} aktif=${mintActiveCount}`);
    setImmediate(pumpMintQueue);
    return promise;
}

function scheduleConfirmationPoll(txHash, delayMs = 90_000, attempt = 1) {
    if (confirmationPolls.has(txHash)) return;
    confirmationPolls.add(txHash);
    setTimeout(() => pollConfirmation(txHash, attempt), delayMs);
}

function getLedgerEthTxHash(row) {
    return row?.eth_tx_hash || row?.ethTxHash || null;
}

async function followExistingMintTx(hash, vout, ethTxHash) {
    const receipt = await provider.getTransactionReceipt(ethTxHash);
    if (!receipt) {
        console.warn(`[MINT PENDING] EVM tx hâlâ pending; yeniden mint gönderilmiyor: ${hash}:${vout} | ${ethTxHash}`);
        return ethTxHash;
    }
    if (receipt.status === 1) {
        await dbMarkMintCompleted({ txid: hash, vout, ethTxHash: receipt.hash });
        console.log(`[MINT CONFIRMED] Önceden gönderilmiş EVM tx tamamlandı: ${hash}:${vout} | ${receipt.hash}`);
        return receipt.hash;
    }

    await dbMarkMintFailed({ txid: hash, vout, error: `EVM mint tx reverted: ${ethTxHash}` });
    throw new Error(`EVM mint tx reverted: ${ethTxHash}`);
}

async function executeMint(hash, vout, depositAddress, metamaskAddress, amountInSatoshi, isRetry = false) {
    if (mintPaused) throw new Error('MINT_PAUSED: Sistem bakımda. Lütfen daha sonra tekrar deneyin.');
    if (hash.length !== 64) throw new Error('Geçersiz TXID formatı.');
    if (!Number.isInteger(vout) || vout < 0) throw new Error('Geçersiz vout.');
    if (!depositAddress) throw new Error('Geçersiz deposit adresi.');
    if (amountInSatoshi < DUST_LIMIT_SATS) throw new Error('Dust Limiti Altında');

    // ── Rate limiting: sadece tek tx limiti ──────────────────────
    if (amountInSatoshi > MAX_MINT_PER_TX_SATS) {
        throw new Error(`Tek işlem limiti aşıldı. Maksimum ${MAX_MINT_PER_TX_SATS / 1e8} BTC. Büyük miktarlar için birden fazla tx gönderin.`);
    }
    // ──────────────────────────────────────────────────────────────

    const amountToMint = satoshisToOxoBtcUnits(amountInSatoshi);
    const depositIdBytes32 = computeDepositId(hash, vout, depositAddress, amountToMint);

    const existingDeposit = await dbGetProcessedDeposit({ txid: hash, vout, depositId: depositIdBytes32 });
    if (existingDeposit) {
        const existingEthTxHash = getLedgerEthTxHash(existingDeposit);
        if ((existingDeposit.state || 'completed') === 'completed') {
            console.log(`[MINT SKIP] Deposit zaten işlendi: ${hash}:${vout} (${depositIdBytes32})`);
            return existingEthTxHash;
        }
        if (existingEthTxHash) {
            return await followExistingMintTx(hash, vout, existingEthTxHash);
        }
    }

    await dbUpsertMintProcessing({
        txid: hash,
        vout,
        depositAddress,
        depositId: depositIdBytes32,
        ethAddress: metamaskAddress,
        btcAmount: amountInSatoshi,
    });

    console.log(`🔥 [DEPOSIT] TXID: ${hash}:${vout} | depositId: ${depositIdBytes32} (Retry: ${isRetry})`);

    try {
        const digest      = await bridgeContract.computeDigest(metamaskAddress, amountToMint, depositIdBytes32);
        const digestBytes = arrayify(digest);

        // Tüm relayer walletlarıyla imzala
        const signatures = await Promise.all(
            relayerWallets.map(wallet => wallet.signMessage(digestBytes))
        );

        // Doğrulama: en az signerThreshold imza geçerli olmalı
        const validSigs = signatures.filter((sig, i) => {
            const recovered = recoverAddress(hashMessage(digestBytes), sig);
            return recovered.toLowerCase() === relayerWallets[i].address.toLowerCase();
        });
        if (validSigs.length < SIGNER_THRESHOLD) {
            throw new Error(`Multisig imza hatası: ${validSigs.length}/${SIGNER_THRESHOLD} geçerli imza`);
        }

        // Miktar büyükse 'fast', küçükse 'normal' gas
        const gasPriority = amountInSatoshi >= 10_000_000 ? 'fast' : 'normal';
        const [gasParams, gasLimit] = await Promise.all([
            getOptimalGas(gasPriority),
            estimateGasWithBuffer(bridgeContract, 'mintAndTransfer',
                [metamaskAddress, amountToMint, depositIdBytes32, signatures]),
        ]);

        const txOpts = { ...gasParams, ...(gasLimit ? { gasLimit } : {}) };
        const tx      = await bridgeContract.mintAndTransfer(metamaskAddress, amountToMint, depositIdBytes32, signatures, txOpts);
        await dbMarkMintEthSent({ txid: hash, vout, ethTxHash: tx.hash });
        const receipt = await tx.wait();

        await dbAddProcessedTx({
            txid: hash,
            vout,
            depositAddress,
            depositId: depositIdBytes32,
            state: 'completed',
            ethAddress: metamaskAddress,
            btcAmount: amountInSatoshi,
            ethTxHash: receipt.hash,
        });

        console.log(`✅ [MINT OK] TX: ${receipt.hash}`);
        return receipt.hash;
    } catch (error) {
        await dbMarkMintFailed({ txid: hash, vout, error: error?.revert?.args?.[0] || error?.reason || error.message });
        throw error;
    }
}

function getOutputAddresses(output) {
    const addresses = [];
    if (Array.isArray(output?.addresses)) addresses.push(...output.addresses);
    if (output?.address) addresses.push(output.address);
    if (output?.scriptpubkey_address) addresses.push(output.scriptpubkey_address);
    return [...new Set(addresses.filter(Boolean))];
}

async function findRegisteredDepositOutput(outputs, preferredAddress) {
    if (!Array.isArray(outputs)) return null;

    for (const [index, out] of outputs.entries()) {
        const addresses = getOutputAddresses(out);
        if (preferredAddress && !addresses.includes(preferredAddress)) continue;
        for (const address of addresses) {
            const user = await dbGetUserByBtc(address);
            if (user) {
                return { out, index, btcAddress: address, user };
            }
        }
    }

    if (preferredAddress) return null;

    for (const [index, out] of outputs.entries()) {
        for (const address of getOutputAddresses(out)) {
            const user = await dbGetUserByBtc(address);
            if (user) {
                return { out, index, btcAddress: address, user };
            }
        }
    }

    return null;
}

// =================================================================================
// ✅ WEBHOOK ENDPOINT (Güvenli)
// =================================================================================
app.post('/webhook', webhookLimiter, async (req, res) => {

    // 1. ✅ BlockCypher imza doğrulama
    if (!verifyBlockCypherWebhook(req)) {
        console.warn("[WEBHOOK] Geçersiz imza — istek reddedildi.");
        return res.status(401).send('Yetkisiz.');
    }

    // Raw buffer'ı JSON'a çevir
    let body;
    try {
        body = JSON.parse(req.body.toString());
    } catch {
        return res.status(400).send('Geçersiz JSON.');
    }

    const { hash, confirmations, outputs, address: webhookAddress } = body;

    const txAmount = outputs?.reduce((s, o) => s + (o.value || 0), 0) || 0;
    const requiredConfs = BTC_REQUIRED_CONFIRMATIONS;
    if (!hash || confirmations < requiredConfs) {
        console.log(`[CONF] TX ${hash}: ${confirmations}/${requiredConfs} onay (${txAmount} sat)`);
        return res.status(200).send('Onay bekleniyor.');
    }

    let metamaskAddress, amountInSatoshi, depositVout, btcAddress;

    try {
        const depositEntry = await findRegisteredDepositOutput(outputs, webhookAddress);
        const depositOutput = depositEntry?.out;
        depositVout = depositEntry?.index;
        btcAddress = depositEntry?.btcAddress;
        amountInSatoshi = depositOutput?.value;

        if (!btcAddress || !amountInSatoshi) return res.status(400).send('Geçersiz webhook çıktısı.');

        const depositId = computeDepositId(hash, depositVout, btcAddress, amountInSatoshi);
        const alreadyProcessed = await dbGetProcessedDeposit({ txid: hash, vout: depositVout, depositId });
        if ((alreadyProcessed?.state || null) === 'completed') {
            console.log(`[TEKRAR] Deposit ${hash}:${depositVout} zaten işlenmiş.`);
            return res.status(200).send('Zaten işlendi.');
        }

        const user = depositEntry.user;
        if (!user) return res.status(400).send('Kayıtsız adres.');

        metamaskAddress = user.eth_address;

        // 2. ✅ TX'i blockchain'den bağımsız olarak doğrula
        // TEST_MODE=true ise doğrulamayı atla (sadece local test için)
        const isValid = process.env.TEST_MODE === 'true'
            ? true
            : await verifyBtcTransaction(hash, depositVout, btcAddress, amountInSatoshi);
        if (!isValid) {
            console.error(`[WEBHOOK] TX ${hash} blockchain doğrulamasından geçemedi. Reddedildi.`);
            return res.status(400).send('TX doğrulaması başarısız.');
        }

        enqueueMintJob({
            txid: hash,
            vout: depositVout,
            depositAddress: btcAddress,
            depositId,
            ethAddress: metamaskAddress,
            btcAmount: amountInSatoshi,
            isRetry: false,
            source: 'WEBHOOK',
        }).catch(() => {});
        res.status(200).send('İşlem kuyruğa alındı.');

    } catch (error) {
        const errorMessage = error?.revert?.args[0] || error?.reason || error.message;

        if (errorMessage === 'Dust Limiti Altında') {
            return res.status(200).send('Dust Limiti Altında.');
        }

        console.error(`[Bridge Hata] TXID: ${hash}`, errorMessage);

        const existingFailed = await dbGetFailedTx(hash);
        if (!existingFailed) {
            const depositId = (depositVout !== undefined && btcAddress && amountInSatoshi)
                ? computeDepositId(hash, depositVout, btcAddress, amountInSatoshi)
                : null;
            await dbAddFailedTx({
                txid: hash,
                vout: depositVout || 0,
                depositAddress: btcAddress,
                depositId,
                ethAddress: metamaskAddress || "Bilinmiyor",
                btcAmount: amountInSatoshi || 0,
                error: errorMessage,
            });
        }
        res.status(500).send('Internal Server Error');
    }
});

// =================================================================================
// 📊 /stats ENDPOINT — Protocol analytics (on-chain)
// =================================================================================

const STATS_ADDRESSES = {
    oxoBTC:       process.env.OXOBTC_TOKEN_ADDRESS || process.env.OXOBTC_ADDRESS || DEPLOYMENT_CONTRACTS.oxoBTC,
    oxo:          process.env.OXO_ADDRESS || DEPLOYMENT_CONTRACTS.oxo,
    staking:      process.env.STAKING_CONTRACT_ADDRESS || process.env.STAKING_ADDRESS || DEPLOYMENT_CONTRACTS.staking,
    treasury:     process.env.TREASURY_CONTRACT_ADDRESS || process.env.TREASURY_ADDRESS || DEPLOYMENT_CONTRACTS.treasury,
    factory:      process.env.OXO_SWAP_FACTORY_ADDRESS || process.env.FACTORY_ADDRESS || DEPLOYMENT_CONTRACTS.factory,
    weth:         process.env.WETH_ADDRESS || DEPLOYMENT_CONTRACTS.weth,
    ethUsdOracle: process.env.ETH_USD_ORACLE || DEPLOYMENT_CONTRACTS.ethUsdOracle, // Chainlink ETH/USD Sepolia
};

const STATS_ABI = [
    'function totalSupply() view returns (uint256)',
    'function balanceOf(address) view returns (uint256)',
    'function getReserves() view returns (uint112 r0, uint112 r1, uint32 ts)',
    'function token0() view returns (address)',
    'function pool0() view returns (uint256 totalStaked, uint256 oxoPerSecond, uint256 accOxoPerShare, uint256 lastRewardTime)',
    'function pool1() view returns (uint256 totalStaked, uint256 accEthPerShare, uint256 accOxoBtcPerShare)',
    'function getBtcPrice() view returns (uint256)',
    'function reserveETH() view returns (uint256)',
    'function reserveOxoBtc() view returns (uint256)',
    'function getPair(address,address) view returns (address)',
    'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
];

let statsCache = null, statsCacheTime = 0;
const STATS_TTL = 5 * 60 * 1000;

app.get('/stats', loginLimiter, async (req, res) => {
    try {
        if (statsCache && Date.now() - statsCacheTime < STATS_TTL) return res.json(statsCache);

        const mk = addr => new Contract(addr, STATS_ABI, provider);
        const oxoBTCC  = mk(STATS_ADDRESSES.oxoBTC);
        const stakingC = mk(STATS_ADDRESSES.staking);
        const treasuryC= mk(STATS_ADDRESSES.treasury);
        const factoryC = mk(STATS_ADDRESSES.factory);

        const ethOracleC = mk(STATS_ADDRESSES.ethUsdOracle);
        const [oxoBtcSupply, pool0, pool1, btcPrice, ethPriceRaw, resETH, resBTC, pairAddr] = await Promise.all([
            oxoBTCC.totalSupply(),
            stakingC.pool0(),
            stakingC.pool1(),
            stakingC.getBtcPrice(),
            ethOracleC.latestRoundData().then(r => r.answer).catch(() => null),
            treasuryC.reserveETH(),
            treasuryC.reserveOxoBtc(),
            factoryC.getPair(STATS_ADDRESSES.oxoBTC, STATS_ADDRESSES.weth),
        ]);

        let dexEth = 0n, dexBtc = 0n;
        if (pairAddr && pairAddr !== ethers.ZeroAddress) {
            const pairC = mk(pairAddr);
            const [r0, r1] = await pairC.getReserves();
            const t0 = await pairC.token0();
            const isBtc0 = t0.toLowerCase() === STATS_ADDRESSES.oxoBTC.toLowerCase();
            dexBtc = isBtc0 ? r0 : r1;
            dexEth = isBtc0 ? r1 : r0;
        }

        const btcUsd   = parseFloat(ethers.formatUnits(btcPrice, 18));
        // Chainlink ETH/USD (8 decimals); fallback to btcUsd/15 if oracle unavailable
        const ethUsd   = ethPriceRaw ? parseFloat(ethers.formatUnits(ethPriceRaw, 8)) : btcUsd / 15;
        const supplyF  = parseFloat(ethers.formatUnits(oxoBtcSupply, 8));
        const staked0F = parseFloat(ethers.formatUnits(pool0.totalStaked, 8));
        const staked1F = parseFloat(ethers.formatUnits(pool1.totalStaked, 18));
        const dexEthF  = parseFloat(ethers.formatEther(dexEth));
        const dexBtcF  = parseFloat(ethers.formatUnits(dexBtc, 8));
        const opsF     = parseFloat(ethers.formatUnits(pool0.oxoPerSecond, 18));

        const dexTvl   = dexEthF * ethUsd + dexBtcF * btcUsd;
        const stakeTvl = staked0F * btcUsd;
        const resUsd   = parseFloat(ethers.formatEther(resETH)) * ethUsd + parseFloat(ethers.formatUnits(resBTC, 8)) * btcUsd;
        const annualOxoPerBtc = staked0F > 0 ? (opsF * 86400 * 365) / staked0F : 0;

        statsCache = {
            timestamp: Date.now(),
            btcPriceUsd: btcUsd.toFixed(0),
            ethPriceUsd: ethUsd.toFixed(0),
            oxoBtc: { supply: supplyF.toFixed(8), supplyUsd: (supplyF * btcUsd).toFixed(0) },
            staking: {
                pool0Staked: staked0F.toFixed(8), pool0StakedUsd: stakeTvl.toFixed(0),
                pool1Staked: staked1F.toFixed(2),
                oxoPerSecond: opsF.toFixed(4),
                annualOxoPerOxoBtc: annualOxoPerBtc.toFixed(2),
            },
            dex: { ethReserve: dexEthF.toFixed(6), btcReserve: dexBtcF.toFixed(8), tvlUsd: dexTvl.toFixed(0), pairAddress: pairAddr },
            treasury: { reserveEthUsd: resUsd.toFixed(0) },
            tvl: { total: (dexTvl + stakeTvl).toFixed(0), staking: stakeTvl.toFixed(0), dex: dexTvl.toFixed(0) },
        };
        statsCacheTime = Date.now();
        res.json(statsCache);
    } catch(e) {
        console.error('[/stats]', e.message);
        res.status(500).json({ error: 'Stats fetch failed' });
    }
});

// =================================================================================
// ✅ /retryFailed ENDPOINT (Admin Auth Korumalı)
// =================================================================================
app.post('/retryFailed', retryLimiter, adminAuth, async (req, res) => {
    const transactionsToRetry = await dbGetUnretriedFailed();
    if (transactionsToRetry.length === 0) {
        return res.status(200).json({ message: "Yeniden denenecek başarısız işlem yok." });
    }

    console.log(`\n🔄 RETRY: ${transactionsToRetry.length} işlem deneniyor...`);
    let successCount = 0, failCount = 0;
    const remainingFailed = [];

    for (const tx of transactionsToRetry) {
        if (!tx.depositAddress) {
            console.warn(`[RETRY SKIP] ${tx.txid}: depositAddress/vout eksik; güvenli retry yapılamaz.`);
            await dbMarkRetried(tx.txid);
            failCount++;
            continue;
        }
        const depositId = tx.depositId || computeDepositId(tx.txid, tx.vout || 0, tx.depositAddress, tx.btcAmount);
        const alreadyProcessed = await dbGetProcessedDeposit({ txid: tx.txid, vout: tx.vout || 0, depositId });
        if ((alreadyProcessed?.state || null) === 'completed') {
            console.log(`[RETRY SKIP] ${tx.txid}:${tx.vout || 0}: Zaten başarılı.`);
            await dbMarkRetried(tx.txid);
            successCount++;
            continue;
        }
        try {
            await enqueueMintJob({
                txid: tx.txid,
                vout: tx.vout || 0,
                depositAddress: tx.depositAddress,
                depositId,
                ethAddress: tx.ethAddress,
                btcAmount: tx.btcAmount,
                isRetry: true,
                source: 'RETRY',
            });
            await dbMarkRetried(tx.txid);
            successCount++;
        } catch (error) {
            console.error(`[RETRY HATA] ${tx.txid}: ${error.message}`);
            remainingFailed.push(tx.txid);
            failCount++;
        }
    }

    res.status(200).json({
        message: `Tamamlandı. Başarılı: ${successCount}, Başarısız: ${failCount}.`,
        totalTried: transactionsToRetry.length,
        successfullyProcessed: successCount,
        newlyFailed: failCount,
        remainingFailed,
    });
});

// =================================================================================
// ✅ ADMIN ENDPOINTS — Kill switch + system status
// =================================================================================

// GET /admin/status — sistem durumu
app.get('/admin/status', adminAuth, (req, res) => {
    res.json({
        mintPaused,
        uptime: process.uptime(),
        memory: process.memoryUsage().rss,
        timestamp: new Date().toISOString(),
    });
});

// GET /api/reserves — herkese açık proof-of-reserves verisi
app.get('/api/reserves', async (req, res) => {
    try {
        res.json({
            btcCustodyAddress: multiSigAddress || null,
            network: 'testnet',
            lastUpdated: new Date().toISOString(),
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── BTC mesaj imzası doğrulama (classic ECDSA / Bitcoin Signed Message) ────────
function varIntBuf(n) {
    if (n < 0xfd) return Buffer.from([n]);
    const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b;
}
function btcMessageHash(message) {
    const prefix = Buffer.from('\x18Bitcoin Signed Message:\n', 'binary');
    const msgBuf = Buffer.from(message, 'utf8');
    const full   = Buffer.concat([prefix, varIntBuf(msgBuf.length), msgBuf]);
    return crypto.createHash('sha256')
        .update(crypto.createHash('sha256').update(full).digest())
        .digest();
}
function verifyBtcSignature(message, address, signatureB64) {
    const sigBuf = Buffer.from(signatureB64, 'base64');
    if (sigBuf.length !== 65) throw new Error('Invalid BTC signature length');
    const flag       = sigBuf[0];
    const compressed = flag >= 31;
    const recoveryId = (flag - (compressed ? 31 : 27)) & 3;
    const sig        = sigBuf.slice(1);
    const hash       = btcMessageHash(message);
    const pubkey     = tinysecp.recover(hash, sig, recoveryId, compressed);
    if (!pubkey) return false;
    const pubBuf = Buffer.from(pubkey);
    // P2WPKH (bc1q...)
    try { if (bitcoin.payments.p2wpkh({ pubkey: pubBuf }).address === address) return true; } catch {}
    // P2PKH (1...)
    try { if (bitcoin.payments.p2pkh({ pubkey: pubBuf }).address === address) return true; } catch {}
    // P2SH-P2WPKH (3...)
    try {
        const p2sh = bitcoin.payments.p2sh({ redeem: bitcoin.payments.p2wpkh({ pubkey: pubBuf }) });
        if (p2sh.address === address) return true;
    } catch {}
    return false;
}

// Tek kullanımlık / geçici email sağlayıcıları
const DISPOSABLE_DOMAINS = new Set([
    'mailinator.com','guerrillamail.com','guerrillamail.org','guerrillamail.net',
    'guerrillamail.de','guerrillamail.info','guerrillamail.biz','grr.la','sharklasers.com',
    'guerrillamailblock.com','spam4.me','yopmail.com','yopmail.fr','cool.fr.nf',
    'jetable.fr.nf','nospam.ze.tc','nomail.xl.cx','mega.zik.dj','speed.1s.fr',
    'yep.it','cool.fr.nf','trashmail.at','trashmail.com','trashmail.io','trashmail.me',
    'trashmail.net','trashmail.org','dispostable.com','mailnull.com','spamgourmet.com',
    'spamgourmet.net','spamgourmet.org','spamspot.com','tempmail.com','temp-mail.org',
    'throwam.com','throwam.net','33mail.com','mailnesia.com','mailnull.com',
    'maildrop.cc','throwam.com','spamfree24.org','spam4.me','spamgap.com',
]);

// POST /api/waitlist — email ile kayıt (Supabase)
async function verifyTurnstileToken(secret, token, ip) {
    if (!token || typeof token !== 'string') return false;
    try {
        const body = new URLSearchParams();
        body.set('secret', secret);
        body.set('response', token);
        if (ip) body.set('remoteip', ip);

        const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            body,
        });
        const data = await response.json();
        return data.success === true;
    } catch (e) {
        console.error('[Waitlist] Turnstile verification failed:', e.message);
        return false;
    }
}

app.post('/api/waitlist', waitlistLimiter, async (req, res) => {
    try {
        if (!supabase) {
            return res.status(503).json({ error: 'Waitlist service is not configured.' });
        }

        const { email } = req.body;

        if (!email || typeof email !== 'string') {
            return res.status(400).json({ error: 'Email gerekli.' });
        }
        const normalized = email.trim().toLowerCase();
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(normalized) || normalized.length > 254) {
            return res.status(400).json({ error: 'Geçersiz email adresi.' });
        }
        const domain = normalized.split('@')[1];
        if (DISPOSABLE_DOMAINS.has(domain)) {
            return res.status(400).json({ error: 'Geçici email adresleri kabul edilmiyor.' });
        }

        // Optional bot verification before storing or revealing waitlist state.
        const turnstileSecret = process.env.TURNSTILE_SECRET_KEY;
        if (IS_PRODUCTION && !turnstileSecret) {
            return res.status(503).json({ error: 'Waitlist verification is not configured.' });
        }
        if (turnstileSecret) {
            const token = req.headers['x-turnstile-token'] || req.body?.turnstileToken;
            const ok = await verifyTurnstileToken(turnstileSecret, token, req.ip);
            if (!ok) return res.status(400).json({ error: 'Verification failed.' });
        }

        // Duplicate lookup
        const { data: existing } = await supabase
            .from('waitlist')
            .select('id')
            .eq('email', normalized)
            .maybeSingle();

        if (existing) {
            const { count } = await supabase.from('waitlist').select('*', { count: 'exact', head: true });
            return res.json({ success: true, duplicate: true, position: count });
        }

        // Kaydet
        const { error } = await supabase.from('waitlist').insert({
            email:    normalized,
            ip:       req.ip,
        });

        if (error) throw new Error(error.message);

        const { count } = await supabase.from('waitlist').select('*', { count: 'exact', head: true });
        console.log(`[Waitlist] Yeni kayıt: ${normalized} (sıra: ${count})`);
        res.json({ success: true, position: count });
    } catch (e) {
        console.error('[Waitlist] Hata:', e.message);
        res.status(500).json({ error: 'Sunucu hatası.' });
    }
});

// GET /admin/waitlist — admin: tüm waitlist
app.get('/admin/waitlist', adminAuth, async (req, res) => {
    if (!supabase) {
        return res.status(503).json({ error: 'Waitlist service is not configured.' });
    }

    const { data, count, error } = await supabase
        .from('waitlist')
        .select('*', { count: 'exact' })
        .order('created_at', { ascending: true });

    if (error) return res.status(500).json({ error: error.message });
    res.json({ total: count, emails: data });
});

// GET /admin/redeem-metrics — redeem watchdog istatistikleri
app.get('/admin/redeem-metrics', adminAuth, async (req, res) => {
    try {
        const currentBlock = await provider.getBlockNumber();
        const fromBlock    = Math.max(0, currentBlock - 50_000); // son ~7 gün
        const events       = await bridgeContract.queryFilter(
            bridgeContract.filters.RedeemRequested(), fromBlock, currentBlock
        );

        let stuckCount = 0;
        let oldestPendingSeconds = null;
        const now = Math.floor(Date.now() / 1000);

        for (const ev of events) {
            const info = await bridgeContract.getRedeemInfo(ev.args.redeemHash);
            if (info.state !== 0n) continue; // Pending değil
            const ageSeconds = now - Number(info.requestedAt);
            if (ageSeconds > 30 * 60) stuckCount++;
            if (oldestPendingSeconds === null || ageSeconds > oldestPendingSeconds) {
                oldestPendingSeconds = ageSeconds;
            }
        }

        res.json({
            lastSuccessfulAt:    redeemMetrics.lastSuccessfulAt,
            lastRedeemBlock,
            totalProcessed:      redeemMetrics.totalProcessed,
            totalFailed:         redeemMetrics.totalFailed,
            scanCount:           redeemMetrics.scanCount,
            stuckRequestCount:   stuckCount,
            oldestPendingSeconds,
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// POST /admin/toggle-mint-pause — mint'i aç/kapat (restart gerektirmez)
// Body: { "pause": true } veya { "pause": false }
app.post('/admin/toggle-mint-pause', retryLimiter, adminAuth, (req, res) => {
    const { pause } = req.body;
    if (typeof pause !== 'boolean') {
        return res.status(400).json({ error: '{ "pause": true|false } gerekli.' });
    }
    mintPaused = pause;
    const msg = mintPaused ? '⛔ Mint durduruldu.' : '✅ Mint yeniden aktif.';
    console.warn(`[ADMIN] toggle-mint-pause → mintPaused=${mintPaused}`);
    res.json({ ok: true, mintPaused, message: msg });
});

// =================================================================================
// STAKING EVENT LISTENER
// =================================================================================
const STAKING_EVENTS_ABI = [
    "event Staked(address indexed user, uint8 pool, uint256 amount)",
    "event UnstakeRequested(address indexed user, uint8 pool, uint256 amount, uint256 cooldownEnd)",
    "event Withdrawn(address indexed user, uint8 pool, uint256 amount)",
    "event Claimed(address indexed user, uint8 pool, uint256 oxo, uint256 eth, uint256 oxoBtc)",
    "event Compounded(address indexed user, uint256 oxoAmount)",
    "event FeeDistributed(uint256 ethAmount, uint256 oxoBtcAmount)",
    "event EmissionUpdated(uint256 newOxoPerSecond)",
];

async function listenForStakingEvents() {
    const addr = process.env.STAKING_CONTRACT_ADDRESS || STATS_ADDRESSES.staking;
    if (!addr) { console.log('[STAKING] Adres tanımlı değil, listener devre dışı.'); return; }
    const sc = new Contract(addr, STAKING_EVENTS_ABI, provider);

    sc.on("Staked", (user, pool, amount) => {
        const poolName = Number(pool) === 0 ? 'oxoBTC Pool' : 'OXO Pool';
        const dec = Number(pool) === 0 ? 8 : 18;
        console.log(`[STAKING] 📥 Staked | Pool: ${poolName} | User: ${user} | Amount: ${ethers.formatUnits(amount, dec)}`);
    });
    sc.on("UnstakeRequested", (user, pool, amount, cooldownEnd) => {
        const poolName = Number(pool) === 0 ? 'oxoBTC Pool' : 'OXO Pool';
        const dec = Number(pool) === 0 ? 8 : 18;
        const date = new Date(Number(cooldownEnd) * 1000).toLocaleDateString();
        console.log(`[STAKING] 🔓 Unstake Requested | Pool: ${poolName} | User: ${user} | Amount: ${ethers.formatUnits(amount, dec)} | Ready: ${date}`);
    });
    sc.on("Withdrawn", (user, pool, amount) => {
        const poolName = Number(pool) === 0 ? 'oxoBTC Pool' : 'OXO Pool';
        const dec = Number(pool) === 0 ? 8 : 18;
        console.log(`[STAKING] 💸 Withdrawn | Pool: ${poolName} | User: ${user} | Amount: ${ethers.formatUnits(amount, dec)}`);
    });
    sc.on("Claimed", (user, pool, oxo, eth, oxoBtc) => {
        if (Number(pool) === 0) {
            console.log(`[STAKING] 🎁 Claimed Pool 0 | User: ${user} | OXO: ${ethers.formatUnits(oxo, 18)}`);
        } else {
            console.log(`[STAKING] 🎁 Claimed Pool 1 | User: ${user} | ETH: ${ethers.formatEther(eth)} | oxoBTC: ${ethers.formatUnits(oxoBtc, 8)}`);
        }
    });
    sc.on("Compounded", (user, oxoAmount) => {
        console.log(`[STAKING] 🔄 Compounded | User: ${user} | OXO: ${ethers.formatUnits(oxoAmount, 18)}`);
    });
    sc.on("FeeDistributed", (ethAmount, oxoBtcAmount) => {
        if (ethAmount > 0n) console.log(`[STAKING] 💰 Fee Distributed | ETH: ${ethers.formatEther(ethAmount)}`);
        if (oxoBtcAmount > 0n) console.log(`[STAKING] 💰 Fee Distributed | oxoBTC: ${ethers.formatUnits(oxoBtcAmount, 8)}`);
    });
    sc.on("EmissionUpdated", (newRate) => {
        console.log(`[STAKING] ⚙️  Emission Updated | New Rate: ${ethers.formatUnits(newRate, 18)} OXO/sec`);
    });
    console.log("🟢 Staking event listener aktif");
}

// =================================================================================
// TREASURY EVENT LISTENER
// =================================================================================
const TREASURY_EVENTS_ABI = [
    "event FeeReceived(address indexed from, uint256 ethAmount, uint256 oxoBtcAmount)",
    "event Distributed(uint256 toStakers, uint256 toPol, uint256 toReserve, bool isEth)",
    "event POLAdded(uint256 ethAmount, uint256 oxoBtcAmount, uint256 lpReceived)",
    "event ReserveWithdrawn(address indexed to, uint256 ethAmount, uint256 oxoBtcAmount)",
];

async function listenForTreasuryEvents() {
    const addr = process.env.TREASURY_CONTRACT_ADDRESS || STATS_ADDRESSES.treasury;
    if (!addr) { console.log('[TREASURY] Adres tanımlı değil, listener devre dışı.'); return; }
    const tc = new Contract(addr, TREASURY_EVENTS_ABI, provider);

    tc.on("FeeReceived", (from, ethAmount, oxoBtcAmount) => {
        if (ethAmount > 0n) console.log(`[TREASURY] 📨 Fee Received | ETH: ${ethers.formatEther(ethAmount)} | From: ${from}`);
        if (oxoBtcAmount > 0n) console.log(`[TREASURY] 📨 Fee Received | oxoBTC: ${ethers.formatUnits(oxoBtcAmount, 8)} | From: ${from}`);
    });
    tc.on("Distributed", (toStakers, toPol, toReserve, isEth) => {
        const sym = isEth ? 'ETH' : 'oxoBTC';
        const dec = isEth ? 18 : 8;
        const fmt = v => ethers.formatUnits(v, dec);
        console.log(`[TREASURY] 🏦 Distributed (${sym}) | Stakers: ${fmt(toStakers)} | POL: ${fmt(toPol)} | Reserve: ${fmt(toReserve)}`);
    });
    tc.on("POLAdded", (ethAmount, oxoBtcAmount, lpReceived) => {
        console.log(`[TREASURY] 💧 POL Added | ETH: ${ethers.formatEther(ethAmount)} | oxoBTC: ${ethers.formatUnits(oxoBtcAmount, 8)} | LP: ${ethers.formatUnits(lpReceived, 18)}`);
    });
    tc.on("ReserveWithdrawn", (to, ethAmount, oxoBtcAmount) => {
        console.log(`[TREASURY] ⚠️  Reserve Withdrawn | To: ${to} | ETH: ${ethers.formatEther(ethAmount)} | oxoBTC: ${ethers.formatUnits(oxoBtcAmount, 8)}`);
    });
    console.log("🟢 Treasury event listener aktif");
}

// =================================================================================
// FLASH EXIT KEEPER — chunk'ları otomatik tetikler
// =================================================================================
const FLASH_EXIT_ABI = [
    "event ExitOrderCreated(uint256 indexed orderId, address indexed user, uint256 totalEth, uint256 chunks)",
    "event ChunkExecuted(uint256 indexed orderId, uint256 chunkEth, uint256 oxoBtcGot, uint256 chunksLeft)",
    "event ExitCompleted(uint256 indexed orderId, address indexed user, uint256 totalOxoBtc)",
    "function executeNextChunk(uint256 orderId) external",
    "function getOrder(uint256 orderId) external view returns (address user, string memory btcAddress, uint256 totalEth, uint256 remainingEth, uint256 acquiredOxoBtc, uint256 chunkEth, uint256 maxSlippageBps, uint256 lastChunkTime, uint256 chunksLeft, bool completed, bool cancelled)",
    "function chunkInterval() view returns (uint256)"
];

const FLASH_EXIT_ADDRESS = process.env.FLASH_EXIT_ADDRESS;
let flashExitContract = null;

// Bekleyen order'ları tutan set (orderId → next execution timestamp)
const pendingChunks = new Map();

async function scheduleNextChunk(orderId, delayMs) {
    if (pendingChunks.has(orderId)) return; // zaten planlandı
    pendingChunks.set(orderId, true);
    setTimeout(async () => {
        pendingChunks.delete(orderId);
        try {
            const order = await flashExitContract.getOrder(orderId);
            if (order.completed || order.cancelled || order.chunksLeft === 0n) return;
            console.log(`[FLASH EXIT] Chunk tetikleniyor → Order #${orderId}, kalan: ${order.chunksLeft}`);
            const tx = await flashExitContract.executeNextChunk(orderId);
            await tx.wait();
            console.log(`[FLASH EXIT] Chunk OK → Order #${orderId} | tx: ${tx.hash}`);
        } catch (e) {
            const msg = e?.revert?.args?.[0] || e?.reason || e.message;
            console.error(`[FLASH EXIT] Chunk hatası Order #${orderId}: ${msg}`);
            // Hata "Wait for chunk interval" ise biraz sonra tekrar dene
            if (msg && msg.includes('interval')) {
                scheduleNextChunk(orderId, 35_000);
            }
        }
    }, delayMs);
}

async function listenForFlashExitEvents() {
    if (!FLASH_EXIT_ADDRESS) {
        console.log('[FLASH EXIT] FLASH_EXIT_ADDRESS tanımlı değil, keeper devre dışı.');
        return;
    }
    flashExitContract = new Contract(FLASH_EXIT_ADDRESS, FLASH_EXIT_ABI, signerWallet);

    const interval = Number(await flashExitContract.chunkInterval());
    console.log(`[FLASH EXIT] Keeper aktif | chunkInterval: ${interval}s`);

    // Yeni order → ilk chunk zaten çalışmış, bir sonrakini planla
    flashExitContract.on("ExitOrderCreated", async (orderId, user, totalEth, chunks) => {
        console.log(`[FLASH EXIT] Yeni order #${orderId} | ${chunks} chunk | user: ${user}`);
        if (Number(chunks) > 1) {
            scheduleNextChunk(orderId, (interval + 2) * 1000);
        }
    });

    // Her chunk sonrası → daha chunk varsa planla
    flashExitContract.on("ChunkExecuted", async (orderId, chunkEth, oxoBtcGot, chunksLeft) => {
        console.log(`[FLASH EXIT] Chunk bitti #${orderId} | kalan: ${chunksLeft}`);
        if (Number(chunksLeft) > 0) {
            scheduleNextChunk(orderId, (interval + 2) * 1000);
        }
    });

    flashExitContract.on("ExitCompleted", (orderId, user, totalOxoBtc) => {
        console.log(`[FLASH EXIT] Tamamlandı #${orderId} | ${ethers.formatUnits(totalOxoBtc, 8)} oxoBTC → ${user}`);
    });
}

// =================================================================================
// ETH → BTC REDEEM LİSTENER
// =================================================================================
// =================================================================================
// REDEEM YÜRÜTÜCÜ — Listener ve Scanner'ın ortak mantığı (idempotent)
// =================================================================================
function getLedgerBtcTxHash(row) {
    return row?.btc_tx_hash || row?.btcTxHash || null;
}

async function completeRedeemOnChain(redeemHash, amountSats, btcTxHash) {
    try {
        const info = await bridgeContract.getRedeemInfo(redeemHash);
        if (info.state === 1n) {
            const sentTx = await bridgeContract.markBtcSent(redeemHash, txidToBytes32(btcTxHash));
            await sentTx.wait();
            console.log(`₿ [REDEEM] markBtcSent OK — ${redeemHash} | BTC: ${btcTxHash}`);
        }
        const completeTx = await bridgeContract.markRedeemCompleted(
            redeemHash,
            BigInt(amountSats),
            txidToBytes32(btcTxHash)
        );
        await completeTx.wait();
        await dbMarkRedeemCompleted(redeemHash);
        redeemMetrics.totalProcessed++;
        redeemMetrics.lastSuccessfulAt = new Date().toISOString();
        console.log(`✅ [REDEEM TAMAMLANDI] ${redeemHash} | BTC: ${btcTxHash} | toplam: ${redeemMetrics.totalProcessed}`);
        return true;
    } catch (completeErr) {
        const message = completeErr?.revert?.args?.[0] || completeErr?.reason || completeErr.message;
        await dbMarkRedeemFailed(redeemHash, 'btc_sent_completion_failed', message);
        console.error(`🚨 [REDEEM KRİTİK] BTC gönderildi fakat markRedeemCompleted başarısız!`,
            `hash: ${redeemHash}`, message);
        redeemMetrics.totalFailed++;
        return false;
    }
}

async function executeRedeem(ethAddress, btcAddress, amountSats, redeemHash) {
    // Durable redeem ledger prevents duplicate BTC sends after partial failures.
    // Çift execution koruması
    if (redeemInFlight.has(redeemHash)) {
        console.log(`[REDEEM] Zaten işleniyor, atlanıyor: ${redeemHash}`);
        return;
    }
    redeemInFlight.add(redeemHash);

    try {
        if (amountSats < DUST_LIMIT_SATS) {
            console.warn(`⚠️  [REDEEM] ${amountSats} sats < dust limit — atlanıyor: ${redeemHash}`);
            return;
        }

        // Idempotent kontrol: on-chain state Pending (0) değilse atla
        let ledger = await dbUpsertRedeemProcessing({ redeemHash, ethAddress, btcAddress, amountSats });
        const info = await bridgeContract.getRedeemInfo(redeemHash);
        if (info.state === 1n || info.state === 2n) {
            const existingBtcTxHash = getLedgerBtcTxHash(ledger);
            if (existingBtcTxHash) {
                console.warn(`[REDEEM] Redeem has BTC tx in ledger; retrying on-chain sent/completion: ${redeemHash} | BTC: ${existingBtcTxHash}`);
                await completeRedeemOnChain(redeemHash, amountSats, existingBtcTxHash);
                return;
            }
            console.warn(`[REDEEM] State=${info.state} but no BTC tx in ledger; BTC will not be resent. Manual review required: ${redeemHash}`);
            return;
        }
        if (info.state !== 0n) {
            console.log(`[REDEEM] State=${info.state} (Pending değil) — atlanıyor: ${redeemHash}`);
            return;
        }

        // ── Pending → Processing (cancel kilidi) ──────────────────
        try {
            const lockTx = await bridgeContract.markProcessing(redeemHash);
            await lockTx.wait();
            console.log(`🔒 [REDEEM] markProcessing OK — ${redeemHash}`);
        } catch (lockErr) {
            await dbMarkRedeemFailed(redeemHash, 'mark_processing_failed', lockErr.reason || lockErr.message);
            console.warn(`⚠️  [REDEEM] markProcessing başarısız (${lockErr.reason || lockErr.message}) — ${redeemHash}`);
            redeemMetrics.totalFailed++;
            return;
        }

        // ── BTC gönder ────────────────────────────────────────────
        const btcTxHash = await sendBtcFromMultiSig(btcAddress, amountSats);
        if (!btcTxHash) {
            await dbMarkRedeemFailed(redeemHash, 'btc_send_failed', 'BTC send failed');
            console.error(`❌ [REDEEM HATA] BTC gönderilemedi — ${redeemHash}`);
            redeemMetrics.totalFailed++;
            return;
        }

        // ── Processing → BtcSent → Completed ─────────────────────
        try {
            ledger = await dbMarkRedeemBtcSent(redeemHash, btcTxHash);
            const sentTx = await bridgeContract.markBtcSent(redeemHash, txidToBytes32(btcTxHash));
            await sentTx.wait();
            console.log(`₿ [REDEEM] markBtcSent OK — ${redeemHash} | BTC: ${btcTxHash}`);

            const completeTx = await bridgeContract.markRedeemCompleted(
                redeemHash,
                BigInt(amountSats),
                txidToBytes32(btcTxHash)
            );
            await completeTx.wait();
            await dbMarkRedeemCompleted(redeemHash);
            redeemMetrics.totalProcessed++;
            redeemMetrics.lastSuccessfulAt = new Date().toISOString();
            console.log(`✅ [REDEEM TAMAMLANDI] ${redeemHash} | BTC: ${btcTxHash} | toplam: ${redeemMetrics.totalProcessed}`);
        } catch (completeErr) {
            await dbMarkRedeemFailed(redeemHash, 'btc_sent_completion_failed', completeErr?.revert?.args?.[0] || completeErr?.reason || completeErr.message);
            // BTC gönderildi ama on-chain işaretleme başarısız — kritik loglama
            console.error(`🚨 [REDEEM KRİTİK] BTC gönderildi fakat markRedeemCompleted başarısız!`,
                `hash: ${redeemHash}`, completeErr.message);
            redeemMetrics.totalFailed++;
        }
    } finally {
        redeemInFlight.delete(redeemHash);
    }
}

// =================================================================================
// ETH → BTC REDEEM LİSTENER
// =================================================================================
async function listenForRedeemEvents() {
    bridgeContract.on("RedeemRequested", async (ethAddress, btcAddress, amountBigInt, redeemHash) => {
        try {
            const amountInSatoshi = Number(amountBigInt.toString());
            console.log(`🚨 [REDEEM] ETH: ${ethAddress} → BTC: ${btcAddress} (${amountInSatoshi} sats) | hash: ${redeemHash}`);
            await executeRedeem(ethAddress, btcAddress, amountInSatoshi, redeemHash);
        } catch (err) {
            console.error(`[REDEEM Listener Hatası]`, err.message);
        }
    });
    console.log("🟢 Redeem event listener aktif (ETH → BTC) — state machine etkin");
}

// =================================================================================
// REDEEM WATCHDOG — Kaçırılmış / Stuck Pending redeemler için periyodik tarama
// =================================================================================
async function scanPendingRedeems() {
    redeemMetrics.scanCount++;
    try {
        const currentBlock = await provider.getBlockNumber();
        const fromBlock = lastRedeemBlock > 0 ? lastRedeemBlock + 1 : Math.max(0, currentBlock - 10_000);

        if (fromBlock > currentBlock) return;

        console.log(`[WATCHDOG] Redeem taraması: block ${fromBlock} → ${currentBlock}`);

        const filter   = bridgeContract.filters.RedeemRequested();
        const events   = await bridgeContract.queryFilter(filter, fromBlock, currentBlock);

        let pendingCount = 0;
        for (const ev of events) {
            const { ethAddress, btcAddress, amount, redeemHash } = ev.args;
            const amountSats = Number(amount.toString());

            // Idempotent: on-chain state kontrol et
            const info = await bridgeContract.getRedeemInfo(redeemHash);
            if (info.state === 1n || info.state === 2n) {
                const startedAt = Number(info.processingStartedAt || 0n);
                const ageMinutes = startedAt > 0 ? Math.floor((Date.now() - startedAt * 1000) / 60_000) : 0;
                const ledger = await dbGetRedeemTx(redeemHash);
                const existingBtcTxHash = getLedgerBtcTxHash(ledger);
                if (existingBtcTxHash) {
                    console.warn(`[WATCHDOG] Redeem has BTC tx in ledger; retrying sent/completion (${ageMinutes}dk) - ${redeemHash}`);
                    await executeRedeem(ethAddress, btcAddress, amountSats, redeemHash);
                    continue;
                }
                console.warn(`[WATCHDOG] State=${info.state} redeem tamamlanmamış (${ageMinutes}dk) — ${redeemHash}. BTC tx hash yoksa yeniden BTC göndermeden manuel inceleme gerekir.`);
                continue;
            }
            if (info.state !== 0n) continue; // Pending değil, atla

            pendingCount++;
            const ageMinutes = Math.floor((Date.now() - Number(info.requestedAt) * 1000) / 60_000);
            console.log(`[WATCHDOG] Stuck Pending redeem bulundu (${ageMinutes}dk) — ${redeemHash}`);
            await executeRedeem(ethAddress, btcAddress, amountSats, redeemHash);
        }

        if (events.length > 0) {
            console.log(`[WATCHDOG] Tarama tamamlandı: ${events.length} event, ${pendingCount} pending işlendi`);
        }

        // Checkpoint güncelle
        lastRedeemBlock = currentBlock;
        saveCheckpoint(currentBlock);

    } catch (err) {
        console.error('[WATCHDOG] scanPendingRedeems hatası:', err.message);
    }
}

// =================================================================================
// MEMPOOL.SPACE WEBSOCKET DİNLEYİCİ
// =================================================================================
function trackAddressOnWS(btcAddress) {
    if (mempoolWS && mempoolWS.readyState === WebSocket.OPEN) {
        mempoolWS.send(JSON.stringify({ action: 'track-addresses', data: [btcAddress] }));
        console.log(`[WS] Yeni adres izlemeye eklendi: ${btcAddress}`);
    }
}

function connectMempoolWS() {
    const wsUrl = 'wss://mempool.space/testnet/api/v1/ws';
    console.log('[WS] mempool.space WebSocket bağlanıyor...');

    mempoolWS = new WebSocket(wsUrl);

    let pingInterval = null;

    mempoolWS.on('open', async () => {
        console.log('[WS] mempool.space bağlandı.');
        wsReconnectDelay = 5000; // başarılı bağlantıda gecikmeyi sıfırla
        const allUsers = await dbGetAllUsers();
        const addresses = allUsers.map(u => u.btcAddress || u.btc_address).filter(Boolean);
        if (addresses.length > 0) {
            mempoolWS.send(JSON.stringify({ action: 'track-addresses', data: addresses }));
            console.log(`[WS] ${addresses.length} adres izleniyor.`);
        }
        pingInterval = setInterval(() => {
            if (mempoolWS && mempoolWS.readyState === WebSocket.OPEN) {
                mempoolWS.ping();
            }
        }, 25000);
    });

    mempoolWS.on('pong', () => {
        console.log('[WS] mempool.space pong alındı.');
    });

    mempoolWS.on('message', async (data) => {
        let msg;
        try {
            msg = JSON.parse(data.toString());
        } catch {
            return;
        }

        const txList = msg['address-transactions'];
        if (!Array.isArray(txList)) return;

        for (const tx of txList) {
            if (!tx || !tx.txid) continue;

            // Unconfirmed (mempool) tx → 90 sn sonra REST API ile confirmation kontrol et
            if (!tx.status || !tx.status.confirmed) {
                const txHash = tx.txid;
                scheduleConfirmationPoll(txHash, 90_000);
                console.log(`[WS] Mempool TX algılandı: ${txHash} — 90s sonra confirmation kontrol edilecek`);
                continue;
            }

            const txHash = tx.txid;

            const allUsers = await dbGetAllUsers();

            let targetUser = null;
            let amountSats = 0;
            let depositVout = -1;
            let depositAddress = null;

            for (const [index, out] of (tx.vout || []).entries()) {
                const addr = out.scriptpubkey_address;
                if (!addr) continue;
                const user = allUsers.find(u => (u.btcAddress || u.btc_address) === addr);
                if (user) {
                    targetUser = user;
                    amountSats = out.value;
                    depositVout = index;
                    depositAddress = addr;
                    break;
                }
            }

            if (!targetUser || amountSats < DUST_LIMIT_SATS) continue;

            const ethAddr = targetUser.metamaskAddress || targetUser.eth_address;
            const depositId = computeDepositId(txHash, depositVout, depositAddress, amountSats);
            const alreadyProcessed = await dbGetProcessedDeposit({ txid: txHash, vout: depositVout, depositId });
            if ((alreadyProcessed?.state || null) === 'completed') continue;

            try {
                const isValid = await verifyBtcTransaction(txHash, depositVout, depositAddress, amountSats);
                if (!isValid) {
                    console.log(`[WS] TX ${txHash}:${depositVout} güvenli onay/reorg kontrolünden geçmedi, atlanıyor.`);
                    continue;
                }
                console.log(`[WS] TX kuyruğa alınıyor: ${txHash}:${depositVout} → ${ethAddr} (${amountSats} sats)`);
                enqueueMintJob({
                    txid: txHash,
                    vout: depositVout,
                    depositAddress,
                    depositId,
                    ethAddress: ethAddr,
                    btcAmount: amountSats,
                    isRetry: false,
                    source: 'WS',
                }).catch(() => {});
            } catch (err) {
                const errorMessage = err?.revert?.args[0] || err?.reason || err.message;
                console.error(`[WS HATA] TXID: ${txHash}`, errorMessage);

                const existingFailed = await dbGetFailedTx(txHash);
                if (!existingFailed) {
                    await dbAddFailedTx({
                        txid: txHash,
                        vout: depositVout,
                        depositAddress,
                        depositId,
                        ethAddress: ethAddr,
                        btcAmount: amountSats,
                        error: errorMessage,
                    });
                }
            }
        }
    });

    mempoolWS.on('error', (err) => {
        console.error('[WS] mempool.space hata:', err.message);
    });

    mempoolWS.on('close', () => {
        clearInterval(pingInterval);
        pingInterval = null;
        console.log(`[WS] mempool.space bağlantısı kesildi. ${wsReconnectDelay / 1000}s sonra yeniden bağlanılacak...`);
        mempoolWS = null;
        setTimeout(connectMempoolWS, wsReconnectDelay);
        wsReconnectDelay = Math.min(wsReconnectDelay * 2, WS_MAX_DELAY);
    });
}

// =================================================================================
// POLL CONFIRMATION — WS'de görülen unconfirmed tx için REST API ile confirmation bekle
// =================================================================================
async function pollConfirmation(txHash, attempt = 1) {
    confirmationPolls.delete(txHash);
    const MAX_ATTEMPTS = 20; // 20 × 90s = 30 dk maksimum bekleme
    if (attempt > MAX_ATTEMPTS) {
        console.log(`[POLL] ${txHash}: max deneme aşıldı, vazgeçildi.`);
        return;
    }

    try {
        const res = await axios.get(`https://mempool.space/testnet/api/tx/${txHash}`, { timeout: 6000 });
        const tx = res.data;
        const tipHeight = await getMempoolTipHeight();
        const confirmations = confirmationsFromStatus(tx.status, tipHeight);
        if (confirmations < BTC_REQUIRED_CONFIRMATIONS) {
            // Henüz onaylanmadı, 90s sonra tekrar dene
            scheduleConfirmationPoll(txHash, 90_000, attempt + 1);
            return;
        }
        // Onaylandı — hangi kullanıcıya ait?
        const allUsers = await dbGetAllUsers();
        let targetUser = null, amountSats = 0, depositVout = -1, depositAddress = null;
        for (const [index, out] of (tx.vout || []).entries()) {
            const addr = out.scriptpubkey_address;
            if (!addr) continue;
            const user = allUsers.find(u => (u.btcAddress || u.btc_address) === addr);
            if (user) { targetUser = user; amountSats = out.value; depositVout = index; depositAddress = addr; break; }
        }
        if (!targetUser || amountSats < DUST_LIMIT_SATS) return;

        const ethAddr = targetUser.metamaskAddress || targetUser.eth_address;
        const depositId = computeDepositId(txHash, depositVout, depositAddress, amountSats);
        const alreadyProcessed = await dbGetProcessedDeposit({ txid: txHash, vout: depositVout, depositId });
        if ((alreadyProcessed?.state || null) === 'completed') return;

        try {
            console.log(`[POLL] TX onaylandı (${confirmations}), kuyruğa alınıyor: ${txHash}:${depositVout} → ${ethAddr} (${amountSats} sats)`);
            enqueueMintJob({
                txid: txHash,
                vout: depositVout,
                depositAddress,
                depositId,
                ethAddress: ethAddr,
                btcAmount: amountSats,
                isRetry: false,
                source: 'POLL',
            }).catch(() => {});
        } catch (err) {
            const errorMessage = err?.revert?.args[0] || err?.reason || err.message;
            console.error(`[POLL HATA] ${txHash}: ${errorMessage}`);
            const existingFailed = await dbGetFailedTx(txHash);
            if (!existingFailed) {
                await dbAddFailedTx({
                    txid: txHash,
                    vout: depositVout,
                    depositAddress,
                    depositId,
                    ethAddress: ethAddr,
                    btcAmount: amountSats,
                    error: errorMessage,
                });
            }
        }
    } catch (e) {
        // mempool.space erişilemez, tekrar dene
        scheduleConfirmationPoll(txHash, 90_000, attempt + 1);
    }
}

// =================================================================================
// SUNUCU BAŞLATMA
// =================================================================================
// Backend başlarken kaçırılmış onaylı TX'leri tara ve mint et
async function scanMissedDeposits() {
    console.log('[SCAN] Backend başlarken kaçırılmış TX\'ler taranıyor...');
    const allUsers = await dbGetAllUsers();

    for (const user of allUsers) {
        const btcAddress = user.btcAddress || user.btc_address;
        const ethAddress = user.metamaskAddress || user.eth_address;
        try {
            const res = await axios.get(
                `https://mempool.space/testnet/api/address/${btcAddress}/txs`,
                { timeout: 5000 }
            );
            const tipHeight = await getMempoolTipHeight();
            for (const tx of res.data.slice(0, 10)) {
                const confirmations = confirmationsFromStatus(tx.status, tipHeight);
                if (confirmations < BTC_REQUIRED_CONFIRMATIONS) continue;
                const depositVout = (tx.vout || []).findIndex(o => o.scriptpubkey_address === btcAddress);
                const out = depositVout >= 0 ? tx.vout[depositVout] : null;
                if (!out || out.value < DUST_LIMIT_SATS) continue;
                const depositId = computeDepositId(tx.txid, depositVout, btcAddress, out.value);
                const alreadyProcessed = await dbGetProcessedDeposit({ txid: tx.txid, vout: depositVout, depositId });
                if ((alreadyProcessed?.state || null) === 'completed') continue;

                console.log(`[SCAN] Kaçırılmış TX kuyruğa alınıyor: ${tx.txid}:${depositVout} → ${ethAddress} (${out.value} sats, ${confirmations} conf)`);
                try {
                    enqueueMintJob({
                        txid: tx.txid,
                        vout: depositVout,
                        depositAddress: btcAddress,
                        depositId,
                        ethAddress,
                        btcAmount: out.value,
                        isRetry: false,
                        source: 'SCAN',
                    }).catch(() => {});
                } catch (e) {
                    const msg = e?.revert?.args[0] || e?.reason || e.message;
                    console.error(`[SCAN HATA] ${tx.txid}: ${msg}`);
                    const existingFailed = await dbGetFailedTx(tx.txid);
                    if (!existingFailed) {
                        await dbAddFailedTx({
                            txid: tx.txid,
                            vout: depositVout,
                            depositAddress: btcAddress,
                            depositId,
                            ethAddress,
                            btcAmount: out.value,
                            error: msg,
                        });
                    }
                }
            }
        } catch { /* bu kullanıcı için mempool erişilemedi, geç */ }
    }
    console.log('[SCAN] Tarama tamamlandı.');
}

async function startServer() {
    checkEnvVars();
    deriveMultiSigAddress();

    // DB bağlantısını dene; başarısız olursa lowdb fallback'e geç
    try {
        await db.connect();
        if (db.isConnected()) {
            console.log("🐘 PostgreSQL veritabanına bağlandı.");
        } else {
            console.log("⚠️  PostgreSQL bağlanamadı, LowDB (JSON) fallback kullanılıyor.");
            await setupLowDB();
        }
    } catch (e) {
        console.warn(`⚠️  DB bağlantı hatası: ${e.message} — LowDB fallback kullanılıyor.`);
        await setupLowDB();
    }

    // Redeem checkpoint'i yükle (server yeniden başlatılsa bile blok kaçırılmaz)
    loadCheckpoint();

    app.listen(PORT, () => {
        console.log(`🚀 Server http://localhost:${PORT}`);
        listenForRedeemEvents();
        listenForFlashExitEvents();
        listenForStakingEvents().catch(e => console.error('[STAKING]', e.message));
        listenForTreasuryEvents().catch(e => console.error('[TREASURY]', e.message));
        connectMempoolWS();
        scanMissedDeposits().catch(e => console.error('[SCAN HATA]', e.message));

        // Periyodik deposit tarama: her 2 dakikada bir
        setInterval(() => {
            scanMissedDeposits().catch(e => console.error('[SCAN PERİYODİK HATA]', e.message));
        }, 2 * 60 * 1000);
        console.log('🔄 Periyodik deposit tarama aktif (2 dakika)');

        // Redeem watchdog: her 5 dakikada bir stuck/missed Pending redeemları tara
        scanPendingRedeems().catch(e => console.error('[WATCHDOG HATA]', e.message));
        setInterval(() => {
            scanPendingRedeems().catch(e => console.error('[WATCHDOG PERİYODİK HATA]', e.message));
        }, 5 * 60 * 1000);
        console.log('🔄 Redeem watchdog aktif (5 dakika)');
    });
}

startServer();
