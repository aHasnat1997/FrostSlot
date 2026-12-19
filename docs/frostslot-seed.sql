-- FrostSlot demo seed. Run after frostslot-schema.sql.
-- Times are relative to the moment the seed runs ("T"), so the demo works on any date.
-- Distances and trip durations are illustrative demo values.

BEGIN;

INSERT INTO hub (code, name, lat, lng) VALUES
  ('DHK', 'Dhaka',      23.810300, 90.412500),
  ('CTG', 'Chattogram', 22.356900, 91.783200),
  ('KHL', 'Khulna',     22.845600, 89.540300),
  ('SYL', 'Sylhet',     24.894900, 91.868700);

INSERT INTO lane (origin_hub_id, destination_hub_id, distance_km)
SELECT o.id, d.id, v.km
FROM (VALUES ('DHK','CTG',250), ('DHK','KHL',270), ('DHK','SYL',240)) AS v(o, d, km)
JOIN hub o ON o.code = v.o
JOIN hub d ON d.code = v.d;

INSERT INTO partner (code, name) VALUES
  ('PARTNER-A', 'Partner A'), ('PARTNER-B', 'Partner B'), ('PARTNER-C', 'Partner C'),
  ('PARTNER-D', 'Partner D'), ('PARTNER-E', 'Partner E');

INSERT INTO truck (code) VALUES
  ('TRK-01'), ('TRK-02'), ('TRK-03'), ('TRK-04'), ('TRK-05'), ('TRK-06');

-- One trip per truck. Offsets in minutes from T. Negative = already departed.
INSERT INTO trip (truck_id, lane_id, departs_at, eta, status)
SELECT tr.id, l.id,
       now() + v.dep * interval '1 minute',
       now() + (v.dep + v.dur) * interval '1 minute',
       CASE WHEN v.dep < 0 THEN 'EN_ROUTE'::trip_status ELSE 'SCHEDULED'::trip_status END
FROM (VALUES
  ('TRK-01', 'CTG',  -41, 270),
  ('TRK-02', 'KHL',  204, 300),
  ('TRK-03', 'CTG',  -56, 270),
  ('TRK-04', 'CTG',  -31, 270),
  ('TRK-05', 'SYL',  144, 270),
  ('TRK-06', 'CTG',  294, 270)
) AS v(truck, dest, dep, dur)
JOIN truck tr ON tr.code = v.truck
JOIN hub d    ON d.code = v.dest
JOIN lane l   ON l.destination_hub_id = d.id;

-- Compartments: capacity and reserved from the agreed demo fleet
INSERT INTO trip_compartment (trip_id, lane_id, zone, capacity, reserved)
SELECT t.id, t.lane_id, v.zone::zone, v.cap, v.res
FROM (VALUES
  ('TRK-01', 'CHILLED', 10, 4), ('TRK-01', 'FROZEN', 6, 4),
  ('TRK-02', 'CHILLED',  8, 5), ('TRK-02', 'FROZEN', 6, 2),
  ('TRK-03', 'CHILLED',  8, 8), ('TRK-03', 'FROZEN', 4, 4),
  ('TRK-04', 'CHILLED',  8, 4), ('TRK-04', 'FROZEN', 6, 5),
  ('TRK-05', 'CHILLED', 10, 2), ('TRK-05', 'FROZEN', 6, 6),
  ('TRK-06', 'CHILLED',  8, 3), ('TRK-06', 'FROZEN', 6, 1)
) AS v(truck, zone, cap, res)
JOIN truck tr ON tr.code = v.truck
JOIN trip t   ON t.truck_id = tr.id;

-- Shipments: the six shown in the console, then fillers so every counter is backed by allocations
INSERT INTO shipment (code, partner_id, lane_id, zone, pallets, deliver_by, booked_at)
SELECT v.code, p.id, l.id, v.zone::zone, v.pallets,
       now() + v.deadline * interval '1 minute',
       now() - interval '90 minutes'
FROM (VALUES
  ('SHP-1042', 'PARTNER-A', 'CTG', 'CHILLED', 5,  300),
  ('SHP-1043', 'PARTNER-B', 'CTG', 'CHILLED', 3,  300),
  ('SHP-1037', 'PARTNER-C', 'CTG', 'CHILLED', 4,  324),
  ('SHP-1031', 'PARTNER-D', 'CTG', 'FROZEN',  5,  474),
  ('SHP-1029', 'PARTNER-A', 'SYL', 'FROZEN',  6,  624),
  ('SHP-1024', 'PARTNER-E', 'CTG', 'CHILLED', 3,  744),
  ('SHP-1001', 'PARTNER-B', 'CTG', 'FROZEN',  4,  400),
  ('SHP-1002', 'PARTNER-C', 'KHL', 'CHILLED', 5,  540),
  ('SHP-1003', 'PARTNER-D', 'KHL', 'FROZEN',  2,  520),
  ('SHP-1004', 'PARTNER-E', 'CTG', 'FROZEN',  4,  450),
  ('SHP-1005', 'PARTNER-A', 'CTG', 'CHILLED', 4,  430),
  ('SHP-1006', 'PARTNER-B', 'SYL', 'CHILLED', 2,  480),
  ('SHP-1007', 'PARTNER-C', 'CTG', 'FROZEN',  1,  700)
) AS v(code, partner, dest, zone, pallets, deadline)
JOIN partner p ON p.code = v.partner
JOIN hub d     ON d.code = v.dest
JOIN lane l    ON l.destination_hub_id = d.id;

INSERT INTO allocation (shipment_id, trip_compartment_id, zone, lane_id, pallets, created_at)
SELECT s.id, tc.id, s.zone, s.lane_id, s.pallets, now() - interval '90 minutes'
FROM (VALUES
  ('SHP-1042', 'TRK-03'), ('SHP-1043', 'TRK-03'), ('SHP-1037', 'TRK-01'),
  ('SHP-1031', 'TRK-04'), ('SHP-1029', 'TRK-05'), ('SHP-1024', 'TRK-06'),
  ('SHP-1001', 'TRK-01'), ('SHP-1002', 'TRK-02'), ('SHP-1003', 'TRK-02'),
  ('SHP-1004', 'TRK-03'), ('SHP-1005', 'TRK-04'), ('SHP-1006', 'TRK-05'),
  ('SHP-1007', 'TRK-06')
) AS v(code, truck)
JOIN shipment s ON s.code = v.code
JOIN truck tr   ON tr.code = v.truck
JOIN trip t     ON t.truck_id = tr.id
JOIN trip_compartment tc ON tc.trip_id = t.id AND tc.zone = s.zone;

-- Public shipment codes for new bookings start at SHP-2000
SELECT setval('shipment_code_seq', 2000, false);

COMMIT;
