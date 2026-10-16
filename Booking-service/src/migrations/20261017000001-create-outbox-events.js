'use strict';

/*
 * OutboxEvents — transactional outbox for RabbitMQ events.
 *
 * An event row is written in the same transaction as the booking change that caused it
 * (booked → booking.confirmed, cancelled → seat.restoration). If the database commits, the
 * event exists; publishing it is then retried by the relay until RabbitMQ confirms it.
 * Before this, a publish that failed while RabbitMQ was down was only logged, so the seats or
 * the confirmation email were lost.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('OutboxEvents', {
      id: {
        allowNull: false,
        autoIncrement: true,
        primaryKey: true,
        type: Sequelize.INTEGER,
      },
      queue: {
        type: Sequelize.STRING(100),
        allowNull: false,
      },
      payload: {
        type: Sequelize.JSON,
        allowNull: false,
      },
      headers: {
        type: Sequelize.JSON,
        allowNull: true,
      },
      status: {
        type: Sequelize.ENUM('pending', 'sent'),
        allowNull: false,
        defaultValue: 'pending',
      },
      attempts: {
        type: Sequelize.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      lastError: {
        type: Sequelize.STRING(1000),
        allowNull: true,
      },
      sentAt: {
        type: Sequelize.DATE,
        allowNull: true,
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

    // The relay's query: pending events, oldest first. Also used to purge old sent rows.
    await queryInterface.addIndex('OutboxEvents', ['status', 'createdAt'], {
      name: 'idx_outbox_status_created',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('OutboxEvents');
  },
};
