require('dotenv').config();

const fs = require('fs');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { Pool } = require('pg');
const QRCode = require('qrcode');

const WARN_THRESHOLD = parseInt(process.env.WARN_THRESHOLD || '3', 10);
const WARN_TEMPLATE = process.env.WARN_TEMPLATE || '⚠️ {name}, Links & Voice messages are not allowed.';
const ENFORCE_GROUP_IDS = (process.env.ENFORCE_GROUP_IDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

// Facebook Page -> WhatsApp groups broadcast. Disabled unless both are set.
const FB_PAGE_ID = process.env.FB_PAGE_ID || '';
const FB_PAGE_TOKEN = process.env.FB_PAGE_TOKEN || '';
const FB_GRAPH_VERSION = process.env.FB_GRAPH_VERSION || 'v23.0';
const FB_POLL_MINUTES = parseFloat(process.env.FB_POLL_MINUTES || '5');
// Empty = every group the bot is in; otherwise only these group ids.
const BROADCAST_GROUP_IDS = (process.env.BROADCAST_GROUP_IDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
const BROADCAST_TEMPLATE = (process.env.BROADCAST_TEMPLATE || '📢 New post on our page:\n{link}')
    .replace(/\\n/g, '\n');
const BROADCAST_MIN_DELAY_S = parseFloat(process.env.BROADCAST_MIN_DELAY_S || '5');
const BROADCAST_MAX_DELAY_S = parseFloat(process.env.BROADCAST_MAX_DELAY_S || '20');

// Very permissive link detection: urls, domains, www, etc.
const LINK_REGEX = /\b((https?:\/\/|www\.)[^\s]+|[a-z0-9.-]+\.(com|net|org|info|io|co|us|uk|pk|in|gov|edu|de|me|ly)(\/[^\s]*)?)\b/i;

// Renderer (Chromium) V8 heap cap, MB. Separate from Node's own heap.
const RENDERER_HEAP_MB = parseInt(process.env.RENDERER_HEAP_MB || '256', 10);

// Low-RAM Chromium launch flags. Tuned for a single, long-lived headless tab
// running the WhatsApp Web SPA on a 1GB container.
const PUPPETEER_ARGS = [
    // sandbox (required in Railway containers)
    "--no-sandbox",
    "--disable-setuid-sandbox",
    // use /tmp instead of the tiny /dev/shm so Chromium doesn't crash under pressure
    "--disable-dev-shm-usage",
    // single process + no zygote: biggest RAM saver for one persistent tab
    "--single-process",
    "--no-zygote",
    "--no-first-run",
    "--disable-gpu",
    "--disable-accelerated-2d-canvas",
    // kill background services / threads we never use
    "--disable-extensions",
    "--disable-default-apps",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--disable-breakpad",
    "--metrics-recording-only",
    "--mute-audio",
    "--no-default-browser-check",
    "--disable-hang-monitor",
    "--disable-prompt-on-repost",
    // keep the headless/backgrounded tab responsive so messages aren't missed
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    // drop the back/forward cache and other memory-holding features
    "--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints",
    // cap the renderer's V8 heap (the JS heap that actually grows over time)
    `--js-flags=--max-old-space-size=${RENDERER_HEAP_MB}`,
];

function buildClient() {
    return new Client({
        authStrategy: new LocalAuth({
            clientId: 'link-bot-session'
        }),
        puppeteer: {
            headless: true,
            // On Railway, point at the system chromium from nixpkgs (lighter than
            // the bundled full Chrome). Locally this is unset -> bundled Chrome.
            executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
            args: PUPPETEER_ARGS,
        },
    });
}

let client = buildClient();

function keyFor(groupId, userId) {
    return `warn:${groupId}:${userId}`;
}

function format(tpl, ctx) {
    return tpl
        .replace('{name}', ctx.name)
        .replace('{count}', String(ctx.count))
        .replace('{limit}', String(ctx.limit));
}

// Find a participant by id, tolerant of WhatsApp ID-format differences.
// WhatsApp may deliver an author as "12345@c.us" while group metadata stores
// the same person as a "@lid" id (or vice-versa). A strict _serialized ===
// comparison then misses, and an admin looks like a non-admin. So we also
// compare the numeric/user portion before the "@".
function userPart(id) {
    if (!id) return '';
    // id can be a serialized string ("123@c.us") or an object with .user/._serialized
    if (typeof id === 'object') {
        return id.user || (id._serialized ? String(id._serialized).split('@')[0] : '');
    }
    return String(id).split('@')[0];
}

// Match a participant against any of the candidate ids we know for the author.
// `extraIds` lets callers pass alternate serialized ids (e.g. the phone-number
// "@c.us" id resolved from an "@lid" author) since WhatsApp's LID system means
// the "@lid" id and the phone id share NO common number — user-part matching
// alone can't bridge them.
function findParticipant(participants, authorId, authorUser, extraIds = []) {
    if (!participants) return undefined;
    const wantSerials = new Set([authorId, ...extraIds].filter(Boolean));
    const wantUsers = new Set(
        [authorUser || userPart(authorId), ...extraIds.map(userPart)].filter(Boolean)
    );
    return participants.find(p => {
        const ps = p.id?._serialized;
        if (ps && wantSerials.has(ps)) return true;
        if (wantUsers.has(userPart(p.id))) return true;
        return false;
    });
}

// Resolve the author's alternate serialized ids (both "@lid" and "@c.us" phone
// forms) using whatsapp-web.js's LID/phone bridge. Returns [] on any failure so
// admin detection degrades gracefully instead of throwing.
async function resolveAlternateIds(authorId) {
    if (!authorId) return [];
    try {
        const mapped = await client.getContactLidAndPhone([authorId]);
        const { lid, pn } = mapped?.[0] || {};
        return [lid, pn].filter(Boolean).filter(id => id !== authorId);
    } catch (e) {
        console.warn(`[ADMIN] getContactLidAndPhone failed for ${authorId}:`, e?.message || e);
        return [];
    }
}

async function isClientAdmin(groupChat) {
    // groupChat.participants is only on GroupChat
    const me = client.info?.wid?._serialized;
    if (!me || !groupChat.participants) return false;
    const mine = groupChat.participants.find(p => p.id?._serialized === me);
    return Boolean(mine?.isAdmin || mine?.isSuperAdmin);
}

// PostgreSQL storage setup
// Use DATABASE_URL or PG connection env vars
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
});

// Ensure warnings table exists
async function ensureTable() {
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
    await pool.query(`
        CREATE TABLE IF NOT EXISTS shared_fb_posts (
            post_id TEXT PRIMARY KEY,
            shared_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
    `);
}

function storageKey(groupId, userId) {
    return keyFor(groupId, userId);
}

// Increment warning and return new count
async function incrementWarning(groupId, userId, name) {
    const k = storageKey(groupId, userId);
    const now = Date.now();

    // Try to upsert: if exists increment, else insert with count=1
    const res = await pool.query(`
        INSERT INTO warnings(key, group_id, user_id, count, name, first_at)
        VALUES($1, $2, $3, 1, $4, $5)
        ON CONFLICT (key) DO UPDATE SET
            count = warnings.count + 1,
            name = $4
        RETURNING count
    `, [k, groupId, userId, name, now]);

    return res.rows[0]?.count || 1;
}

async function getWarnings(groupId, userId) {
    const k = storageKey(groupId, userId);
    const res = await pool.query('SELECT count, name, first_at FROM warnings WHERE key = $1', [k]);
    if (!res.rows.length) return { count: 0, name: '' };
    const r = res.rows[0];
    return { count: r.count || 0, name: r.name || '', firstAt: r.first_at };
}

async function resetWarnings(groupId, userId) {
    const k = storageKey(groupId, userId);
    await pool.query('DELETE FROM warnings WHERE key = $1', [k]);
}


// Number of messages currently being processed. The periodic recycle waits for
// this to reach 0 so it never tears down the browser mid-deletion.
let inFlight = 0;

// True between 'ready' and a disconnect/recycle, so the Facebook poller only
// sends while the WhatsApp session is actually usable.
let waReady = false;

// List groups straight from WhatsApp's in-memory chat store. getChats()
// builds a full model per chat (group metadata refresh + last-message DB
// read), which spiked Chromium's memory on the 1GB Railway box and
// crashed the browser ("Target closed") right after startup.
async function listGroups(c) {
    return c.pupPage.evaluate(() =>
        window.require('WAWebCollections').Chat.getModelsArray()
            .filter(ch => ch.groupMetadata)
            .map(ch => ({
                name: ch.formattedTitle || ch.name,
                id: ch.id._serialized,
                // Left groups / admin-only groups we can't post in.
                isReadOnly: Boolean(ch.isReadOnly),
            }))
    );
}

function registerHandlers(c) {
    c.on('qr', async (qr) => {
        // Convert the QR to a Data URL (image)
        const qrImageUrl = await QRCode.toDataURL(qr);

        console.log('\n✅ Open this URL in a browser to scan the QR:\n');
        console.log(qrImageUrl);

        // Optional — pretty message in logs
        console.log('\n👇 Copy the above URL and open in your browser to see the QR image\n');
    });


    c.on('ready', async () => {
        console.log('✅ Bot is ready!');
        try {
            await ensureTable();
            console.log('✅ Postgres storage ready');
        } catch (e) {
            console.error('❌ Failed to prepare Postgres storage:', e);
            process.exit(1);
        }
        try {
            const groups = await listGroups(c);
            console.log('📋 Groups you are in:');
            groups.forEach(g => console.log(`${g.name} => ${g.id}${g.isReadOnly ? ' (read-only)' : ''}`));
        } catch (e) {
            console.warn('Could not list groups (non-fatal):', e?.message || e);
        }
        waReady = true;
        startFacebookPoller();
    });

    c.on('message', async (msg) => {
      inFlight++;
      try {
        const chat = await msg.getChat();

        if (!chat.isGroup) return;

        if (ENFORCE_GROUP_IDS.length && !ENFORCE_GROUP_IDS.includes(chat.id._serialized)) {
            return;
        }

        // The author's serialized id (works without resolving a full contact).
        const authorId = msg.author || msg.from;
        const authorUser = userPart(authorId);

        // --- Admin-detection diagnostics -----------------------------------
        // Log everything the admin decision depends on so we can see WHY an
        // admin is (or isn't) being recognized in the Railway logs.
        const metaParticipants = chat.groupMetadata?.participants;
        const liveParticipants = chat.participants;
        console.log(`[ADMIN] --- message in "${chat.name}" (${chat.id._serialized}) ---`);
        console.log(`[ADMIN] raw author=${JSON.stringify(msg.author)} from=${JSON.stringify(msg.from)} -> authorId=${authorId} authorUser=${authorUser}`);
        console.log(`[ADMIN] groupMetadata.participants: ${metaParticipants ? metaParticipants.length + ' entries' : 'MISSING'}; chat.participants: ${liveParticipants ? liveParticipants.length + ' entries' : 'MISSING'}`);

        // WhatsApp may deliver the author as an "@lid" id whose number is
        // unrelated to the phone-number ("@c.us") id stored in the participant
        // list. Resolve BOTH forms up front so the lookup can match either one.
        const altIds = await resolveAlternateIds(authorId);
        console.log(`[ADMIN] resolved alternate ids for author: ${JSON.stringify(altIds)}`);

        // Admin check from group metadata — does NOT depend on getContact().
        // Uses a format-tolerant lookup (incl. the LID<->phone alternates above)
        // so @lid vs @c.us id differences don't make a real admin look like a
        // normal member (which caused admin messages to be deleted).
        let authorParticipant = findParticipant(
            metaParticipants, authorId, authorUser, altIds
        );
        let matchedFrom = authorParticipant ? 'groupMetadata' : null;
        // If metadata didn't contain the author (stale/empty), fall back to the
        // live GroupChat participant list before deciding admin status. Missing
        // the author here would wrongly enforce against a real admin.
        if (!authorParticipant && liveParticipants) {
            authorParticipant = findParticipant(liveParticipants, authorId, authorUser, altIds);
            if (authorParticipant) matchedFrom = 'chat.participants';
        }
        const isAdmin = Boolean(authorParticipant?.isAdmin || authorParticipant?.isSuperAdmin);

        if (authorParticipant) {
            console.log(`[ADMIN] matched participant via ${matchedFrom}: id=${JSON.stringify(authorParticipant.id?._serialized)} isAdmin=${authorParticipant.isAdmin} isSuperAdmin=${authorParticipant.isSuperAdmin} -> isAdmin=${isAdmin}`);
        } else {
            // Dump the known admin ids so we can compare formats against authorId.
            const source = metaParticipants || liveParticipants || [];
            const adminIds = source
                .filter(p => p.isAdmin || p.isSuperAdmin)
                .map(p => p.id?._serialized);
            console.warn(`[ADMIN] Could not locate author ${authorId} (user=${authorUser}) in "${chat.name}"'s participant list — treating as NON-admin.`);
            console.warn(`[ADMIN] known admin ids in group: ${JSON.stringify(adminIds)}`);
        }

        if (msg.body?.startsWith('!linkguard')) {
            const groupChat = chat; // GroupChat
            const adminsOnly = await isClientAdmin(groupChat) ||
                Boolean(findParticipant(groupChat.participants, authorId, authorUser, altIds)?.isAdmin
                    || findParticipant(groupChat.participants, authorId, authorUser, altIds)?.isSuperAdmin);
            if (!adminsOnly) return;
            if (/^!linkguard\s+status/i.test(msg.body)) {
                await chat.sendMessage(`LinkGuard active. Threshold: ${WARN_THRESHOLD}. Group: ${chat.name}`, {sendSeen: false});
                return;
            }
        }

        // Admins are exempt from enforcement (but still allowed to run commands above).
        if (isAdmin) {
            console.log(`[ADMIN] author is admin — exempt from enforcement, message left in place.`);
            return;
        }
        console.log(`[ADMIN] author is NOT admin — subject to link/voice enforcement.`);

        // --- Relevance detection: only needs `msg`, never the contact. ---
        const isVoiceMessage = msg.hasMedia && (msg.type === 'ptt' || msg.type === 'audio');
        const hasLink = LINK_REGEX.test(msg.body || '') ||
            (msg.caption && LINK_REGEX.test(msg.caption));
        const isChannelForwarded = !!msg._data?.forwardedNewsletterMessageInfo;

        if (!hasLink && !isVoiceMessage && !isChannelForwarded) {
            return;
        }

        // Resolve the contact ONLY now that the message is actionable, and treat
        // failure as non-fatal — some messages (channels/newsletters/system) have
        // no resolvable contact and getContact() throws. Fall back to the author id.
        let sender = null;
        try {
            sender = await msg.getContact();
        } catch (e) {
            console.warn('getContact() failed, falling back to author id:', e?.message || e);
        }

        const senderId = sender?.id?._serialized || authorId;
        if (!senderId) {
            console.warn('No resolvable sender id; skipping enforcement for this message.');
            return;
        }
        const senderName = sender?.pushname || sender?.verifiedName || sender?.number
            || (authorId ? authorId.split('@')[0] : 'member');

        // Tag the sender in our replies. WhatsApp only renders a mention when the
        // text contains "@<user>" AND the id is passed in `mentions`. Use the id
        // exactly as delivered in this group (often an "@lid" id) so it resolves.
        const mentionId = authorId || senderId;
        const mentionTag = `@${userPart(mentionId)}`;
        const mentionOpts = { sendSeen: false, mentions: [mentionId] };

        if (hasLink) {
            console.log(`[DEBUG] Detected link in ${chat.name} from ${senderName}: ${msg.body}`);
        }


        // Increment warnings (per-group, per-user)
        const count = await incrementWarning(chat.id._serialized, senderId, senderName);

        // Reply warning to the offending message
        await msg.delete(true);

        // If exceeded threshold, try to remove
        if (count >= WARN_THRESHOLD) {
            const groupChat = chat; // GroupChat

            if (await isClientAdmin(groupChat)) {
                try {
                    await groupChat.removeParticipants([senderId]);
                    await groupChat.sendMessage(`🔴 Removed ${mentionTag} 🔴`, mentionOpts);
                    // Optionally reset their counter
                    await resetWarnings(chat.id._serialized, senderId);
                } catch (e) {
                    await groupChat.sendMessage(`❌ Tried to remove ${senderName} but failed: ${e?.message || e}`, {sendSeen: false});
                }
            } else {
                await groupChat.sendMessage(`ℹ️ I can’t remove members because I’m not a group admin.`, {sendSeen: false});
            }
        }
        else {
            await chat.sendMessage(format(WARN_TEMPLATE, { name: mentionTag, count, limit: WARN_THRESHOLD }), mentionOpts);
        }
      } catch (err) {
        console.error('Handler error:', err);
      } finally {
        inFlight--;
      }
    });

    c.on('disconnected', async (reason) => {
        console.log('Disconnected:', reason);
        waReady = false;
        // Don't leave the bot dead on an unexpected disconnect — re-initialize.
        // LocalAuth means this reconnects without a new QR scan.
        if (recycling) return; // an intentional recycle handles its own re-init
        try {
            await client.initialize();
        } catch (e) {
            console.error('Re-initialize after disconnect failed, exiting so Railway restarts:', e);
            process.exit(1);
        }
    });
}

// ---------------------------------------------------------------------------
// Memory measurement harness (pure Node, no deps). Logs Node RSS plus the
// Chromium browser process tree RSS every 30s, tagged by MEM_TAG so the
// before/after numbers are greppable in Railway logs.
// ---------------------------------------------------------------------------
function rssOfPid(pid) {
    // Linux: /proc/<pid>/statm field 2 (resident pages) * 4KB page size
    try {
        const statm = fs.readFileSync(`/proc/${pid}/statm`, 'utf8');
        const residentPages = parseInt(statm.split(' ')[1], 10);
        return residentPages * 4096;
    } catch {
        return 0;
    }
}

function childPidsLinux(pid) {
    try {
        const kids = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8')
            .trim().split(/\s+/).filter(Boolean).map(Number);
        return kids.flatMap(k => [k, ...childPidsLinux(k)]);
    } catch {
        return [];
    }
}

function mb(bytes) { return (bytes / 1024 / 1024).toFixed(1); }

function startMemoryHarness() {
    const tag = process.env.MEM_TAG || 'baseline';
    setInterval(() => {
        const nodeRss = process.memoryUsage().rss;
        let browserRss = 0, pids = [];
        const browser = client.pupBrowser || client.pptr; // fork-dependent handle
        const bpid = browser?.process?.()?.pid;
        if (bpid) {
            pids = [bpid, ...childPidsLinux(bpid)];
            browserRss = pids.reduce((s, p) => s + rssOfPid(p), 0);
        }
        const total = nodeRss + browserRss;
        console.log(
            `[MEM:${tag}] node=${mb(nodeRss)}MB chromium=${mb(browserRss)}MB ` +
            `(pids:${pids.length}) total=${mb(total)}MB`
        );
    }, 30000).unref();
}

// ---------------------------------------------------------------------------
// Periodic browser recycle. Chromium RSS creeps up over hours; tearing the
// browser down and bringing it back flushes that creep and keeps RSS flat.
// LocalAuth preserves the session, so there's no QR re-scan.
// ---------------------------------------------------------------------------
const RECYCLE_HOURS = parseFloat(process.env.RECYCLE_HOURS || '5');
let recycling = false;

async function recycleBrowser() {
    if (recycling) return;
    recycling = true;
    try {
        // Wait (up to ~30s) for any in-flight message handling to finish.
        for (let i = 0; inFlight > 0 && i < 60; i++) {
            await new Promise(r => setTimeout(r, 500));
        }
        // A Facebook broadcast paces its sends over minutes; let it finish
        // (up to ~15 min) so the browser isn't torn down mid-broadcast.
        for (let i = 0; fbBusy && i < 900; i++) {
            await new Promise(r => setTimeout(r, 1000));
        }
        waReady = false;
        console.log(`♻️  Recycling browser to release memory (every ${RECYCLE_HOURS}h)…`);
        try {
            await client.destroy();
        } catch (e) {
            console.error('destroy() during recycle failed (continuing):', e?.message || e);
        }
        // Rebuild a fresh client and re-attach handlers, then bring it back up.
        client = buildClient();
        registerHandlers(client);
        await client.initialize();
        console.log('♻️  Recycle complete.');
    } catch (e) {
        console.error('Recycle failed, attempting clean re-init:', e);
        try {
            client = buildClient();
            registerHandlers(client);
            await client.initialize();
        } catch (e2) {
            console.error('Re-init after failed recycle also failed, exiting so Railway restarts:', e2);
            process.exit(1);
        }
    } finally {
        recycling = false;
    }
}

if (RECYCLE_HOURS > 0) {
    setInterval(recycleBrowser, RECYCLE_HOURS * 60 * 60 * 1000).unref();
}

// ---------------------------------------------------------------------------
// Facebook Page -> WhatsApp groups. Polls the Page's latest posts via the
// Graph API and sends each new post's link to the groups, once.
// ---------------------------------------------------------------------------
// Sentinel row marking that existing posts were recorded on first run, so an
// empty table (or a Page with no posts yet) never triggers a backlog blast.
const FB_SEED_MARKER = '__seeded__';
let fbPollerStarted = false;
let fbBusy = false;

async function fetchLatestPosts() {
    const url = `https://graph.facebook.com/${FB_GRAPH_VERSION}/${encodeURIComponent(FB_PAGE_ID)}/posts` +
        `?fields=id,permalink_url,created_time,message,is_published&limit=5` +
        `&access_token=${encodeURIComponent(FB_PAGE_TOKEN)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) {
        throw new Error(`Graph API ${res.status}: ${body.error?.message || res.statusText}`);
    }
    return (body.data || [])
        .filter(p => p.is_published !== false && p.permalink_url)
        // Oldest first, so several new posts go out in the order they were made.
        .sort((a, b) => new Date(a.created_time) - new Date(b.created_time));
}

function formatBroadcast(post) {
    const firstLine = (post.message || '').split('\n')[0].trim();
    return BROADCAST_TEMPLATE
        .split('{link}').join(post.permalink_url)
        .split('{message}').join(firstLine);
}

async function broadcastToGroups(text) {
    let groups = await listGroups(client);
    if (BROADCAST_GROUP_IDS.length) {
        groups = groups.filter(g => BROADCAST_GROUP_IDS.includes(g.id));
    }
    groups = groups.filter(g => !g.isReadOnly);

    let sent = 0, failed = 0;
    for (let i = 0; i < groups.length; i++) {
        const g = groups[i];
        if (!waReady) {
            console.warn(`[FB] WhatsApp went offline mid-broadcast; stopped after ${sent} group(s).`);
            break;
        }
        try {
            await client.sendMessage(g.id, text, { sendSeen: false });
            sent++;
            console.log(`[FB] Sent to "${g.name}" (${g.id})`);
        } catch (e) {
            failed++;
            console.warn(`[FB] Failed to send to "${g.name}" (${g.id}):`, e?.message || e);
        }
        // Randomised gap between groups: fast identical sends to many groups
        // is what gets a WhatsApp number flagged.
        if (i < groups.length - 1) {
            const delayS = BROADCAST_MIN_DELAY_S +
                Math.random() * Math.max(0, BROADCAST_MAX_DELAY_S - BROADCAST_MIN_DELAY_S);
            await new Promise(r => setTimeout(r, delayS * 1000));
        }
    }
    console.log(`[FB] Broadcast done: ${sent} sent, ${failed} failed, ${groups.length} targeted.`);
}

async function pollFacebook() {
    // Checked and set synchronously so a recycle can't slip in between.
    if (fbBusy || recycling || !waReady) return;
    fbBusy = true;
    try {
        const posts = await fetchLatestPosts();

        const seeded = await pool.query('SELECT 1 FROM shared_fb_posts WHERE post_id = $1', [FB_SEED_MARKER]);
        if (!seeded.rows.length) {
            for (const id of [FB_SEED_MARKER, ...posts.map(p => p.id)]) {
                await pool.query('INSERT INTO shared_fb_posts(post_id) VALUES($1) ON CONFLICT DO NOTHING', [id]);
            }
            console.log(`[FB] First run: recorded ${posts.length} existing post(s) without sending.`);
            return;
        }

        for (const post of posts) {
            if (!waReady) return;
            // Claim the post before sending so a crash/restart mid-broadcast
            // can't send it a second time.
            const claimed = await pool.query(
                'INSERT INTO shared_fb_posts(post_id) VALUES($1) ON CONFLICT DO NOTHING RETURNING post_id',
                [post.id]
            );
            if (!claimed.rows.length) continue;
            console.log(`[FB] New post ${post.id}: ${post.permalink_url}`);
            await broadcastToGroups(formatBroadcast(post));
        }
    } catch (e) {
        console.error('[FB] Poll failed:', e?.message || e);
    } finally {
        fbBusy = false;
    }
}

function startFacebookPoller() {
    if (fbPollerStarted) return; // 'ready' fires again after every recycle
    if (!FB_PAGE_ID || !FB_PAGE_TOKEN) {
        console.log('[FB] FB_PAGE_ID / FB_PAGE_TOKEN not set — Facebook broadcast disabled.');
        return;
    }
    fbPollerStarted = true;
    console.log(`[FB] Polling Page ${FB_PAGE_ID} every ${FB_POLL_MINUTES} min` +
        (BROADCAST_GROUP_IDS.length ? ` -> ${BROADCAST_GROUP_IDS.length} group(s).` : ' -> all groups.'));
    pollFacebook();
    setInterval(pollFacebook, FB_POLL_MINUTES * 60 * 1000).unref();
}

// Last-resort safety nets: a stray rejection in the WhatsApp page layer is
// logged, not fatal. An uncaught exception leaves the process in an unknown
// state, so exit non-zero and let Railway's restart policy bring it back.
process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('Uncaught exception, exiting so Railway restarts:', err);
    process.exit(1);
});
// All our timers are unref()'d, so the Chromium connection is the only thing
// keeping Node alive. If the browser dies silently, the event loop empties and
// Node would exit 0 ("Completed" on Railway). Treat that as a failure instead.
process.on('beforeExit', () => {
    console.error('Event loop emptied (browser connection gone), exiting so Railway restarts.');
    process.exit(1);
});

registerHandlers(client);
startMemoryHarness();
client.initialize().catch((e) => {
    console.error('Initial initialize failed, exiting so Railway restarts:', e);
    process.exit(1);
});
