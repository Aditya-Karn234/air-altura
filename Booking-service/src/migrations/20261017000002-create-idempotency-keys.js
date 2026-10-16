'use strict';

/*
 * IdempotencyKeys — durable record of Idempotency-Key requests.
 *
 * Previously keys lived only in Redis, and when Redis was down the payment endpoint failed
 * open, so a retried payment could be processed twice. MySQL is now the source of truth;
 * Redis is only a cache for replaying completed responses.
 *
 * One row per (userId, scope, idempotencyKey):
 *   scope        method + path, so the same key on two endpoints can't collide
 *   requestHash  SHA-256 of the request body; reusing a key with a different body is refused
 *   status       in_progress while the first request runs, completed once it succeeded
 *   lockedUntil  lease on an in-progress claim, so a request that crashed doesn't block retries
 *   expiresAt    24 h after the first use; expired rows are purged and their keys reusable
 * Failed (non-2xx) requests delete their row, so the client can fix the request and retry.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('IdempotencyKeys', {
      id: {
        allowNull: false,
        autoIncrement: true,
        primaryKey: true,
        type: Sequelize.INTEGER,
      },
      userId: {
        type: Sequelize.STRING(64),
        allowNull: false,
      },
      scope: {
        type: Sequelize.STRING(100),
        allowNull: false,
      },
      idempotencyKey: {
        type: Sequelize.STRING(255),
        allowNull: false,
      },
      requestHash: {
        type: Sequelize.CHAR(64),
        allowNull: false,
      },
      status: {
        type: Sequelize.ENUM('in_progress', 'completed'),
        allowNull: false,
      },
      responseStatus: {
        type: Sequelize.INTEGER,
        allowNull: true,
      },
      responseBody: {
        type: Sequelize.JSON,
        allowNull: true,
      },
      lockedUntil: {
        type: Sequelize.DATE,
        allowNull: false,
      },
      expiresAt: {
        type: Sequelize.DATE,
        allowNull: false,
      },
      createdAt: {
        allowNull: false,
        type: Sequelize.DATE,
      },
      updatedAt: {
        allowNull: false,
        type: Sequelize.DATE,
      },
    });

    await queryInterface.addIndex('IdempotencyKeys', ['userId', 'scope', 'idempotencyKey'], {
      name: 'uq_idempotency_user_scope_key',
      unique: true,
    });
    await queryInterface.addIndex('IdempotencyKeys', ['expiresAt'], {
      name: 'idx_idempotency_expires',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('IdempotencyKeys');
  },
};
