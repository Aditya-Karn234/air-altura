'use strict';

/*
 * SeatReservations — one row per booking that touched a cabin's seat count.
 *
 * The row is written in the same transaction as the seat change, so it is the record of
 * which booking holds which seats:
 *   - reserving the same booking twice is a no-op (bookingId is the primary key)
 *   - releasing the same booking twice is a no-op (status is already 'released')
 *   - a release that arrives before its reservation leaves a 'released' tombstone, so the
 *     late reservation is refused instead of taking seats nobody will ever give back
 *
 * Seats held for a cabin = SUM(seats) WHERE status = 'held', so inventory can be audited
 * against FlightClasses.capacity - FlightClasses.totalSeats.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('SeatReservations', {
      bookingId: {
        allowNull: false,
        primaryKey: true,
        type: Sequelize.INTEGER,
      },
      flightId: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: { model: 'Flights', key: 'id' },
        onDelete: 'CASCADE',
      },
      seatClass: {
        type: Sequelize.ENUM('economy', 'premium-economy', 'business', 'first-class'),
        allowNull: false,
      },
      seats: {
        type: Sequelize.INTEGER,
        allowNull: false,
      },
      status: {
        type: Sequelize.ENUM('held', 'released'),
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

    await queryInterface.addIndex('SeatReservations', ['flightId', 'seatClass', 'status'], {
      name: 'idx_seatreservations_cabin_status',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('SeatReservations');
  },
};
