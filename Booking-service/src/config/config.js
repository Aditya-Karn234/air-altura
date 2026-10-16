const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

module.exports = {
    development: {
        username: process.env.DB_USER,
        password: (process.env.BOOKING_DB_PASSWORD || process.env.DB_PASSWORD),
        database: process.env.DB_NAME,
        host:     process.env.DB_HOST,
        port:     parseInt(process.env.DB_PORT) || 3306,
        dialect:  process.env.DB_DIALECT || 'mysql',
        logging:  false,
        // Explicit pool: Sequelize's default is 5 connections. DB_POOL_MAX x replicas must stay
        // under MySQL's max_connections; acquire fails fast instead of queueing for a minute.
        pool: {
            max: parseInt(process.env.DB_POOL_MAX) || 10,
            min: 0,
            acquire: parseInt(process.env.DB_POOL_ACQUIRE_MS) || 10000,
            idle: 10000,
        },
    },
    production: {
        username: process.env.DB_USER,
        password: (process.env.BOOKING_DB_PASSWORD || process.env.DB_PASSWORD),
        database: process.env.DB_NAME,
        host:     process.env.DB_HOST,
        port:     parseInt(process.env.DB_PORT) || 3306,
        dialect:  process.env.DB_DIALECT || 'mysql',
        logging:  false,
        // Explicit pool: Sequelize's default is 5 connections. DB_POOL_MAX x replicas must stay
        // under MySQL's max_connections; acquire fails fast instead of queueing for a minute.
        pool: {
            max: parseInt(process.env.DB_POOL_MAX) || 10,
            min: 0,
            acquire: parseInt(process.env.DB_POOL_ACQUIRE_MS) || 10000,
            idle: 10000,
        },
    },
};
