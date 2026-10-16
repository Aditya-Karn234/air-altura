'use strict';

/*
 * Bookings cleanup:
 *
 *  - expiresAt (G26): when the 10-minute payment window ends, stored instead of being worked out
 *    from createdAt in two places. Existing rows: createdAt + 10 minutes.
 *  - status (G27): 'pending' was never written; it's removed from the enum (any stray row
 *    becomes 'initiated').
 *  - seatClass (G28): every booking now names its cabin. Rows from before cabins existed were
 *    economy; they're backfilled and the column becomes NOT NULL, so seat restoration never
 *    needs the old Flights.totalSeats fallback.
 *  - indexes (G25): (userId, createdAt) for "my bookings", (status, expiresAt) for the expiry
 *    cron. Both queries used to scan the whole table.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const q = (sql) => queryInterface.sequelize.query(sql);

    await queryInterface.addColumn('Bookings', 'expiresAt', { type: Sequelize.DATE, allowNull: true });
    await q('UPDATE Bookings SET expiresAt = createdAt + INTERVAL 10 MINUTE');
    await queryInterface.changeColumn('Bookings', 'expiresAt', { type: Sequelize.DATE, allowNull: false });

    await q("UPDATE Bookings SET status = 'initiated' WHERE status = 'pending'");
    await queryInterface.changeColumn('Bookings', 'status', {
      type: Sequelize.ENUM('booked', 'cancelled', 'initiated'),
      allowNull: false,
      defaultValue: 'initiated',
    });

    await q("UPDATE Bookings SET seatClass = 'economy' WHERE seatClass IS NULL");
    await queryInterface.changeColumn('Bookings', 'seatClass', {
      type: Sequelize.ENUM('economy', 'premium-economy', 'business', 'first-class'),
      allowNull: false,
      defaultValue: 'economy',
    });

    await queryInterface.addIndex('Bookings', ['userId', 'createdAt'], { name: 'idx_bookings_user_created' });
    await queryInterface.addIndex('Bookings', ['status', 'expiresAt'], { name: 'idx_bookings_status_expires' });
  },

  async down(queryInterface, Sequelize) {
    await queryInterface.removeIndex('Bookings', 'idx_bookings_status_expires');
    await queryInterface.removeIndex('Bookings', 'idx_bookings_user_created');
    await queryInterface.changeColumn('Bookings', 'seatClass', {
      type: Sequelize.ENUM('economy', 'premium-economy', 'business', 'first-class'),
      allowNull: true,
    });
    await queryInterface.changeColumn('Bookings', 'status', {
      type: Sequelize.ENUM('booked', 'cancelled', 'initiated', 'pending'),
      allowNull: false,
      defaultValue: 'initiated',
    });
    await queryInterface.removeColumn('Bookings', 'expiresAt');
  },
};
