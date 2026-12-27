ALTER TABLE provider_models
  ADD COLUMN disabled BIGINT NOT NULL DEFAULT 0 CHECK (disabled IN (0,1));
