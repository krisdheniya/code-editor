CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS agent_runs(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 request_id uuid NOT NULL, state jsonb NOT NULL, status text NOT NULL DEFAULT 'queued',
 created timestamptz DEFAULT now(), updated timestamptz DEFAULT now(), UNIQUE(owner,request_id));
CREATE INDEX IF NOT EXISTS runs_owner ON agent_runs(owner,created DESC);
CREATE TABLE IF NOT EXISTS agent_events(
 seq bigserial PRIMARY KEY, run uuid REFERENCES agent_runs ON DELETE CASCADE, event jsonb NOT NULL, created timestamptz DEFAULT now());
CREATE INDEX IF NOT EXISTS events_run ON agent_events(run,seq);
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS request_key text;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS stdin_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS jobs_key ON jobs(user_id,request_key);
CREATE TABLE IF NOT EXISTS documents(
 owner uuid REFERENCES users ON DELETE CASCADE, source text, part int, content text NOT NULL,
 digest text NOT NULL, embedding vector(1536), PRIMARY KEY(owner,source,part), UNIQUE(owner,source,digest));