'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class IdempotencyKey extends Model {}

  IdempotencyKey.init({
    userId: {
      type: DataTypes.STRING(64),
      allowNull: false,
    },
    scope: {
      type: DataTypes.STRING(100),
      allowNull: false,
    },
    idempotencyKey: {
      type: DataTypes.STRING(255),
      allowNull: false,
    },
    requestHash: {
      type: DataTypes.CHAR(64),
      allowNull: false,
    },
    status: {
      type: DataTypes.ENUM,
      values: ['in_progress', 'completed'],
      allowNull: false,
    },
    responseStatus: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    responseBody: {
      type: DataTypes.JSON,
      allowNull: true,
    },
    lockedUntil: {
      type: DataTypes.DATE,
      allowNull: false,
    },
    expiresAt: {
      type: DataTypes.DATE,
      allowNull: false,
    },
  }, {
    sequelize,
    modelName: 'IdempotencyKey',
  });

  return IdempotencyKey;
};
