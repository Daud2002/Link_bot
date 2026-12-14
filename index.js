import 'dotenv/config';
import pg from 'pg';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
    DisconnectReason,
    getContentType,
    isJidGroup,
    isLidUser,
    isPnUser,
    jidDecode,
    jidNormalizedUser,
    makeCacheableSignalKeyStore,
    normalizeMessageContent,
} from 'baileys';
import { usePostgresAuthState } from './pg-auth-state.js';

const WARN_THRESHOLD = parseInt(process.env.WARN_THRESHOLD || '3', 10);
const WARN_TEMPLATE = process.env.WARN_TEMPLATE || '⚠️ {name}, Links & Voice messages are not allowed.';
const ENFORCE_GROUP_IDS = (process.env.ENFORCE_GROUP_IDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
// Name of the saved WhatsApp login in Postgres. Use a different value when
// running a second copy (e.g. locally) against the same database.
const WA_SESSION = process.env.WA_SESSION || 'link-bot';

// Very permissive link detection: urls, domains, www, etc.
const LINK_REGEX = /\b((https?:\/\/|www\.)[^\s]+|[a-z0-9.-]+\.(com|net|org|info|io|co|us|uk|pk|in|gov|edu|de|me|ly)(\/[^\s]*)?)\b/i;

const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'error' });

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });

// ---------------------------------------------------------------------------
// Warning storage (same table as the whatsapp-web.js version).
// ---------------------------------------------------------------------------
async function ensureTables() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS warnings (
            key TEXT PRIMARY KEY,
            group_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            count INTEGER NOT NULL DEFAULT 0,
            name TEXT,
            first_at BIGINT
        )
    `);
}

const warnKey = (groupId, userId) => `warn:${groupId}:${userId}`;

async function incrementWarning(groupId, userId, name) {
    const res = await pool.query(`
        INSERT INTO warnings(key, group_id, user_id, count, name, first_at)
        VALUES($1, $2, $3, 1, $4, $5)
        ON CONFLICT (key) DO UPDATE SET
            count = warnings.count + 1,
            name = $4
        RETURNING count
    `, [warnKey(groupId, userId), groupId, userId, name, Date.now()]);
    return res.rows[0]?.count || 1;
}

async function resetWarnings(groupId, userId) {
    await pool.query('DELETE FROM warnings WHERE key = $1', [warnKey(groupId, userId)]);
}

function format(tpl, ctx) {
    return tpl
        .replace('{name}', ctx.name)
        .replace('{count}', String(ctx.count))
        .replace('{limit}', String(ctx.limit));
}

// ---------------------------------------------------------------------------
// Group metadata cache. Saves a WhatsApp query per message, and Baileys reads
// it (cachedGroupMetadata) when sending to a group. Entries are dropped when
// WhatsApp reports a change to the group.
// ---------------------------------------------------------------------------
const GROUP_TTL_MS = 5 * 60 * 1000;
const groupCache = new Map(); // jid -> { meta, at }

function cachedGroup(jid) {
    const hit = groupCache.get(jid);
    return hit && Date.now() - hit.at < GROUP_TTL_MS ? hit.meta : undefined;
}

async function getGroupMeta(jid, { fresh = false } = {}) {
    const hit = !fresh && cachedGroup(jid);
    if (hit) return hit;
    const meta = await sock.groupMetadata(jid);
    groupCache.set(jid, { meta, at: Date.now() });
    return meta;
}

// ---------------------------------------------------------------------------
// Identity matching. WhatsApp identifies a member either by phone number
// ("123@s.whatsapp.net") or by a privacy id ("456@lid") with no digits in
// common, and a message author may arrive in one form while the group's
// participant list holds the other. So every check compares sets of ids.
// ---------------------------------------------------------------------------
const norm = (jid) => jidNormalizedUser(jid);

function findParticipant(meta, ids) {
    return meta?.participants?.find(p =>
        [p.id, p.lid, p.phoneNumber].some(j => j && ids.has(norm(j)))
    );
}

const isAdminParticipant = (p) =>
    Boolean(p && (p.admin === 'admin' || p.admin === 'superadmin' || p.isAdmin || p.isSuperAdmin));

function myIds() {
    return new Set([sock.user?.id, sock.user?.lid].filter(Boolean).map(norm));
}

// Add the other form (phone <-> lid) of each id, from Baileys' LID store.
async function addMappedIds(ids) {
    const store = sock.signalRepository?.lidMapping;
    if (!store) return false;
    let added = false;
    for (const id of [...ids]) {
        try {
            const other = isLidUser(id) ? await store.getPNForLID(id) : await store.getLIDForPN(id);
            if (other && !ids.has(norm(other))) {
                ids.add(norm(other));
                added = true;
            }
        } catch (e) {
            logger.warn({ err: e, id }, 'LID mapping lookup failed');
        }
    }
    return added;
}

async function locateAuthor(groupJid, ids) {
    let meta = await getGroupMeta(groupJid);
    let participant = findParticipant(meta, ids);
    if (!participant && await addMappedIds(ids)) {
        participant = findParticipant(meta, ids);
    }
    if (!participant) {
        // Cached list may predate the author joining.
        meta = await getGroupMeta(groupJid, { fresh: true });
        participant = findParticipant(meta, ids);
    }
    return { meta, participant };
}

// ---------------------------------------------------------------------------
// Message inspection.
// ---------------------------------------------------------------------------
function inspect(msg) {
    // Unwraps disappearing / view-once / captioned-document wrappers.
    const content = normalizeMessageContent(msg.message);
    const type = getContentType(content);
    if (!type) return null;
    const text = content.conversation
        || content.extendedTextMessage?.text
        || content.imageMessage?.caption
        || content.videoMessage?.caption
        || content.documentMessage?.caption
        || '';
    const inner = content[type];
    const contextInfo = inner && typeof inner === 'object' ? inner.contextInfo : undefined;
    return {
        text,
        hasLink: LINK_REGEX.test(text),
        isVoice: Boolean(content.audioMessage),
        isChannelForward: Boolean(contextInfo?.forwardedNewsletterMessageInfo),
    };
}

const send = (jid, content) => sock.sendMessage(jid, content);

async function handleMessage(msg) {
    const groupJid = msg.key.remoteJid;
    if (!groupJid || !isJidGroup(groupJid) || msg.key.fromMe) return;
    if (ENFORCE_GROUP_IDS.length && !ENFORCE_GROUP_IDS.includes(groupJid)) return;

    const info = inspect(msg);
    if (!info) return;
    const isCommand = /^!linkguard\b/i.test(info.text);
    const offending = info.hasLink || info.isVoice || info.isChannelForward;
    // Most messages stop here, before any WhatsApp or database call.
    if (!isCommand && !offending) return;

    const authorJid = msg.key.participant;
    if (!authorJid) return;
    const ids = new Set([authorJid, msg.key.participantAlt].filter(Boolean).map(norm));

    const { meta, participant } = await locateAuthor(groupJid, ids);
    const isAdmin = isAdminParticipant(participant);
    const botIsAdmin = isAdminParticipant(findParticipant(meta, myIds()));

    if (participant) {
        console.log(`[ADMIN] "${meta.subject}": author ${[...ids].join(' / ')} matched ${participant.id} admin=${isAdmin}`);
    } else {
        const adminIds = meta.participants.filter(isAdminParticipant).map(p => p.id);
        console.warn(`[ADMIN] "${meta.subject}": author ${[...ids].join(' / ')} not in participant list, treating as NON-admin. Admins: ${JSON.stringify(adminIds)}`);
    }

    if (isCommand) {
        if (!isAdmin && !botIsAdmin) return;
        if (/^!linkguard\s+status/i.test(info.text)) {
            await send(groupJid, { text: `LinkGuard active. Threshold: ${WARN_THRESHOLD}. Group: ${meta.subject}` });
            return;
        }
    }

    // Admins are exempt from enforcement.
    if (isAdmin || !offending) return;

    // Count warnings against the phone-number id when known, so a member's
    // count doesn't split between their phone and lid forms.
    const pnId = [...ids].find(isPnUser)
        || (participant?.phoneNumber && norm(participant.phoneNumber));
    const warnUserId = pnId || norm(authorJid);
    const name = msg.pushName || jidDecode(authorJid)?.user || 'member';

    // A mention renders only when the text has "@<user>" and the same id is in
    // `mentions`. Use the id exactly as delivered in this group.
    const mentionJid = norm(authorJid);
    const mentionTag = `@${jidDecode(mentionJid)?.user}`;

    if (info.hasLink) console.log(`[DEBUG] Link in "${meta.subject}" from ${name}: ${info.text}`);

    const count = await incrementWarning(groupJid, warnUserId, name);

    try {
        await send(groupJid, { delete: msg.key });
    } catch (e) {
        console.warn(`Could not delete message in "${meta.subject}" (is the bot an admin?):`, e?.message || e);
    }

    if (count >= WARN_THRESHOLD) {
        if (!botIsAdmin) {
            await send(groupJid, { text: 'ℹ️ I can’t remove members because I’m not a group admin.' });
            return;
        }
        try {
            const [result] = await sock.groupParticipantsUpdate(groupJid, [participant?.id || authorJid], 'remove');
            if (result && result.status !== '200') throw new Error(`WhatsApp returned status ${result.status}`);
            groupCache.delete(groupJid);
            await send(groupJid, { text: `🔴 Removed ${mentionTag} 🔴`, mentions: [mentionJid] });
            await resetWarnings(groupJid, warnUserId);
        } catch (e) {
            await send(groupJid, { text: `❌ Tried to remove ${name} but failed: ${e?.message || e}` });
        }
    } else {
        await send(groupJid, {
            text: format(WARN_TEMPLATE, { name: mentionTag, count, limit: WARN_THRESHOLD }),
            mentions: [mentionJid],
        });
    }
}

// ---------------------------------------------------------------------------
// Connection.
// ---------------------------------------------------------------------------
let sock;
let auth;
let keyStore;
let reconnectAttempt = 0;

async function onConnectionUpdate({ connection, lastDisconnect, qr }) {
    if (qr) {
        const qrImageUrl = await QRCode.toDataURL(qr);
        console.log('\n✅ Open this URL in a browser to scan the QR:\n');
        console.log(qrImageUrl);
        console.log('\n👇 Copy the above URL and open in your browser to see the QR image\n');
    }

    if (connection === 'open') {
        reconnectAttempt = 0;
        console.log('✅ Bot is ready!');
        try {
            const groups = await sock.groupFetchAllParticipating();
            console.log('📋 Groups you are in:');
            for (const g of Object.values(groups)) {
                groupCache.set(g.id, { meta: g, at: Date.now() });
                console.log(`${g.subject} => ${g.id}`);
            }
        } catch (e) {
            console.warn('Could not list groups (non-fatal):', e?.message || e);
        }
    }

    if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        console.log(`Disconnected (code ${code}):`, lastDisconnect?.error?.message || '');

        if (code === DisconnectReason.loggedOut) {
            console.error('WhatsApp logged this device out. Clearing the saved login; scan the new QR after the restart.');
            await auth.removeSession();
            process.exit(1);
            return;
        }
        if (code === DisconnectReason.connectionReplaced) {
            // Another copy of the bot took over this login, usually the new
            // deployment during a redeploy. Give Railway time to stop this one;
            // if it's still running after that, restart and take it back.
            console.error('Another instance connected with this WhatsApp login. Exiting in 30s.');
            setTimeout(() => process.exit(1), 30_000);
            return;
        }
        const delay = code === DisconnectReason.restartRequired
            ? 0
            : Math.min(60_000, 2_000 * 2 ** reconnectAttempt++);
        console.log(`Reconnecting in ${delay / 1000}s…`);
        setTimeout(() => connect().catch(fatal), delay);
    }
}

async function connect() {
    sock = makeWASocket({
        auth: { creds: auth.state.creds, keys: keyStore },
        logger,
        // Keep the phone getting notifications, and skip downloading chat
        // history: the bot only reacts to new messages.
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        cachedGroupMetadata: async (jid) => cachedGroup(jid),
    });

    sock.ev.on('creds.update', auth.saveCreds);
    sock.ev.on('connection.update', (u) => onConnectionUpdate(u).catch(fatal));
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const msg of messages) {
            try {
                await handleMessage(msg);
            } catch (err) {
                console.error('Handler error:', err);
            }
        }
    });
    sock.ev.on('groups.update', (updates) => updates.forEach(u => u.id && groupCache.delete(u.id)));
    sock.ev.on('group-participants.update', ({ id }) => groupCache.delete(id));
}

function fatal(err) {
    console.error('Fatal error, exiting so Railway restarts:', err);
    process.exit(1);
}

// Light memory log, to compare against the old Chromium build in Railway logs.
setInterval(() => {
    const { rss, heapUsed } = process.memoryUsage();
    console.log(`[MEM] rss=${(rss / 1048576).toFixed(1)}MB heap=${(heapUsed / 1048576).toFixed(1)}MB`);
}, 10 * 60 * 1000).unref();

process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason);
});
process.on('uncaughtException', fatal);
// Railway sends SIGTERM when stopping a deployment: close the socket without
// logging out, so the next deployment reuses the login.
process.on('SIGTERM', () => {
    console.log('SIGTERM received, closing.');
    try { sock?.end(undefined); } catch {}
    process.exit(0);
});
// The WebSocket and the reconnect timer keep Node alive. If both are gone,
// something went wrong: exit non-zero so Railway restarts instead of
// marking the deployment "Completed".
process.on('beforeExit', () => {
    console.error('Event loop emptied (WhatsApp connection gone), exiting so Railway restarts.');
    process.exit(1);
});

try {
    await ensureTables();
    auth = await usePostgresAuthState(pool, WA_SESSION);
    keyStore = makeCacheableSignalKeyStore(auth.state.keys, logger);
    console.log('✅ Postgres storage ready');
    await connect();
} catch (e) {
    fatal(e);
}
