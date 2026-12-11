// ======================================================
// gen/sql — migration runner (idempotent, one transaction)
// ======================================================
'use strict';

const { GEN_CORE_SQL } = require('./001-gen-core');
const { GEN_COMMAND_JOBS_SQL } = require('./002-command-jobs');
const { GEN_SCOPE_SCENES_SQL } = require('./003-scope-scenes');
const { GEN_COMMAND_SKIPS_SQL } = require('./004-command-skips');
const { GEN_VOICE_REFERENCE_SQL } = require('./005-voice-reference');
const { GEN_DEFAULT_V2_SQL } = require('./006-default-v2');
const { GEN_IMAGE_REFERENCE_SQL } = require('./007-image-reference');
const { withTx } = require('../util');

const MIGRATIONS = Object.freeze([
    Object.freeze({ id: '001-gen-core', statements: GEN_CORE_SQL }),
    Object.freeze({ id: '002-command-jobs', statements: GEN_COMMAND_JOBS_SQL }),
    Object.freeze({ id: '003-scope-scenes', statements: GEN_SCOPE_SCENES_SQL }),
    Object.freeze({ id: '004-command-skips', statements: GEN_COMMAND_SKIPS_SQL }),
    Object.freeze({ id: '005-voice-reference', statements: GEN_VOICE_REFERENCE_SQL }),
    Object.freeze({ id: '006-default-v2', statements: GEN_DEFAULT_V2_SQL }),
    Object.freeze({ id: '007-image-reference', statements: GEN_IMAGE_REFERENCE_SQL }),
]);

/**
 * Apply all v2 migrations. Requires the host tables books, workers and
 * scene_assets to exist (backend schema.js runs first). Serialised across
 * processes by a transaction-scoped advisory lock; every statement is
 * idempotent, so running it on each start is safe.
 * @param {{connect: Function}} pool  pg Pool (or compatible)
 * @returns {Promise<{applied: string[]}>}
 */
async function migrate(pool) {
    return withTx(pool, async (client) => {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('animastor:gen-v2:migrate'))`);
        for (const m of MIGRATIONS) {
            for (const sql of m.statements) await client.query(sql);
        }
        return { applied: MIGRATIONS.map((m) => m.id) };
    });
}

module.exports = { migrate, MIGRATIONS };
