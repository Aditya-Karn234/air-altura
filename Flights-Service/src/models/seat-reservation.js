'use strict';
const { Model } = require('sequelize');
const { ENUMS } = require('../utils/common');
const { ECONOMY, PREMIUM_ECONOMY, BUSINESS, FIRST_CLASS } = ENUMS.SEAT_TYPE;
const { HELD, RELEASED } = ENUMS.RESERVATION_STATUS;

module.exports = (sequelize, DataTypes) => {
  class SeatReservation extends Model {
    static associate(models) {
      this.belongsTo(models.Flight, {
        foreignKey: 'flightId',
        as: 'flight',
      });
    }
  }

  SeatReservation.init({
    bookingId: {
      type: DataTypes.INTEGER,
      allowNull: false,
      primaryKey: true,
      autoIncrement: false,
    },
    flightId: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    seatClass: {
      type: DataTypes.ENUM,
      values: [ECONOMY, PREMIUM_ECONOMY, BUSINESS, FIRST_CLASS],
      allowNull: false,
    },
    seats: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    status: {
      type: DataTypes.ENUM,
      values: [HELD, RELEASED],
      allowNull: false,
    },
  }, {
    sequelize,
    modelName: 'SeatReservation',
  });

  return SeatReservation;
};
