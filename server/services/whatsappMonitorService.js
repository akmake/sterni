import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    DEFAULT_CONNECTION_CONFIG,
    downloadMediaMessage,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    normalizeMessageContent,
    getContentType,
    jidNormalizedUser,
    isPnUser,
    isLidUser,
    isHostedPnUser,
    isHostedLidUser,
    isJidGroup,
    isJidBroadcast,
    isJidNewsletter,
    BufferJSON,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import fs from 'fs';
import { randomUUID } from 'node:crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import NodeCache from 'node-cache';

import WhatsAppMessage from '../models/WhatsAppMessage.js';
import WhatsAppChat from '../models/WhatsAppChat.js';
import WhatsAppMonitorSettings from '../models/WhatsAppMonitorSettings.js';
import User from '../models/userModel.js';
import { pushToUser } from './assignmentNotifier.js';
import { installLegacyOfflineCatchup } from './waMonitorOfflineCatchup.js';

// ============================================================
// ===  CONFIG / PATHS  ===
// ============================================================
// חיבור נפרד לחלוטין מ-whatsappService.js (בוט המייל).
// תיקיית auth ותיקיית מדיה ייעודיות כדי לא לגעת בחיבור הקיים.

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AUTH_FOLDER = path.join(__dirname, '../auth_info_monitor');
const STATE_DIR = path.join(__dirname, '../storage/wa-monitor-state');
const QR_REQUIRED_FILE = path.join(STATE_DIR, 'requires-qr');
// מדיה נשמרת מחוץ ל-/uploads (שמוגש סטטית וללא auth) — רק דרך route מאובטח
const MEDIA_DIR = path.join(__dirname, '../storage/wa-monitor');
// קבצים גדולים מזה לא מורדים אוטומטית (אפשר בדיעבד דרך fetchMediaForMessage)
const AUTO_DOWNLOAD_MAX_BYTES = 100 * 1024 * 1024;

const silentLogger = pino({ level: 'silent' });
const baileysPackageVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.resolve('@whiskeysockets/baileys')), 'utf8')).version;

// Only fixed stage labels, counters and timestamps. Do not pass library objects to the logger.
const emptydiag = () => Object.create(null);
let waDiag = emptydiag();
function countWa(stage, timestamp) {
    const entry = waDiag[stage] ??= { count: 0 };
    entry.count++;
    const sec = Number(timestamp);
    if (Number.isSafeInteger(sec) && sec > 0 && sec <= 4102444800) {
        entry.latestSender = Math.max(entry.latestSender || 0, sec);
    }
}
setInterval(() => {
    if (!Object.keys(waDiag).length) return;
    console.log('[WA-Ingest-Meta]', JSON.stringify({ at: new Date().toISOString(), stages: waDiag }));
    waDiag = emptydiag();
}, 15_000).unref();
const waBaileysLogger = pino({ level: 'info', hooks: { logMethod(args) {
    // Convert these known Baileys logs to fixed counters; discard all original data.
    const label = args.find((value) => typeof value === 'string');
    const labels = new Map([
        ['stream errored out', 'streamError'],
        ['error in handling message', 'receiveError'],
        ['PreKey error detected, uploading and retrying', 'retryRequired'],
        ['Failed to handle retry, attempting basic retry', 'retryError'],
        ['Connection is now AwaitingInitialSync, buffering events', 'waitInitialSync'],
        ['Transitioned to Syncing state', 'startInitialSync'],
        ['App state sync complete, transitioning to Online state and flushing buffer', 'finishInitialSync'],
        ['Timeout in AwaitingInitialSync, forcing state to Online and flushing buffer', 'timeoutInitialSync'],
    ]);
    if (labels.has(label)) countWa(labels.get(label));
    if (typeof label === 'string') {
        const match = /^handled (\d{1,8}) offline messages\/notifications$/.exec(label);
        if (match) console.log('[WA-Ingest-Meta]', JSON.stringify({ at: new Date().toISOString(), offlineComplete: Number(match[1]) }));
    }
} } });

// ============================================================
// ===  STATE  ===
// ============================================================

let sock = null;
let connectionState = 'disconnected';
let currentQRDataURL = null;
let reconnectLock = false;
let reconnectAttempts = 0;
let ioRef = null;
// כל חיבור חדש מקבל מספר דור — אירועים מסוקט ישן מתעלמים מהם
let generation = 0;
const BASE_RECONNECT_DELAY = 3000;
const MAX_RECONNECT_DELAY = 5 * 60_000;
const WATCHDOG_INTERVAL = 5 * 60_000;
const CONNECT_STALE_AFTER = 2 * 60_000;
const VERSION_TIMEOUT = 8_000;
let reconnectTimer = null;
let watchdogTimer = null;
let connectStartedAt = 0;
let requiresQr = false;
let pairing = false;
let credentialWrites = Promise.resolve();
let lastVersion = DEFAULT_CONNECTION_CONFIG.version;

// מונע עיבוד כפול של אותה הודעה בזמן אמת
const msgCache = new NodeCache({ stdTTL: 300, checkperiod: 60 });
// LIDs שכבר מוזגו ל-jid טלפוני (חוסך שאילתות)
const mergedLids = new Set();
// שמות אנשי קשר מסנכרון אנשי הקשר (jid/lid → שם)
const contactNames = new Map();

// ============================================================
// ===  IO ATTACH  ===
// ============================================================

/** מחברים את מופע ה-Socket.IO (נקרא מ-app.js אחרי יצירת io) */
export const attachMonitorIo = (io) => { ioRef = io; };

const emitToAdmins = (event, payload) => {
    try {
        ioRef?.to('admins').emit(event, payload);
        // עמוד הצופה (/wa-view) — רק "משהו השתנה", הוא מושך בעצמו (changedSince) ורואה רק את השיחה במעקב
        if (event !== 'wa-monitor:status') {
            ioRef?.to('wa-viewers').to('admins').emit('wa-view:changed', { at: Date.now() });
        }
    } catch (_) { /* best-effort */ }
};

// ============================================================
// ===  PUBLIC STATUS HELPERS  ===
// ============================================================

export const getMonitorStatus = () => ({
    state: connectionState,
    user: sock?.user?.id || null,
    reconnectAttempts,
});

export const getMonitorQR = () => currentQRDataURL;

// ============================================================
// ===  SETTINGS (מעקב אחרי אנשי קשר מסוימים)  ===
// ============================================================

let settingsCache = null;

/** נרמול מספר טלפון לספרות בפורמט בינלאומי (050-1234567 → 972501234567) */
export const normalizePhone = (input) => {
    let d = String(input || '').replace(/\D/g, '');
    if (d.startsWith('00')) d = d.slice(2);
    if (d.startsWith('0')) d = '972' + d.slice(1);
    return d;
};

export const getMonitorSettings = async () => {
    if (!settingsCache) {
        const s = await WhatsAppMonitorSettings.findOne({ key: 'singleton' }).lean();
        settingsCache = { mode: s?.mode || 'all', tracked: s?.tracked || [] };
    }
    return settingsCache;
};

export const setMonitorSettings = async ({ mode, tracked }) => {
    const cleanTracked = (Array.isArray(tracked) ? tracked : [])
        .map((t) => ({
            jid: String(t?.jid || '').trim(),
            phone: normalizePhone(t?.phone),
            name: String(t?.name || '').trim().slice(0, 100),
        }))
        .filter((t) => t.jid || t.phone)
        .slice(0, 50);
    const cleanMode = mode === 'selected' ? 'selected' : 'all';

    const s = await WhatsAppMonitorSettings.findOneAndUpdate(
        { key: 'singleton' },
        { $set: { mode: cleanMode, tracked: cleanTracked } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    settingsCache = { mode: s.mode, tracked: s.tracked };
    primeTrackedLids().catch(() => {});
    return settingsCache;
};

/** האם השיחה (לפי jid/lid/phone) תואמת לאחד מאנשי הקשר ב-tracked */
export const chatMatchesTracked = (tracked, { jid, lid, phone }) =>
    (tracked || []).some((t) =>
        (t.jid && (t.jid === jid || t.jid === lid)) ||
        (t.phone && phone && t.phone === phone)
    );

/** פילטר Mongo לשיחות/הודעות של אנשי הקשר ב-tracked */
export const trackedChatFilter = (tracked) => {
    const jids = (tracked || []).map((t) => t.jid).filter(Boolean);
    const phones = (tracked || []).map((t) => t.phone).filter(Boolean);
    const or = [];
    if (jids.length) or.push({ jid: { $in: jids } }, { lid: { $in: jids } });
    if (phones.length) or.push({ phone: { $in: phones } });
    return or.length ? { $or: or } : { _id: null }; // אין אנשי קשר → כלום
};

// phone → LID של אנשי הקשר במעקב (נשלף מוואצפ ב-USync). רק תוצאות שנמצאו נשמרות.
const trackedLidByPhone = new Map();

const lidForPhone = async (phone) => {
    if (!phone) return null;
    if (trackedLidByPhone.has(phone)) return trackedLidByPhone.get(phone);
    try {
        const lid = await sock?.signalRepository?.lidMapping?.getLIDForPN(`${phone}@s.whatsapp.net`);
        if (lid) {
            const norm = jidNormalizedUser(lid);
            trackedLidByPhone.set(phone, norm);
            return norm;
        }
    } catch (_) { /* לא מחובר / לא נמצא */ }
    return null;
};

/** מושך מראש את ה-LID של אנשי הקשר במעקב, כדי שהודעות שמגיעות כ-@lid יזוהו */
const primeTrackedLids = async () => {
    const s = await getMonitorSettings();
    for (const t of s.tracked) await lidForPhone(t.phone);
};

/**
 * האם לשמור הודעה מהשיחה הזו (לפי הגדרות המעקב).
 * במצב 'selected', אם השיחה ידועה רק כ-LID — בודקים אם ה-LID שייך למספר במעקב,
 * ואם כן משייכים את השיחה למספר הטלפון (ident משתנה במקום).
 */
const shouldStore = async (ident) => {
    const s = await getMonitorSettings();
    if (s.mode !== 'selected') return true;
    if (chatMatchesTracked(s.tracked, { jid: ident.chatJid, lid: ident.lid, phone: ident.phone })) return true;
    if (!ident.lid || ident.phone) return false;

    for (const t of s.tracked) {
        if (t.phone && (await lidForPhone(t.phone)) === ident.lid) {
            const pnJid = `${t.phone}@s.whatsapp.net`;
            await mergeLidChat(ident.lid, pnJid);
            ident.chatJid = pnJid;
            ident.phone = t.phone;
            return true;
        }
    }
    return false;
};

// ============================================================
// ===  CHAT IDENTITY (LID ↔ טלפון)  ===
// ============================================================
// מאז 2025 וואצפ מזהה הרבה שיחות אישיות לפי LID ('...@lid') במקום מספר טלפון.
// הקוד הישן סינן רק '@s.whatsapp.net' — ולכן רוב ההודעות פשוט נזרקו.

const userPart = (jid) => String(jid || '').split('@')[0].split(':')[0];
const isPersonPn = (jid) => !!(isPnUser(jid) || isHostedPnUser(jid));
const isPersonLid = (jid) => !!(isLidUser(jid) || isHostedLidUser(jid));

/** ממזג שיחה שנשמרה תחת LID לשיחה הטלפונית שלה (הודעות + סיכום) */
const mergeLidChat = async (lidJid, pnJid) => {
    if (!lidJid || !pnJid || lidJid === pnJid || mergedLids.has(lidJid)) return;
    mergedLids.add(lidJid);
    const phone = userPart(pnJid);
    try {
        await WhatsAppMessage.updateMany({ chatJid: lidJid }, { $set: { chatJid: pnJid, phone } });
        const lidChat = await WhatsAppChat.findOne({ jid: lidJid }).lean();
        const pnChat = await WhatsAppChat.findOne({ jid: pnJid }).lean();

        if (!lidChat) {
            if (pnChat) await WhatsAppChat.updateOne({ _id: pnChat._id }, { $set: { lid: lidJid } });
            return;
        }
        if (!pnChat) {
            await WhatsAppChat.updateOne({ _id: lidChat._id }, { $set: { jid: pnJid, phone, lid: lidJid } });
            return;
        }
        const lidNewer = (lidChat.lastMessageAt || 0) > (pnChat.lastMessageAt || 0);
        await WhatsAppChat.updateOne({ _id: pnChat._id }, {
            $set: {
                lid: lidJid,
                name: pnChat.name || lidChat.name || '',
                contactName: pnChat.contactName || lidChat.contactName || '',
                ...(lidNewer ? {
                    lastMessageText: lidChat.lastMessageText,
                    lastMessageAt: lidChat.lastMessageAt,
                    lastFromMe: lidChat.lastFromMe,
                } : {}),
            },
            $inc: { messageCount: lidChat.messageCount || 0, unreadCount: lidChat.unreadCount || 0 },
        });
        await WhatsAppChat.deleteOne({ _id: lidChat._id });
        console.log(`🔗 [WA-Monitor] מוזגה שיחת LID ${lidJid} → ${pnJid}`);
    } catch (err) {
        mergedLids.delete(lidJid);
        console.error('⚠️ [WA-Monitor] מיזוג LID נכשל:', err.message);
    }
};

/**
 * מחזיר זהות קנונית לשיחה אישית, או null לקבוצות/סטטוס/ערוצים.
 * @returns {{chatJid: string, phone: string, lid: string|null} | null}
 */
const resolveChat = async (key) => {
    const raw = key?.remoteJid;
    if (!raw) return null;
    if (isJidGroup(raw) || isJidBroadcast(raw) || isJidNewsletter(raw)) return null;

    const norm = jidNormalizedUser(raw);
    const alt = key.remoteJidAlt ? jidNormalizedUser(key.remoteJidAlt) : null;

    if (isPersonPn(raw)) {
        const lid = alt && isPersonLid(alt) ? alt : null;
        return { chatJid: norm, phone: userPart(norm), lid };
    }
    if (!isPersonLid(raw)) return null;

    // LID — מנסים למצוא את מספר הטלפון
    let pn = alt && isPersonPn(alt) ? alt : null;
    if (!pn) {
        try {
            const found = await sock?.signalRepository?.lidMapping?.getPNForLID(norm);
            if (found) pn = jidNormalizedUser(found);
        } catch (_) { /* mapping לא זמין */ }
    }
    if (pn) {
        await mergeLidChat(norm, pn);
        return { chatJid: pn, phone: userPart(pn), lid: norm };
    }
    return { chatJid: norm, phone: '', lid: norm };
};

// ============================================================
// ===  MESSAGE CONTENT EXTRACTION  ===
// ============================================================

const MEDIA_KEYS = {
    imageMessage: 'image',
    videoMessage: 'video',
    ptvMessage: 'video',        // וידאו-עיגול
    audioMessage: 'audio',
    documentMessage: 'document',
    stickerMessage: 'sticker',
};

// סוגי תוכן טכניים שלא מציגים כהודעה
const IGNORED_TYPES = new Set([
    'senderKeyDistributionMessage',
    'messageContextInfo',
    'pollUpdateMessage',
    'encReactionMessage',
    'keepInChatMessage',
    'pinInChatMessage',
    'deviceSentMessage',
    'callLogMesssage',
    'botInvokeMessage',
]);

const textOf = (c) => {
    if (!c) return '';
    return c.conversation ||
        c.extendedTextMessage?.text ||
        c.imageMessage?.caption ||
        c.videoMessage?.caption ||
        c.ptvMessage?.caption ||
        c.documentMessage?.caption ||
        c.buttonsResponseMessage?.selectedDisplayText ||
        c.templateButtonReplyMessage?.selectedDisplayText ||
        c.listResponseMessage?.title ||
        c.buttonsMessage?.contentText ||
        c.templateMessage?.hydratedTemplate?.hydratedContentText ||
        c.interactiveMessage?.body?.text ||
        '';
};

const contextInfoOf = (c) => {
    if (!c) return null;
    for (const k of Object.keys(c)) {
        if (c[k]?.contextInfo) return c[k].contextInfo;
    }
    return null;
};

const quotedTextOf = (c) => {
    const q = normalizeMessageContent(contextInfoOf(c)?.quotedMessage);
    if (!q) return null;
    const t = textOf(q);
    if (t) return t;
    if (q.imageMessage) return '[תמונה]';
    if (q.videoMessage || q.ptvMessage) return '[סרטון]';
    if (q.audioMessage) return q.audioMessage.ptt ? '[הקלטה]' : '[קובץ שמע]';
    if (q.documentMessage) return `[קובץ${q.documentMessage.fileName ? ': ' + q.documentMessage.fileName : ''}]`;
    if (q.stickerMessage) return '[מדבקה]';
    if (q.locationMessage) return '[מיקום]';
    return null;
};

const phoneFromVcard = (vcard) => {
    const m = /waid=(\d+)/.exec(vcard || '') || /TEL[^:]*:([+\d\s-]+)/.exec(vcard || '');
    return m ? m[1].replace(/\D/g, '') : '';
};

const extensionFor = (type, mime, fileName) => {
    const fromName = fileName && path.extname(fileName).replace('.', '');
    if (fromName) return fromName.slice(0, 10);
    const m = String(mime || '').split(';')[0].trim();
    const known = {
        'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
        'video/mp4': 'mp4', 'video/3gpp': '3gp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3',
        'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr', 'application/pdf': 'pdf',
    };
    if (known[m]) return known[m];
    return { image: 'jpg', video: 'mp4', audio: 'ogg', sticker: 'webp' }[type] || 'bin';
};

/** מפרק תוכן הודעה (אחרי normalize) לשדות שנשמרים ב-DB */
const parseContent = (content) => {
    const ctype = getContentType(content);
    if (!ctype) return null;
    const out = { ctype, type: 'other', text: textOf(content), quotedText: quotedTextOf(content) };

    if (ctype === 'conversation' || ctype === 'extendedTextMessage') {
        out.type = 'text';
    } else if (MEDIA_KEYS[ctype]) {
        const node = content[ctype] || {};
        out.type = MEDIA_KEYS[ctype];
        out.media = {
            mediaMime: node.mimetype || '',
            fileName: node.fileName || '',
            fileSize: Number(node.fileLength || 0) || 0,
            durationSeconds: Number(node.seconds || 0) || 0,
            isVoiceNote: ctype === 'audioMessage' && !!node.ptt,
        };
    } else if (ctype === 'locationMessage' || ctype === 'liveLocationMessage') {
        const n = content[ctype];
        out.type = 'location';
        out.location = { lat: n.degreesLatitude, lng: n.degreesLongitude, name: n.name || '', address: n.address || '' };
        out.text = out.text || n.caption || '';
    } else if (ctype === 'contactMessage') {
        const n = content.contactMessage;
        out.type = 'contact';
        out.contactCard = { name: n.displayName || '', phone: phoneFromVcard(n.vcard) };
    } else if (ctype === 'contactsArrayMessage') {
        const first = content.contactsArrayMessage.contacts?.[0] || {};
        out.type = 'contact';
        out.contactCard = { name: content.contactsArrayMessage.displayName || first.displayName || '', phone: phoneFromVcard(first.vcard) };
    } else if (ctype.startsWith('pollCreationMessage')) {
        const n = content[ctype];
        out.type = 'poll';
        out.poll = { name: n.name || '', options: (n.options || []).map((o) => o.optionName || '') };
    } else if (!out.text) {
        out.text = `[סוג הודעה שלא נתמך בתצוגה: ${ctype}]`;
    }
    return out;
};

const previewOf = (p) => p.text || ({
    image: '📷 תמונה',
    video: '🎥 סרטון',
    audio: p.media?.isVoiceNote ? '🎤 הקלטה' : '🎵 קובץ שמע',
    document: `📎 ${p.media?.fileName || 'קובץ'}`,
    sticker: 'מדבקה',
    location: '📍 מיקום',
    contact: `👤 ${p.contactCard?.name || 'איש קשר'}`,
    poll: `📊 ${p.poll?.name || 'סקר'}`,
}[p.type] || '');

// ============================================================
// ===  MEDIA DOWNLOAD  ===
// ============================================================

const ensureMediaDir = () => {
    if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
};

/** מוריד מדיה של הודעה ושומר לדיסק. מחזיר את שם הקובץ. */
const downloadAndSave = async (m, { messageId, type, mediaMime, fileName }) => {
    ensureMediaDir();
    const buffer = await downloadMediaMessage(m, 'buffer', {}, {
        logger: silentLogger,
        // מבקש מהטלפון להעלות שוב מדיה שפג תוקפה בשרתי וואצפ (הקוד הישן העביר כאן את sock עצמו — קרס)
        reuploadRequest: (msg) => sock.updateMediaMessage(msg),
    });
    const ext = extensionFor(type, mediaMime, fileName);
    const safeName = `${messageId.replace(/[^A-Za-z0-9_-]/g, '')}.${ext}`;
    fs.writeFileSync(path.join(MEDIA_DIR, safeName), buffer);
    return { mediaPath: safeName, fileSize: buffer.length };
};

/**
 * הורדת מדיה בדיעבד (היסטוריה / הורדה שנכשלה) לפי ההודעה הגולמית השמורה.
 * מחזיר את ההודעה המעודכנת, או זורק שגיאה.
 */
export const fetchMediaForMessage = async (messageId) => {
    if (!sock || connectionState !== 'connected') throw new Error('חיבור הוואצפ לא פעיל');
    const doc = await WhatsAppMessage.findOne({ messageId }).select('+raw').lean();
    if (!doc) throw new Error('הודעה לא נמצאה');
    if (doc.mediaPath && resolveMediaPath(doc.mediaPath)) return doc;
    if (!doc.raw) throw new Error('אין נתוני מדיה להודעה זו');

    const m = JSON.parse(doc.raw, BufferJSON.reviver);
    const saved = await downloadAndSave(m, doc);
    const updated = await WhatsAppMessage.findOneAndUpdate(
        { messageId },
        { $set: { mediaPath: saved.mediaPath, mediaUnavailable: false, fileSize: doc.fileSize || saved.fileSize } },
        { new: true }
    ).lean();
    emitToAdmins('wa-monitor:update', { messageId, chatJid: doc.chatJid, patch: { mediaPath: saved.mediaPath, mediaUnavailable: false } });
    return updated;
};

// ============================================================
// ===  EDIT / DELETE / REACTION  ===
// ============================================================

const PROTOCOL_REVOKE = 0;
const PROTOCOL_EDIT = 14;

const emitPatch = (messageId, chatJid, patch) => emitToAdmins('wa-monitor:update', { messageId, chatJid, patch });

const handleProtocol = async (pm, ident) => {
    const targetId = pm?.key?.id;
    if (!targetId) return;

    if (pm.type === PROTOCOL_REVOKE) {
        // "נמחקה לכולם" — שומרים את התוכן המקורי ומסמנים
        const patch = { deleted: true, deletedAt: new Date() };
        const r = await WhatsAppMessage.updateOne({ messageId: targetId }, { $set: patch });
        if (r.matchedCount) emitPatch(targetId, ident.chatJid, patch);
        return;
    }

    if (pm.type === PROTOCOL_EDIT) {
        const newText = textOf(normalizeMessageContent(pm.editedMessage));
        const target = await WhatsAppMessage.findOne({ messageId: targetId }).select('text originalText').lean();
        if (!target) return;
        const patch = { text: newText, edited: true, editedAt: new Date() };
        if (target.originalText == null) patch.originalText = target.text || '';
        await WhatsAppMessage.updateOne({ messageId: targetId }, { $set: patch });
        emitPatch(targetId, ident.chatJid, patch);
    }
    // שאר סוגי protocolMessage (סנכרון היסטוריה, מפתחות וכו') — טכניים, מתעלמים
};

const handleReaction = async (rm, fromMe) => {
    const targetId = rm?.key?.id;
    if (!targetId) return;
    const target = await WhatsAppMessage.findOne({ messageId: targetId }).select('chatJid reactions').lean();
    if (!target) return;
    // ריאקציה אחת לכל צד; טקסט ריק = הסרה
    const reactions = (target.reactions || []).filter((r) => r.fromMe !== fromMe);
    if (rm.text) reactions.push({ emoji: rm.text, fromMe, at: new Date() });
    await WhatsAppMessage.updateOne({ messageId: targetId }, { $set: { reactions } });
    emitPatch(targetId, target.chatJid, { reactions });
};

// ============================================================
// ===  STORE  ===
// ============================================================

/**
 * שומר הודעה בודדת (משני הכיוונים) + מעדכן את סיכום השיחה.
 * @param {object} m                  אובייקט ההודעה של Baileys
 * @param {object} opts
 * @param {boolean} opts.live         true = הגיעה עכשיו (messages.upsert) → מורידים מדיה ודוחפים סוקט
 * @param {boolean} [opts.notify]     true = הודעה חדשה "אמיתית" (type notify) → מעלה מונה לא-נקראו
 */
const storeMessage = async (m, { live, notify = false }) => {
    try {
        if (!m?.message || !m.key?.id) { countWa('noDecodedMessage', m?.messageTimestamp); return; }

        const ident = await resolveChat(m.key);
        if (!ident) { countWa('notDirectChat', m.messageTimestamp); return; }
        if (!(await shouldStore(ident))) { countWa('notTracked', m.messageTimestamp); return; }

        const content = normalizeMessageContent(m.message);
        const ctype = getContentType(content);
        if (!ctype || IGNORED_TYPES.has(ctype)) { countWa('ignoredContentType', m.messageTimestamp); return; }

        const fromMe = !!m.key.fromMe;

        if (ctype === 'protocolMessage') return handleProtocol(content.protocolMessage, ident);
        if (ctype === 'reactionMessage') return handleReaction(content.reactionMessage, fromMe);

        const messageId = m.key.id;

        // מניעת כפל-עיבוד בזמן אמת (Baileys שולח לפעמים פעמיים)
        if (live) {
            if (msgCache.get(messageId)) { countWa('recentDuplicate', m.messageTimestamp); return; }
            msgCache.set(messageId, true);
        }

        const parsed = parseContent(content);
        if (!parsed) { countWa('unsupportedContentType', m.messageTimestamp); return; }

        const senderName = fromMe ? '' : (m.pushName || m.verifiedBizName || '');
        const tsSeconds = Number(m.messageTimestamp) || Math.floor(Date.now() / 1000);
        const timestamp = new Date(tsSeconds * 1000);

        const doc = {
            messageId,
            chatJid: ident.chatJid,
            phone: ident.phone,
            fromMe,
            senderName,
            type: parsed.type,
            text: parsed.text,
            quotedText: parsed.quotedText,
            timestamp,
        };
        if (parsed.location) doc.location = parsed.location;
        if (parsed.contactCard) doc.contactCard = parsed.contactCard;
        if (parsed.poll) doc.poll = parsed.poll;
        if (parsed.media) {
            Object.assign(doc, parsed.media);
            doc.mediaUnavailable = true; // עד שהקובץ יורד בפועל
            // ההודעה הגולמית נשמרת כדי לאפשר הורדה בדיעבד (גם להיסטוריה)
            doc.raw = JSON.stringify({ key: m.key, message: m.message }, BufferJSON.replacer);
        }

        // insert-only: אירוע כפול / סנכרון היסטוריה חוזר לא דורס הודעה קיימת (כולל mediaPath שכבר ירד)
        const res = await WhatsAppMessage.updateOne(
            { messageId },
            { $setOnInsert: doc },
            { upsert: true }
        );
        const isNew = res.upsertedCount > 0;
        countWa(isNew ? 'inserted' : 'existing', m.messageTimestamp);
        if (!isNew) return;

        // ── עדכון סיכום השיחה ──
        const chatSet = {};
        if (ident.phone) chatSet.phone = ident.phone;
        if (ident.lid) chatSet.lid = ident.lid;
        if (senderName) chatSet.name = senderName;
        const knownName = contactNames.get(ident.chatJid) || (ident.lid && contactNames.get(ident.lid));
        if (knownName) chatSet.contactName = knownName;

        await WhatsAppChat.updateOne(
            { jid: ident.chatJid },
            {
                ...(Object.keys(chatSet).length ? { $set: chatSet } : {}),
                $inc: { messageCount: 1, unreadCount: (notify && !fromMe) ? 1 : 0 },
            },
            { upsert: true }
        );
        // lastMessage מתעדכן רק אם ההודעה הזו חדשה יותר (חשוב בסנכרון היסטוריה)
        await WhatsAppChat.updateOne(
            { jid: ident.chatJid, $or: [{ lastMessageAt: null }, { lastMessageAt: { $lte: timestamp } }] },
            { $set: { lastMessageText: previewOf(parsed), lastMessageAt: timestamp, lastFromMe: fromMe } }
        );

        // ── דחיפה חיה לפאנל ── (לפני הורדת מדיה, כדי שהודעה תופיע מיד)
        const { raw: _raw, ...publicDoc } = doc;
        if (live) emitToAdmins('wa-monitor:message', { ...publicDoc, timestamp: timestamp.toISOString() });
        if (live) notifyViewersOfMessage(ident, { fromMe, senderName, preview: previewOf(parsed) }).catch(() => {});

        // ── מדיה ── מורידים אוטומטית רק בהודעות חיות; היסטוריה — לפי דרישה
        if (parsed.media && live && (!doc.fileSize || doc.fileSize <= AUTO_DOWNLOAD_MAX_BYTES)) {
            try {
                const saved = await downloadAndSave(m, doc);
                const patch = { mediaPath: saved.mediaPath, mediaUnavailable: false };
                if (!doc.fileSize) patch.fileSize = saved.fileSize;
                await WhatsAppMessage.updateOne({ messageId }, { $set: patch });
                emitPatch(messageId, ident.chatJid, patch);
            } catch (dlErr) {
                console.error(`⚠️ [WA-Monitor] הורדת מדיה נכשלה (${parsed.type}):`, dlErr.message);
            }
        }
    } catch (err) {
        countWa('ingestError', m?.messageTimestamp);
        console.error('❌ [WA-Monitor] שגיאה בשמירת הודעה:', /^[A-Za-z]{1,40}$/.test(err?.name) ? err.name : 'Error');
    }
};

/**
 * Push לכל משתמשי 'wa-viewer' על הודעה חדשה בשיחה שבמעקב (שני הכיוונים).
 * tag קבוע → הודעות רצופות מחליפות זו את זו במגירת ההתראות במקום להציף.
 */
const notifyViewersOfMessage = async (ident, { fromMe, senderName, preview }) => {
    const s = await getMonitorSettings();
    if (!chatMatchesTracked(s.tracked, { jid: ident.chatJid, lid: ident.lid, phone: ident.phone })) return;
    const viewers = await User.find({ role: 'wa-viewer' }).select('_id').lean();
    if (!viewers.length) return;
    const chat = await WhatsAppChat.findOne({ jid: ident.chatJid }).select('contactName name').lean();
    const contact = chat?.contactName || chat?.name || senderName || s.tracked[0]?.name || 'איש הקשר';
    const payload = {
        title: fromMe ? `💬 נשלחה הודעה ל${contact}` : `💬 ${contact}`,
        body: preview || 'הודעה חדשה',
        url: '/wa-view',
        tag: 'wa-view-chat',
    };
    await Promise.all(viewers.map((v) => pushToUser(v._id, payload)));
};

/** שמות אנשי קשר מהטלפון (contacts.upsert / היסטוריה) */
const handleContacts = async (contacts) => {
    for (const c of contacts || []) {
        const name = c?.name || c?.verifiedName;
        if (!name) continue;
        const ids = [c.id, c.lid, c.phoneNumber, c.jid]
            .filter(Boolean)
            .map((j) => jidNormalizedUser(j))
            .filter(Boolean);
        if (!ids.length) continue;
        ids.forEach((id) => contactNames.set(id, name));
        try {
            await WhatsAppChat.updateMany(
                { $or: [{ jid: { $in: ids } }, { lid: { $in: ids } }] },
                { $set: { contactName: name } }
            );
        } catch (_) { /* best-effort */ }
        // אם יש גם LID וגם טלפון — הזדמנות למזג
        const lid = ids.find(isPersonLid);
        const pn = ids.find(isPersonPn);
        if (lid && pn) await mergeLidChat(lid, pn);
    }
};

// ============================================================
// ===  RECONNECT  ===
// ============================================================

const publishStatus = () => emitToAdmins('wa-monitor:status', {
    ...getMonitorStatus(),
    hasQr: Boolean(currentQRDataURL),
});

const cancelReconnect = () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
};

const retireSocket = () => {
    const previous = sock;
    sock = null;
    ++generation;
    try { previous?.end?.(undefined); } catch (_) { /* already closed */ }
};

const markQrRequired = (reason, { retire = true } = {}) => {
    cancelReconnect();
    if (retire) retireSocket();
    else {
        sock = null;
        ++generation;
    }
    reconnectLock = false;
    requiresQr = true;
    pairing = false;
    reconnectAttempts = 0;
    currentQRDataURL = null;
    connectionState = 'requires_qr';
    console.error(`[WA-Monitor] REQUIRES QR (${reason}); automatic reconnect paused. Auth retained.`);
    try {
        fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
        fs.writeFileSync(QR_REQUIRED_FILE, `${reason}\n`, { mode: 0o600 });
    } catch (err) {
        console.error(`[WA-Monitor] Unable to persist QR-required status: ${err.code || 'unknown'}`);
    }
    publishStatus();
};

const scheduleReconnect = (reason, { immediate = false } = {}) => {
    if (reconnectTimer || (requiresQr && !pairing)) return;
    const nominal = BASE_RECONNECT_DELAY * 2 ** Math.min(Math.max(reconnectAttempts - 1, 0), 7);
    const delay = immediate ? 0 : Math.min(MAX_RECONNECT_DELAY, nominal * (1 + Math.random() * 0.5));
    console.log(`[WA-Monitor] reconnect in ${Math.round(delay / 1000)}s (${reason}, failures=${reconnectAttempts})`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connectMonitor();
    }, delay);
    reconnectTimer.unref?.();
};

const startWatchdog = () => {
    if (watchdogTimer) return;
    watchdogTimer = setInterval(() => {
        if (reconnectLock || reconnectTimer || (requiresQr && !pairing)) return;
        if (connectionState === 'connected' && sock?.ws?.isOpen) return;
        if (connectionState === 'connecting' && Date.now() - connectStartedAt < CONNECT_STALE_AFTER) return;
        if (pairing) {
            markQrRequired('pairing_timed_out');
            return;
        }
        console.warn('[WA-Monitor] watchdog detected an inactive socket; reconnecting');
        connectionState = 'disconnected';
        void connectMonitor();
    }, WATCHDOG_INTERVAL);
    watchdogTimer.unref?.();
};

const getVersion = async () => {
    let timeout;
    try {
        const result = await Promise.race([
            fetchLatestBaileysVersion(),
            new Promise((_, reject) => {
                timeout = setTimeout(() => reject(new Error('version lookup timeout')), VERSION_TIMEOUT);
                timeout.unref?.();
            }),
        ]);
        if (!result?.isLatest || !Array.isArray(result.version) || result.version.length !== 3
            || !result.version.every(Number.isSafeInteger)) throw new Error('latest version unavailable');
        lastVersion = result.version;
    } catch (_) {
        console.warn(`[WA-Monitor] version lookup unavailable; using ${lastVersion.join('.')}`);
    } finally {
        clearTimeout(timeout);
    }
    return lastVersion;
};

// ============================================================
// ===  MAIN CONNECTION  ===
// ============================================================

/**
 * @param {object} [opts]
 * @param {boolean} [opts.manual]  לחיצה על "התחבר" בפאנל — מאפס ספירת ניסיונות
 */
export const connectMonitor = async ({ manual = false } = {}) => {
    if (process.env.WA_MONITOR_ENABLED === 'false' && !manual) return;
    startWatchdog();
    if (reconnectLock || (sock && connectionState === 'connecting')) return;
    if (sock && connectionState === 'connected' && sock.ws?.isOpen) return;
    if (!pairing && fs.existsSync(QR_REQUIRED_FILE)) requiresQr = true;
    if (requiresQr && !manual && !pairing) {
        connectionState = 'requires_qr';
        publishStatus();
        return;
    }
    cancelReconnect();
    reconnectLock = true;
    connectionState = 'connecting';
    currentQRDataURL = null;
    connectStartedAt = Date.now();
    if (manual) reconnectAttempts = 0;
    publishStatus();
    retireSocket();
    const myGen = generation;
    const stale = () => myGen !== generation;

    try {
        await credentialWrites;
        if (stale()) return;
        // Only an admin's explicit pairing action replaces the active directory.
        // Keep the old credentials in private storage rather than deleting them.
        if (requiresQr && manual && !pairing) {
            fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
            if (fs.existsSync(AUTH_FOLDER)) fs.renameSync(AUTH_FOLDER, path.join(STATE_DIR, `previous-auth-${randomUUID()}`));
            pairing = true;
        }
        fs.mkdirSync(AUTH_FOLDER, { recursive: true, mode: 0o700 });
        const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
        if (stale()) return;
        const version = await getVersion();
        if (stale()) return;
        console.log(`[WA-Monitor] connecting (protocol v${version.join('.')})`);

        const s = makeWASocket({
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, silentLogger),
            },
            version,
            printQRInTerminal: false,
            logger: waBaileysLogger,
            browser: ['Sterni Monitor', 'Chrome', '1.0.0'],
            defaultQueryTimeoutMs: 60_000,
            keepAliveIntervalMs: 30_000,
            connectTimeoutMs: 60_000,
            // קריטי: רוצים לראות גם את מה שאתה שולח (צד שני של השיחה)
            emitOwnEvents: true,
            // מושכים היסטוריית שיחות קיימת
            syncFullHistory: true,
            markOnlineOnConnect: false,
            getMessage: async () => undefined,
        });
        sock = s;
        if (baileysPackageVersion === '7.0.0-rc.9') installLegacyOfflineCatchup(s, { count: countWa, stale });
        s.ev.on('creds.update', () => {
            if (stale()) return;
            credentialWrites = credentialWrites.then(() => saveCreds()).catch((err) => {
                console.error(`[WA-Monitor] Could not save credentials: ${err.code || 'unknown'}`);
            });
        });

        s.ev.on('connection.update', (update) => {
            if (stale()) return;
            const { connection, lastDisconnect, qr } = update;

            if (connection === 'close') {
                const error = lastDisconnect?.error;
                const statusCode = error?.output?.statusCode ?? error?.statusCode;
                console.log(`[WA-Monitor] disconnected status=${statusCode ?? 'unknown'}`);
                const detail = typeof error?.message === 'string' ? error.message : '';
                const reason = detail === 'Connection Failure' ? 'connectionFailure'
                    : detail === 'Stream Errored (ack)' ? 'streamMissingAck'
                    : detail.startsWith('Stream Errored') ? 'streamError'
                    : detail === 'Connection Closed' ? 'connectionClosed'
                    : detail === 'Connection Lost' ? 'connectionLost' : 'other';
                console.log('[WA-Ingest-Meta]', JSON.stringify({ at: new Date().toISOString(), disconnect: reason, status: Number(statusCode) || null }));
                if (statusCode === DisconnectReason.loggedOut) return markQrRequired('logged_out');
                if (pairing && statusCode !== DisconnectReason.restartRequired) return markQrRequired('pairing_interrupted');
                retireSocket();
                reconnectLock = false;
                currentQRDataURL = null;
                connectionState = 'disconnected';
                const restartRequired = statusCode === DisconnectReason.restartRequired;
                reconnectAttempts = restartRequired ? 0 : reconnectAttempts + 1;
                publishStatus();
                scheduleReconnect(`close_${statusCode ?? 'unknown'}`, { immediate: restartRequired });
                return;
            }

            if (qr) {
                if (!pairing && !manual) return markQrRequired('upstream_requested_qr');
                pairing = true;
                connectStartedAt = Date.now();
                QRCode.toDataURL(qr, { width: 300, margin: 2 }).then((dataURL) => {
                    if (stale() || connectionState !== 'connecting') return;
                    currentQRDataURL = dataURL;
                    publishStatus();
                }).catch(() => {});
            }

            if (connection === 'open') {
                console.log('[WA-Monitor] connected');
                cancelReconnect();
                connectionState = 'connected';
                currentQRDataURL = null;
                reconnectAttempts = 0;
                requiresQr = false;
                pairing = false;
                try { fs.rmSync(QR_REQUIRED_FILE, { force: true }); } catch (err) {
                    console.error(`[WA-Monitor] Unable to clear QR-required status: ${err.code || 'unknown'}`);
                }
                publishStatus();
                primeTrackedLids().catch(() => {});
            }
        });

        // ─── LIVE MESSAGES (שני הכיוונים) ───
        // notify = הודעה חדשה; append = הודעות שנשלחו ממכשיר אחר / הגיעו בזמן ניתוק — גם הן חיות
        s.ws.on('CB:message', (node) => {
            if (!stale()) countWa(node?.attrs?.offline ? 'frameOffline' : 'frameLive', node?.attrs?.t);
        });
        s.ws.on('CB:ib,,offline_preview', (node) => {
            if (stale()) return;
            const attrs = Array.isArray(node?.content) ? node.content.find((child) => child?.tag === 'offline_preview')?.attrs : null;
            const totals = {};
            for (const k of ['count', 'message', 'notification', 'receipt', 'status']) {
                const value = attrs?.[k];
                if (typeof value === 'string' && /^\d{1,8}$/.test(value)) totals[k] = Number(value);
            }
            console.log('[WA-Ingest-Meta]', JSON.stringify({ at: new Date().toISOString(), offlinePreview: totals }));
        });
        s.ev.on('messages.upsert', async ({ messages, type }) => {
            if (stale()) return;
            for (const m of messages) countWa(type === 'notify' ? 'upsertNotify' : 'upsertAppend', m?.messageTimestamp);
            for (const m of messages) {
                await storeMessage(m, { live: true, notify: type === 'notify' });
            }
        });

        // ─── HISTORY SYNC — היסטוריית שיחות קיימת (מדיה לפי דרישה) ───
        s.ev.on('messaging-history.set', async ({ messages, contacts }) => {
            if (stale()) return;
            if (contacts?.length) await handleContacts(contacts);
            if (!messages?.length) return;
            console.log(`📚 [WA-Monitor] סנכרון היסטוריה: ${messages.length} הודעות`);
            for (const m of messages) countWa('history', m?.messageTimestamp);
            for (const m of messages) {
                await storeMessage(m, { live: false });
            }
        });

        // ─── CONTACTS — שמות כפי ששמורים בטלפון ───
        s.ev.on('contacts.upsert', (contacts) => { if (!stale()) handleContacts(contacts); });
        s.ev.on('contacts.update', (contacts) => { if (!stale()) handleContacts(contacts); });

        // ─── LID ↔ טלפון ───
        s.ev.on('lid-mapping.update', (payload) => {
            if (stale()) return;
            for (const p of [].concat(payload || [])) {
                if (p?.lid && p?.pn) mergeLidChat(jidNormalizedUser(p.lid), jidNormalizedUser(p.pn));
            }
        });

        reconnectLock = false;
    } catch (err) {
        if (stale()) return;
        console.error('[WA-Monitor] connection setup failed:', err.message);
        if (requiresQr || pairing) return markQrRequired('pairing_setup_failed');
        connectionState = 'disconnected';
        reconnectLock = false;
        reconnectAttempts++;
        publishStatus();
        scheduleReconnect('connection_error');
    }
};

/** Explicit upstream unlink; preserve local auth until an admin starts pairing again. */
export const logoutMonitor = async () => {
    const previous = sock;
    markQrRequired('manual_logout', { retire: false });
    reconnectLock = true;
    try { await previous?.logout(); } catch (_) { /* connection already gone */ }
    finally {
        try { previous?.end?.(undefined); } catch (_) { /* already closed */ }
        reconnectLock = false;
    }
    return { ok: true };
};

/** נתיב מוחלט לקובץ מדיה (לשימוש route ההגשה) — null אם לא קיים */
export const resolveMediaPath = (mediaPath) => {
    if (!mediaPath) return null;
    // מניעת path traversal — רק שם קובץ בתוך MEDIA_DIR
    const safe = path.basename(mediaPath);
    const full = path.join(MEDIA_DIR, safe);
    return fs.existsSync(full) ? full : null;
};

// חשיפה לבדיקות יחידה בלבד (לא בשימוש בקוד האפליקציה)
export const _internals = { parseContent, previewOf, resolveChat, normalizeMessageContent };
