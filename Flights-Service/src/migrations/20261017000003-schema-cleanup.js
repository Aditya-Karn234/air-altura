'use strict';

/*
 * FLIGHTS schema cleanup:
 *
 *  - Flights.totalSeats (G28): seat inventory lives in FlightClasses. This column mirrored
 *    economy at creation and was never updated by bookings, so it was always stale. Dropped.
 *    (Flights.price stays: it is the economy "from" fare used to sort search results.)
 *  - FlightStops.airportCode (G36): now a foreign key to Airports.code, like the flight's own
 *    airports, so a stop can't name an airport that doesn't exist.
 *  - Airplanes.modelNumber / capacity (G37): NOT NULL in the database, matching the model,
 *    which already required them.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.removeColumn('Flights', 'totalSeats');

    await queryInterface.addConstraint('FlightStops', {
      type: 'FOREIGN KEY',
      name: 'fk_flightstops_airport_code',
      fields: ['airportCode'],
      references: { table: 'Airports', field: 'code' },
      onUpdate: 'CASCADE',
      onDelete: 'CASCADE',
    });

    await queryInterface.sequelize.query("UPDATE Airplanes SET capacity = 0 WHERE capacity IS NULL");
    await queryInterface.changeColumn('Airplanes', 'modelNumber', { type: Sequelize.STRING, allowNull: false });
    await queryInterface.changeColumn('Airplanes', 'capacity', { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 });
  },

  async down(queryInterface, Sequelize) {
    await queryInterface.changeColumn('Airplanes', 'capacity', { type: Sequelize.INTEGER, allowNull: true, defaultValue: 0 });
    await queryInterface.changeColumn('Airplanes', 'modelNumber', { type: Sequelize.STRING, allowNull: true });
    await queryInterface.removeConstraint('FlightStops', 'fk_flightstops_airport_code');
    await queryInterface.addColumn('Flights', 'totalSeats', { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 });
  },
};
