'use strict';
/** @type {import('sequelize-cli').Migration} */
// Literal values, not the live enums: a migration must keep producing the schema it produced
// when it was written ('pending' is removed later by 20261017000003).
const [BOOKED, CANCELLED, INITIATED, PENDING] = ['booked', 'cancelled', 'initiated', 'pending'];
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('Bookings', {
      id: {
        allowNull: false,
        autoIncrement: true,
        primaryKey: true,
        type: Sequelize.INTEGER
      },
      flightId: {
        type: Sequelize.INTEGER,
        allowNull:false
      },
      userId: {
        type: Sequelize.INTEGER,
        allowNull:false
      },
      status: {
        type: Sequelize.ENUM,
        allowNull:false,
        values:[BOOKED,CANCELLED,INITIATED,PENDING],
      defaultValue:INITIATED
      },
      totalCost: {
        type: Sequelize.INTEGER,
        allowNull:false
      },
      noOfSeats:{ //no of seats requested by user to be booked
        type:Sequelize.INTEGER,
        allowNull:false,
        defaultValue:1
      },
      createdAt: {
        allowNull: false,
        type: Sequelize.DATE
      },
      updatedAt: {
        allowNull: false,
        type: Sequelize.DATE
      }
    });
  },
  async down(queryInterface, Sequelize) {
    await queryInterface.dropTable('Bookings');
  }
};