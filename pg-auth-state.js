// Baileys auth state stored in Postgres, so the WhatsApp login survives
// Railway redeploys without a volume. Same layout as Baileys' own
// useSqliteAuthState: one row for the creds, one row per signal key.
import { BufferJSON, initAuthCreds, proto } from 'baileys';

const encode = (value) => JSON.stringify(value, BufferJSON.replacer);
const decode = (type, text) => {
    const value = JSON.parse(text, BufferJSON.reviver);
    return type === 'app-state-sync-key' && value
        ? proto.Message.AppStateSyncKeyData.fromObject(value)
        : value;
};

export async function usePostgresAuthState(pool, session) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS wa_creds (
            session TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
    `);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS wa_keys (
            session TEXT NOT NULL,
            type TEXT NOT NULL,
            id TEXT NOT NULL,
            value TEXT NOT NULL,
            PRIMARY KEY (session, type, id)
        )
    `);

    const row = await pool.query('SELECT value FROM wa_creds WHERE session = $1', [session]);
    const creds = row.rows.length ? JSON.parse(row.rows[0].value, BufferJSON.reviver) : initAuthCreds();

    // creds.update fires often. Chain the writes so an older snapshot can never
    // land after a newer one.
    let credsWrite = Promise.resolve();
    const saveCreds = () => {
        const text = encode(creds);
        credsWrite = credsWrite.catch(() => {}).then(() => pool.query(
            `INSERT INTO wa_creds(session, value) VALUES($1, $2)
             ON CONFLICT (session) DO UPDATE SET value = EXCLUDED.value`,
            [session, text]
        ));
        return credsWrite;
    };

    const keys = {
        async get(type, ids) {
            const out = {};
            if (!ids.length) return out;
            const res = await pool.query(
                'SELECT id, value FROM wa_keys WHERE session = $1 AND type = $2 AND id = ANY($3::text[])',
                [session, type, ids]
            );
            for (const r of res.rows) out[r.id] = decode(type, r.value);
            return out;
        },

        async set(data) {
            const upT = [], upI = [], upV = [], delT = [], delI = [];
            for (const type in data) {
                for (const id in data[type]) {
                    const value = data[type][id];
                    if (value == null) { delT.push(type); delI.push(id); }
                    else { upT.push(type); upI.push(id); upV.push(encode(value)); }
                }
            }
            if (!upT.length && !delT.length) return;
            const client = await pool.connect();
            try {
                await client.query('BEGIN');
                if (upT.length) {
                    await client.query(
                        `INSERT INTO wa_keys(session, type, id, value)
                         SELECT $1, t, i, v FROM unnest($2::text[], $3::text[], $4::text[]) AS x(t, i, v)
                         ON CONFLICT (session, type, id) DO UPDATE SET value = EXCLUDED.value`,
                        [session, upT, upI, upV]
                    );
                }
                if (delT.length) {
                    await client.query(
                        `DELETE FROM wa_keys WHERE session = $1
                         AND (type, id) IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
                        [session, delT, delI]
                    );
                }
                await client.query('COMMIT');
            } catch (e) {
                await client.query('ROLLBACK').catch(() => {});
                throw e;
            } finally {
                client.release();
            }
        },

        async clear() {
            await pool.query('DELETE FROM wa_keys WHERE session = $1', [session]);
        },

        async *list(type) {
            const res = await pool.query(
                'SELECT id, value FROM wa_keys WHERE session = $1 AND type = $2', [session, type]
            );
            for (const r of res.rows) yield [r.id, decode(type, r.value)];
        },

        async *listIds(type) {
            const res = await pool.query(
                'SELECT id FROM wa_keys WHERE session = $1 AND type = $2', [session, type]
            );
            for (const r of res.rows) yield r.id;
        },
    };

    // Forget the login entirely (after WhatsApp logs the device out), so the
    // next start shows a fresh QR.
    async function removeSession() {
        await credsWrite.catch(() => {});
        await pool.query('DELETE FROM wa_keys WHERE session = $1', [session]);
        await pool.query('DELETE FROM wa_creds WHERE session = $1', [session]);
    }

    return { state: { creds, keys }, saveCreds, removeSession };
}
