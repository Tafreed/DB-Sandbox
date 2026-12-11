-- Runs once, when the pgfamily container first creates its database.
-- The sandbox adapters can't run CREATE EXTENSION themselves (it's blocked for users),
-- so the extensions are installed here, in the public schema.
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS vector;
