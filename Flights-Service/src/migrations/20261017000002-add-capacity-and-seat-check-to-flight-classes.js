'use strict';

/*
 * FlightClasses.totalSeats is the number of seats still available, so on its own it cannot
 * show whether seats leaked or were restored twice.
 *
 *   capacity — seats offered when the cabin was listed. Existing rows are backfilled with
 *              their current totalSeats, so the audit (capacity - totalSeats = seats held in
 *              SeatReservations) holds from this migration onwards.
 *   CHECK    — the database refuses a negative seat count even if application code is wrong.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('FlightClasses', 'capacity', {
      type: Sequelize.INTEGER,
      allowNull: true,
    });
    await queryInterface.sequelize.query('UPDATE FlightClasses SET capacity = totalSeats');
    await queryInterface.changeColumn('FlightClasses', 'capacity', {
      type: Sequelize.INTEGER,
      allowNull: false,
    });

    await queryInterface.addConstraint('FlightClasses', {
      type: 'check',
      name: 'chk_flightclasses_seats_nonneg',
      fields: ['totalSeats'],
      where: { totalSeats: { [Sequelize.Op.gte]: 0 } },
    });
  },

  async down(queryInterface) {
    await queryInterface.removeConstraint('FlightClasses', 'chk_flightclasses_seats_nonneg');
    await queryInterface.removeColumn('FlightClasses', 'capacity');
  },
};
