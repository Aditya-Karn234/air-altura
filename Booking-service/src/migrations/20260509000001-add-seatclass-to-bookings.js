'use strict';

// Literal values, not the live enums, so this migration stays reproducible
const [ECONOMY, PREMIUM_ECONOMY, BUSINESS, FIRST_CLASS] = ['economy', 'premium-economy', 'business', 'first-class'];

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.addColumn('Bookings', 'seatClass', {
            type: Sequelize.ENUM,
            values: [ECONOMY, PREMIUM_ECONOMY, BUSINESS, FIRST_CLASS],
            allowNull: true,  // nullable — existing rows pre-v2 have no cabin class recorded
        });
    },

    async down(queryInterface, Sequelize) {
        await queryInterface.removeColumn('Bookings', 'seatClass');
    }
};
