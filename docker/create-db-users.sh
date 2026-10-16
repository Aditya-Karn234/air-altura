#!/bin/sh
#
# Creates one MySQL user per service, each allowed only on its own database, so a bug or a
# compromise in one service can't read or change another service's data. Runs on every
# `docker compose up` (one-shot db-users container), so it also upgrades an existing volume
# and keeps passwords in sync with .env.docker.
#
# Passwords come from the environment; keep them to letters, digits and - _ . (no quotes).
set -eu

export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"

mysql -h mysql -uroot <<SQL
CREATE DATABASE IF NOT EXISTS auth_db;
CREATE DATABASE IF NOT EXISTS FLIGHTS;
CREATE DATABASE IF NOT EXISTS bookings_db;

CREATE USER IF NOT EXISTS 'auth_svc'@'%' IDENTIFIED BY '${AUTH_DB_PASSWORD}';
ALTER USER 'auth_svc'@'%' IDENTIFIED BY '${AUTH_DB_PASSWORD}';
GRANT ALL PRIVILEGES ON auth_db.* TO 'auth_svc'@'%';

CREATE USER IF NOT EXISTS 'flights_svc'@'%' IDENTIFIED BY '${FLIGHTS_DB_PASSWORD}';
ALTER USER 'flights_svc'@'%' IDENTIFIED BY '${FLIGHTS_DB_PASSWORD}';
GRANT ALL PRIVILEGES ON FLIGHTS.* TO 'flights_svc'@'%';

CREATE USER IF NOT EXISTS 'booking_svc'@'%' IDENTIFIED BY '${BOOKING_DB_PASSWORD}';
ALTER USER 'booking_svc'@'%' IDENTIFIED BY '${BOOKING_DB_PASSWORD}';
GRANT ALL PRIVILEGES ON bookings_db.* TO 'booking_svc'@'%';
SQL

echo "Database users ready: auth_svc, flights_svc, booking_svc"
