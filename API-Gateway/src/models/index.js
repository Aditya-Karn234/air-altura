const { Sequelize, DataTypes } = require('sequelize');
const { DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME, DB_DIALECT } = require('../config/server-config');

const sequelize = new Sequelize(DB_NAME, DB_USER, DB_PASSWORD, {
    host: DB_HOST,
    port: DB_PORT,
    dialect: DB_DIALECT,
    logging: false,
    // Explicit pool: Sequelize's default is 5 connections. DB_POOL_MAX x replicas must stay
    // under MySQL's max_connections; acquire fails fast instead of queueing for a minute.
    pool: {
        max: parseInt(process.env.DB_POOL_MAX) || 10,
        min: 0,
        acquire: parseInt(process.env.DB_POOL_ACQUIRE_MS) || 10000,
        idle: 10000,
    },
});

const db = {};
db.sequelize = sequelize;
db.Sequelize = Sequelize;
db.User = require('./user')(sequelize, DataTypes);

module.exports = db;
