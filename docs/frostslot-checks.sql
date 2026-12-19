-- FrostSlot schema checks. Run after schema + seed. Everything runs inside a
-- transaction that is rolled back, so the database is left unchanged.
-- Each test prints NOTICE: PASS or FAIL.

BEGIN;

-- Invariant 1: reserved equals the sum of active allocations (expect 0)
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n
  FROM trip_compartment tc
  LEFT JOIN (SELECT trip_compartment_id, SUM(pallets) AS p
             FROM allocation WHERE status = 'ACTIVE' GROUP BY 1) a
    ON a.trip_compartment_id = tc.id
  WHERE tc.reserved <> COALESCE(a.p, 0);
  RAISE NOTICE '% invariant-1 reserved = active allocations (% bad rows)', CASE WHEN n = 0 THEN 'PASS' ELSE 'FAIL' END, n;
END $$;

-- Invariant 2: every non-stranded shipment is fully placed (expect 0)
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n
  FROM shipment s
  LEFT JOIN (SELECT shipment_id, SUM(pallets) AS p
             FROM allocation WHERE status = 'ACTIVE' GROUP BY 1) a ON a.shipment_id = s.id
  WHERE s.status <> 'STRANDED' AND s.pallets <> COALESCE(a.p, 0);
  RAISE NOTICE '% invariant-2 shipments fully placed (% bad rows)', CASE WHEN n = 0 THEN 'PASS' ELSE 'FAIL' END, n;
END $$;

-- Invariant 3: every active allocation's trip eta <= shipment.deliver_by (expect 0)
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n
  FROM allocation a
  JOIN shipment s ON s.id = a.shipment_id
  JOIN trip_compartment tc ON tc.id = a.trip_compartment_id
  JOIN trip t ON t.id = tc.trip_id
  WHERE a.status = 'ACTIVE' AND t.eta > s.deliver_by;
  RAISE NOTICE '% invariant-3 active allocations meet deliver_by (% bad rows)', CASE WHEN n = 0 THEN 'PASS' ELSE 'FAIL' END, n;
END $$;

-- TC-DB-01: reserved above capacity is rejected
DO $$ BEGIN
  UPDATE trip_compartment SET reserved = capacity + 1 WHERE id = (SELECT min(id) FROM trip_compartment);
  RAISE NOTICE 'FAIL TC-DB-01';
EXCEPTION WHEN check_violation THEN RAISE NOTICE 'PASS TC-DB-01 oversell blocked'; END $$;

-- TC-DB-02: allocation zone different from the shipment zone is rejected
DO $$
DECLARE s_id bigint; tc_id bigint; lane smallint;
BEGIN
  SELECT s.id, s.lane_id INTO s_id, lane FROM shipment s WHERE s.code = 'SHP-1037';          -- CHILLED
  SELECT tc.id INTO tc_id FROM trip_compartment tc
    JOIN trip t ON t.id = tc.trip_id JOIN truck k ON k.id = t.truck_id
    WHERE k.code = 'TRK-01' AND tc.zone = 'FROZEN';
  INSERT INTO allocation (shipment_id, trip_compartment_id, zone, lane_id, pallets, created_at)
  VALUES (s_id, tc_id, 'FROZEN', lane, 1, now());
  RAISE NOTICE 'FAIL TC-DB-02';
EXCEPTION WHEN foreign_key_violation THEN RAISE NOTICE 'PASS TC-DB-02 wrong zone blocked'; END $$;

-- TC-DB-03: allocation on another lane's compartment is rejected
DO $$
DECLARE s_id bigint; tc_id bigint;
BEGIN
  SELECT s.id INTO s_id FROM shipment s WHERE s.code = 'SHP-1037';                           -- lane CTG
  SELECT tc.id INTO tc_id FROM trip_compartment tc
    JOIN trip t ON t.id = tc.trip_id JOIN truck k ON k.id = t.truck_id
    WHERE k.code = 'TRK-02' AND tc.zone = 'CHILLED';                                         -- lane KHL
  INSERT INTO allocation (shipment_id, trip_compartment_id, zone, lane_id, pallets, created_at)
  SELECT s_id, tc_id, 'CHILLED', (SELECT lane_id FROM shipment WHERE id = s_id), 1, now();
  RAISE NOTICE 'FAIL TC-DB-03';
EXCEPTION WHEN foreign_key_violation THEN RAISE NOTICE 'PASS TC-DB-03 wrong lane blocked'; END $$;

-- TC-DB-04: a second open incident on the same compartment is rejected
DO $$
DECLARE tc_id bigint;
BEGIN
  SELECT id INTO tc_id FROM trip_compartment ORDER BY id LIMIT 1;
  INSERT INTO incident (trip_compartment_id, kind, spoilage_deadline, opened_at)
  VALUES (tc_id, 'COOLING_FAILURE', now() + interval '38 minutes', now());
  INSERT INTO incident (trip_compartment_id, kind, spoilage_deadline, opened_at)
  VALUES (tc_id, 'COOLING_FAILURE', now() + interval '38 minutes', now());
  RAISE NOTICE 'FAIL TC-DB-04';
EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'PASS TC-DB-04 one open incident per compartment'; END $$;

-- TC-DB-05: two approved plans for one incident are rejected
DO $$
DECLARE inc bigint;
BEGIN
  INSERT INTO incident (trip_compartment_id, kind, spoilage_deadline, opened_at)
  SELECT id, 'COOLING_FAILURE', now() + interval '38 minutes', now()
  FROM trip_compartment ORDER BY id OFFSET 2 LIMIT 1 RETURNING id INTO inc;
  INSERT INTO rescue_plan (incident_id, rank, strategy, pallets_total, pallets_placed, done_by, spare_slots, explanation, status, created_at)
  VALUES (inc, 1, 'FASTEST',  8, 8, now(), 2, 'x', 'APPROVED', now()),
         (inc, 2, 'BALANCED', 8, 8, now(), 2, 'x', 'APPROVED', now());
  RAISE NOTICE 'FAIL TC-DB-05';
EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'PASS TC-DB-05 one approved plan per incident'; END $$;

-- TC-DB-06: audit rows cannot be updated or deleted
DO $$
BEGIN
  INSERT INTO audit_event (occurred_at, actor, action, outcome) VALUES (now(), 'test', 'x', 'x');
  UPDATE audit_event SET actor = 'changed';
  RAISE NOTICE 'FAIL TC-DB-06';
EXCEPTION WHEN raise_exception THEN RAISE NOTICE 'PASS TC-DB-06 audit is append-only'; END $$;

-- TC-DB-07: the same (partner, key) twice is rejected
DO $$
DECLARE p int;
BEGIN
  SELECT id INTO p FROM partner ORDER BY id LIMIT 1;
  INSERT INTO idempotency_key (partner_id, key, request_hash, created_at, expires_at)
  VALUES (p, 'k1', 'h', now(), now() + interval '1 day');
  INSERT INTO idempotency_key (partner_id, key, request_hash, created_at, expires_at)
  VALUES (p, 'k1', 'h', now(), now() + interval '1 day');
  RAISE NOTICE 'FAIL TC-DB-07';
EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'PASS TC-DB-07 duplicate key blocked'; END $$;

-- TC-DB-09: the same (partner, external_ref) twice is rejected
DO $$
DECLARE p int; l smallint;
BEGIN
  SELECT id INTO p FROM partner ORDER BY id LIMIT 1;
  SELECT id INTO l FROM lane ORDER BY id LIMIT 1;
  INSERT INTO shipment (partner_id, external_ref, lane_id, zone, pallets, deliver_by, booked_at)
  VALUES (p, 'EXT-DUP-1', l, 'CHILLED', 1, now() + interval '8 hours', now());
  INSERT INTO shipment (partner_id, external_ref, lane_id, zone, pallets, deliver_by, booked_at)
  VALUES (p, 'EXT-DUP-1', l, 'CHILLED', 1, now() + interval '8 hours', now());
  RAISE NOTICE 'FAIL TC-DB-09';
EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'PASS TC-DB-09 duplicate external_ref blocked'; END $$;

-- Generated columns work: a 6-of-8 plan reports 2 stranded and is not a full rescue
DO $$
DECLARE inc bigint; stranded int; full_r boolean;
BEGIN
  INSERT INTO incident (trip_compartment_id, kind, spoilage_deadline, opened_at)
  SELECT id, 'COOLING_FAILURE', now() + interval '38 minutes', now()
  FROM trip_compartment ORDER BY id OFFSET 3 LIMIT 1 RETURNING id INTO inc;
  INSERT INTO rescue_plan (incident_id, rank, strategy, pallets_total, pallets_placed, done_by, spare_slots, explanation, created_at)
  VALUES (inc, 1, 'PARTIAL', 8, 6, now(), 0, 'x', now());
  SELECT pallets_stranded, full_rescue INTO stranded, full_r FROM rescue_plan WHERE incident_id = inc;
  RAISE NOTICE '% generated columns (stranded=%, full=%)', CASE WHEN stranded = 2 AND NOT full_r THEN 'PASS' ELSE 'FAIL' END, stranded, full_r;
END $$;

ROLLBACK;
