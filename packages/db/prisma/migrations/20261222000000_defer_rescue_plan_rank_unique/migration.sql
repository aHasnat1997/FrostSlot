ALTER TABLE rescue_plan DROP CONSTRAINT rescue_plan_incident_id_generation_rank_key;
ALTER TABLE rescue_plan
  ADD CONSTRAINT rescue_plan_incident_id_generation_rank_key
  UNIQUE (incident_id, generation, rank) DEFERRABLE INITIALLY DEFERRED;
