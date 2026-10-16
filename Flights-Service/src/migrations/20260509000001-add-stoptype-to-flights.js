'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('Flights', 'stopType', {
      type: Sequelize.ENUM('DIRECT', 'ONE_STOP'),
      allowNull: false,
      defaultValue: 'DIRECT',
    });
  },

  async down(queryInterface, Sequelize) {
    // MySQL drops the ENUM with the column (DROP TYPE is PostgreSQL-only and failed here)
    await queryInterface.removeColumn('Flights', 'stopType');
  },
};
