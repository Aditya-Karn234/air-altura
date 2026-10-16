'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  // Safe to re-run after a partial failure: each insert skips rows that already exist
  // (unique names/codes via INSERT IGNORE; airplanes and flights checked first).
  async up (queryInterface, Sequelize) {
    const { QueryTypes } = queryInterface.sequelize;
    const now = new Date();

    const AIRPLANES = [
      { modelNumber: 'AIRBUS320', capacity: 180 },
      { modelNumber: 'BOEING777', capacity: 396 },
      { modelNumber: 'AIRBUS380', capacity: 555 },
      { modelNumber: 'BOEING737', capacity: 160 },
    ];
    const existingPlanes = await queryInterface.sequelize.query(
      'SELECT modelNumber FROM Airplanes', { type: QueryTypes.SELECT });
    const have = new Set(existingPlanes.map(p => p.modelNumber));
    const newPlanes = AIRPLANES.filter(p => !have.has(p.modelNumber));
    if (newPlanes.length) {
      await queryInterface.bulkInsert('Airplanes', newPlanes.map(p => ({ ...p, createdAt: now, updatedAt: now })));
    }

    await queryInterface.bulkInsert('Cities', [
      { name: 'Mumbai',    createdAt: now, updatedAt: now },
      { name: 'Delhi',     createdAt: now, updatedAt: now },
      { name: 'Bengaluru', createdAt: now, updatedAt: now },
      { name: 'Chennai',   createdAt: now, updatedAt: now }
    ], { ignoreDuplicates: true });

    // Query IDs dynamically — avoids hardcoding IDs that break after undo/reseed,
    // because MySQL does not reset auto_increment on DELETE.
    const cities = await queryInterface.sequelize.query(
      "SELECT id, name FROM Cities WHERE name IN ('Mumbai', 'Delhi', 'Bengaluru', 'Chennai')",
      { type: QueryTypes.SELECT }
    );
    const cityMap = {};
    for (const c of cities) cityMap[c.name] = c.id;

    await queryInterface.bulkInsert('Airports', [
      { name: 'Chhatrapati Shivaji Maharaj International Airport', code: 'BOM', address: 'Mumbai',    cityId: cityMap['Mumbai'],    createdAt: now, updatedAt: now },
      { name: 'Indira Gandhi International Airport',               code: 'DEL', address: 'New Delhi', cityId: cityMap['Delhi'],     createdAt: now, updatedAt: now },
      { name: 'Kempegowda International Airport',                  code: 'BLR', address: 'Bengaluru', cityId: cityMap['Bengaluru'], createdAt: now, updatedAt: now },
      { name: 'Chennai International Airport',                     code: 'MAA', address: 'Chennai',   cityId: cityMap['Chennai'],   createdAt: now, updatedAt: now }
    ], { ignoreDuplicates: true });

    const planes = await queryInterface.sequelize.query('SELECT id, modelNumber FROM Airplanes', { type: QueryTypes.SELECT });
    const planeId = Object.fromEntries(planes.map(p => [p.modelNumber, p.id]));
    const FLIGHTS = [
      { flightNumber: 'AI101', airplaneId: planeId.AIRBUS320, departureAirportId: 'BOM', arrivalAirportId: 'DEL', departureTime: new Date('2026-04-01T06:00:00'), arrivalTime: new Date('2026-04-01T08:10:00'), price: 3500 },
      { flightNumber: 'AI202', airplaneId: planeId.BOEING777, departureAirportId: 'DEL', arrivalAirportId: 'BLR', departureTime: new Date('2026-04-01T09:00:00'), arrivalTime: new Date('2026-04-01T11:30:00'), price: 4200 },
      { flightNumber: 'AI303', airplaneId: planeId.AIRBUS380, departureAirportId: 'BLR', arrivalAirportId: 'MAA', departureTime: new Date('2026-04-01T13:00:00'), arrivalTime: new Date('2026-04-01T14:10:00'), price: 2800 },
      { flightNumber: 'AI404', airplaneId: planeId.BOEING737, departureAirportId: 'MAA', arrivalAirportId: 'BOM', departureTime: new Date('2026-04-01T16:00:00'), arrivalTime: new Date('2026-04-01T18:20:00'), price: 3800 }
    ];
    const existingFlights = await queryInterface.sequelize.query(
      "SELECT flightNumber FROM Flights WHERE flightNumber IN ('AI101','AI202','AI303','AI404') AND departureTime < '2026-04-02'",
      { type: QueryTypes.SELECT });
    const haveFlights = new Set(existingFlights.map(f => f.flightNumber));
    const newFlights = FLIGHTS.filter(f => !haveFlights.has(f.flightNumber));
    if (newFlights.length) {
      await queryInterface.bulkInsert('Flights', newFlights.map(f => ({ ...f, createdAt: now, updatedAt: now })));
    }
  },

  async down (queryInterface, Sequelize) {
    await queryInterface.bulkDelete('Flights', null, {});
    await queryInterface.bulkDelete('Airports', null, {});
    await queryInterface.bulkDelete('Cities', null, {});
    await queryInterface.bulkDelete('Airplanes', null, {});
  }
};
