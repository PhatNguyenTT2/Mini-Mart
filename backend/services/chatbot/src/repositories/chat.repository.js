const { NotFoundError } = require('../../../../shared/common/errors');

class ChatRepository {
    constructor(pool) {
        this.pool = pool;
    }

    async createSession(userId, userType, storeId = null) {
        const isGuest = typeof userId === 'string' && userId.startsWith('guest_');
        const result = await this.pool.query(
            `INSERT INTO chat_session (user_id, user_type, store_id, metadata)
             VALUES ($1, $2, $3, $4)
             RETURNING *`,
            [isGuest ? null : userId, userType, storeId, isGuest ? { guestId: userId } : {}]
        );
        return result.rows[0];
    }

    async findSessionById(sessionId) {
        const result = await this.pool.query(
            'SELECT * FROM chat_session WHERE id = $1',
            [sessionId]
        );
        return result.rows[0] || null;
    }

    async findSessionsByUser(userId, limit = 20) {
        const result = await this.pool.query(
            `SELECT * FROM chat_session
             WHERE user_id = $1
             ORDER BY started_at DESC
             LIMIT $2`,
            [userId, limit]
        );
        return result.rows;
    }

    async endSession(sessionId) {
        const result = await this.pool.query(
            `UPDATE chat_session
             SET is_active = FALSE, ended_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [sessionId]
        );
        return result.rows[0];
    }

    async addMessage(sessionId, role, content, intent = null, metadata = null) {
        const result = await this.pool.query(
            `INSERT INTO chat_message (session_id, role, content, intent, metadata)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING *`,
            [sessionId, role, content, intent, metadata ? JSON.stringify(metadata) : null]
        );
        return result.rows[0];
    }

    async getMessagesBySession(sessionId, limit = 50) {
        const result = await this.pool.query(
            `SELECT * FROM chat_message
             WHERE session_id = $1
             ORDER BY created_at ASC
             LIMIT $2`,
            [sessionId, limit]
        );
        return result.rows;
    }

    async getRecentContext(sessionId, limit = 10) {
        const result = await this.pool.query(
            `SELECT role, content FROM chat_message
             WHERE session_id = $1
             ORDER BY created_at DESC
             LIMIT $2`,
            [sessionId, limit]
        );
        return result.rows.reverse();
    }

    async updateSessionMetadata(sessionId, metadata) {
        const result = await this.pool.query(
            `UPDATE chat_session
             SET metadata = $2
             WHERE id = $1
             RETURNING *`,
            [sessionId, metadata ? JSON.stringify(metadata) : '{}']
        );
        return result.rows[0];
    }

    async getSessionMetadata(sessionId) {
        const session = await this.findSessionById(sessionId);
        return session ? session.metadata : {};
    }

    async createAuditLog(userId, sessionId, actionType, payload, result) {
        const query = `
            INSERT INTO chatbot_audit_log (user_id, session_id, action_type, payload, result)
            VALUES ($1, $2, $3, $4, $5)
            RETURNING *
        `;
        const values = [
            userId || null,
            sessionId,
            actionType,
            payload ? JSON.stringify(payload) : null,
            result ? JSON.stringify(result) : null
        ];
        const res = await this.pool.query(query, values);
        return res.rows[0];
    }
}

module.exports = ChatRepository;
